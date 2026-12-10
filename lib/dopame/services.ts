import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  dataDir,
  findUpwards,
  logDir,
  postgresDataDir,
  redisDataDir,
  socketsDir,
} from './paths'
import { postgresIsReady } from './probe'
import {
  acquireBootLock,
  canPingRedis,
  canReachHealth,
  clearRuntimeRecord,
  isOwnerAlive,
  readRuntimeRecord,
  releaseBootLock,
  runtimeIsHealthy,
  waitForRuntimeRecord,
  writeRuntimeRecord,
  type SharedRuntime,
} from './registry'

/**
 * Supervisor for everything Sim needs beside the Next.js server itself:
 * PostgreSQL (with pgvector), Redis and the Socket.IO relay.
 *
 * A Dopame app can have several windows, and each window runs its own backend
 * process. Starting a second PostgreSQL against the same data directory would
 * fail, so exactly one backend owns the services and the others attach to it
 * through the shared record in `registry.ts`. That is also what makes two
 * windows edit the same canvas: they end up on the same collaboration relay.
 *
 * Networking rules this respects:
 *   - nothing listens on a fixed port; every port is taken from the ephemeral
 *     range through `listen(0)` semantics,
 *   - PostgreSQL additionally exposes a unix socket under `ACDE_APP_SOCKETS` for
 *     maintenance commands,
 *   - the page reaches the relay through the app's own origin (`/socket.io`), so
 *     no second public surface exists.
 */

export interface ServiceEndpoints {
  databaseUrl: string
  redisUrl: string
  /** Base URL (loopback, ephemeral port) of the bundled Socket.IO relay. */
  socketServerUrl: string | null
}

/**
 * Work that needs both databases up but must finish before the relay starts.
 *
 * The relay refuses to serve when its compiled queries do not match the live
 * schema (`assertSchemaCompatibility` asks for `workflow` and the rest), so
 * migrations have to run in this window rather than after `startServices`
 * returns — otherwise the relay exits during the very first boot, exactly when
 * the schema is still empty.
 */
export interface StartupHooks {
  beforeRealtime?: (endpoints: { databaseUrl: string; redisUrl: string }) => Promise<void>
}

/** Unpacked payload locations, as returned by `ensureVendorBundles`. */
export interface RuntimeBundles {
  postgres: string
  node: string
  redis: string
  /** Payload identity; a change invalidates a record left by an older build. */
  version: string
}

const START_TIMEOUT_MS = 90_000

let endpoints: ServiceEndpoints | null = null
let ownsServices = false
const children: Array<{ name: string; child: ChildProcess }> = []

function logFilePath(name: string): string {
  return join(logDir(), `${name}.log`)
}

function spawnService(
  name: string,
  bin: string,
  args: string[],
  env?: NodeJS.ProcessEnv
): ChildProcess {
  const out = openSync(logFilePath(name), 'a')
  const child = spawn(bin, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', out, out],
    // The platform stops the backend's process group; children follow it.
    detached: false,
  })
  child.on('exit', (code, signal) => {
    // eslint-disable-next-line no-console
    console.error(`[dopame] ${name} exited (code=${code} signal=${signal})`)
  })
  children.push({ name, child })
  return child
}

/** Free TCP port on loopback, taken from the system's ephemeral range. */
function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

/** Last lines of a service log, for error messages that name the real cause. */
function tailLog(name: string, lines = 25): string {
  try {
    const content = readFileSync(logFilePath(name), 'utf8')
    return content.split('\n').filter(Boolean).slice(-lines).join('\n')
  } catch {
    return '(log unavailable)'
  }
}

/**
 * Wait for a spawned service to become healthy, failing fast when it dies.
 *
 * A service that exits during startup would otherwise be waited on for the full
 * timeout, which reads as "the app hangs for 90 seconds and then works without
 * collaboration". Watching the exit code turns that into an immediate, specific
 * error carrying the last lines of the service's own log.
 */
async function waitForService(
  label: string,
  child: ChildProcess,
  predicate: () => Promise<boolean>,
  logName: string,
  timeoutMs = START_TIMEOUT_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const started = Date.now()
  let reported = 0
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `[dopame] ${label} exited before it was ready ` +
          `(code=${child.exitCode} signal=${child.signalCode}). Last lines of ${logName}.log:\n` +
          tailLog(logName)
      )
    }
    if (await predicate()) return
    // A boot that stalls should say so while it is stalling: the alternative is
    // a silent 90-second pause that looks like a hang.
    const waited = Date.now() - started
    if (waited - reported >= 5000) {
      reported = waited
      // eslint-disable-next-line no-console
      console.error(`[dopame] still waiting for ${label} after ${Math.round(waited / 1000)}s`)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(
    `[dopame] timed out waiting for ${label}. Last lines of ${logName}.log:\n${tailLog(logName)}`
  )
}

/**
 * How to launch the PostgreSQL binaries, given the user this process runs as.
 *
 * `initdb` and `postgres` both refuse to run as root (`geteuid() == 0`). On a
 * Dopame desktop the backend runs as the session user, so this never matters
 * there; but `acdev dev` started as root on a Linux box runs it as root, and a
 * container might too. Rather than fail with a bare "cannot be run as root",
 * drop privileges to the unprivileged `nobody` account for the database
 * processes only, and hand them a data directory they own.
 */
interface DatabaseLauncher {
  /** True when the database runs as `nobody` instead of the current user. */
  dropping: boolean
  /** Command and arguments that run `bin` with `args` as the database user. */
  command(bin: string, args: string[]): { file: string; args: string[] }
  /** Make the directories writable by that user. No-op when not dropping. */
  prepare(dirs: string[]): void
}

const NOBODY_UID = 65_534

function databaseLauncher(): DatabaseLauncher {
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (!asRoot) {
    return {
      dropping: false,
      command: (bin, args) => ({ file: bin, args }),
      prepare: () => {},
    }
  }

  const ids = `${NOBODY_UID}:${NOBODY_UID}`
  return {
    dropping: true,
    command: (bin, args) => ({
      file: 'setpriv',
      args: [`--reuid=${NOBODY_UID}`, `--regid=${NOBODY_UID}`, '--clear-groups', bin, ...args],
    }),
    prepare: (dirs) => {
      for (const dir of dirs) {
        if (!existsSync(dir)) continue
        // Owned by root on a first root boot, and by nobody afterwards; a
        // recursive chown is cheap on a directory holding a few MB.
        const child = spawnSync('chown', ['-R', ids, dir])
        if (child.status !== 0) {
          throw new Error(`[dopame] chown -R ${ids} ${dir} failed`)
        }
        // Ownership is not enough: every directory between / and the data
        // directory has to be traversable by `nobody`. Running as root with the
        // data directory under a 0700 home directory is the case that fails,
        // and it fails with a permission error deep inside PostgreSQL unless it
        // is caught here.
        const reachable = spawnSync('setpriv', [
          `--reuid=${NOBODY_UID}`,
          `--regid=${NOBODY_UID}`,
          '--clear-groups',
          'test',
          '-x',
          dir,
        ])
        if (reachable.status !== 0) {
          throw new Error(
            `[dopame] the database user (uid ${NOBODY_UID}) cannot reach ${dir}. ` +
              'Running the backend as root requires the data directory to sit somewhere ' +
              'that user can traverse (not under a 0700 home directory).'
          )
        }
      }
    },
  }
}

/**
 * Initialise and start PostgreSQL.
 *
 * `initdb` runs once per data directory; the cluster is created with a C locale
 * so collation does not depend on the machine that first booted it.
 */
async function startPostgres(postgres: string): Promise<number> {
  const bin = (name: string) => join(postgres, 'bin', name)
  const data = postgresDataDir()
  const launcher = databaseLauncher()
  // The platform's socket directory belongs to the session user; when the
  // database has to run as `nobody` its socket goes in our own data directory
  // instead, so nothing outside the app's folder changes owner. The path stays
  // well under the 107-byte limit for unix socket paths.
  const sockets = (() => {
    if (!launcher.dropping) return socketsDir()
    const dir = join(dataDir(), 'pg-socket')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  })()

  // A directory without PG_VERSION is the residue of an initdb that was killed
  // (a closed window, a reboot mid-bootstrap). initdb refuses to write into a
  // non-empty directory, so such a directory has to go before it would fail
  // forever; there is nothing to lose in it, the cluster was never usable.
  if (!existsSync(join(data, 'PG_VERSION')) && existsSync(data)) {
    for (const entry of readdirSync(data)) {
      rmSync(join(data, entry), { recursive: true, force: true })
    }
  }

  launcher.prepare([data, sockets])

  if (!existsSync(join(data, 'PG_VERSION'))) {
    await new Promise<void>((resolve, reject) => {
      const initdb = launcher.command(bin('initdb'), [
        '-D',
        data,
        '-U',
        'postgres',
        '-A',
        'trust',
        '-E',
        'UTF8',
        '--locale=C',
      ])
      const child = spawn(initdb.file, initdb.args, {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, LC_ALL: 'C' },
      })
      child.on('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`initdb failed with code ${code}`))
      )
      child.on('error', reject)
    })
  }

  const port = await freeLoopbackPort()
  const postgresCommand = launcher.command(bin('postgres'), [
    '-D',
    data,
    '-k',
    sockets,
    '-p',
    String(port),
    '-c',
    // No quotes: these arguments are passed to `spawn` without a shell, so
    // PostgreSQL would take the quotes literally and try to resolve the host
    // name `'127.0.0.1'` ("could not create any TCP/IP sockets").
    'listen_addresses=127.0.0.1',
    '-c',
    'unix_socket_permissions=0700',
    // The backend's box is at most 4 GiB and is shared with Next, the relay and
    // Redis; these numbers are sized for that, not for a dedicated database host.
    '-c',
    'shared_buffers=128MB',
    '-c',
    'max_connections=64',
    '-c',
    'work_mem=8MB',
    '-c',
    'log_min_messages=warning',
  ])
  const child = spawnService('postgres', postgresCommand.file, postgresCommand.args)

  // The probe speaks the wire protocol from a child process: a bare TCP connect
  // succeeds before recovery finishes, and this process's own sockets are not the
  // path the app uses. See `probe.ts`.
  await waitForService('postgres', child, async () => postgresIsReady(port), 'postgres')
  return port
}

/**
 * Create the application's database.
 *
 * Two outcomes are normal rather than errors: the database already exists (a
 * second boot, or a data directory carried over), and the postmaster still
 * finishing startup, which it reports as a connection error. Both are retried
 * or swallowed, so a first boot never depends on millisecond timing.
 */
async function ensureDatabase(postgres: string, port: number): Promise<void> {
  const attempt = () =>
    new Promise<{ ok: boolean; stderr: string }>((resolve, reject) => {
      // `-h` takes a host only; handing it `host:port` makes libpq treat the
      // whole string as a host name. The port goes in `-p`.
      const child = spawn(join(postgres, 'bin', 'createdb'), [
        '-h',
        '127.0.0.1',
        '-p',
        String(port),
        '-U',
        'postgres',
        'simstudio',
      ])
      let stderr = ''
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk)
      })
      child.on('exit', (code) => resolve({ ok: code === 0, stderr }))
      child.on('error', reject)
    })

  const deadline = Date.now() + START_TIMEOUT_MS
  for (;;) {
    const { ok, stderr } = await attempt()
    if (ok || /already exists/i.test(stderr)) return
    const startingUp = /the database system is starting up/i.test(stderr)
    if (!startingUp || Date.now() > deadline) {
      throw new Error(`createdb failed: ${stderr.trim()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

async function startRedis(redis: string): Promise<number> {
  const port = await freeLoopbackPort()
  const child = spawnService('redis', redis, [
    '--port',
    String(port),
    '--bind',
    '127.0.0.1',
    '--protected-mode',
    'yes',
    // Redis here is a pub/sub bus and a cache; anything that must survive a
    // restart already lives in PostgreSQL.
    '--save',
    '',
    '--appendonly',
    'no',
    '--dir',
    redisDataDir(),
  ])

  await waitForService('redis', child, () => canPingRedis(port), 'redis')
  return port
}

/**
 * Start the bundled Socket.IO relay (`realtime/dist/index.js`).
 *
 * It stays a separate process because it owns the Yjs rooms and presence
 * bookkeeping for canvas collaboration; keeping it out of the Next process means
 * a large collaboration payload cannot stall page rendering, and it matches how
 * upstream runs the service.
 */
async function startRealtime(
  bundles: RuntimeBundles,
  moduleDir: string,
  databaseUrl: string,
  redisUrl: string
): Promise<number | null> {
  const candidates = [
    process.env.ACDE_APP_REALTIME_ENTRY,
    // The backend's working directory is the app's *data* directory, so a
    // cwd-relative lookup only works when someone launches it from the package
    // by hand. Search upwards from the running module instead.
    findUpwards(moduleDir, 'realtime', 'dist', 'index.js'),
    join(process.cwd(), 'realtime', 'dist', 'index.js'),
  ].filter((value): value is string => Boolean(value))
  const entryPath = candidates.find((candidate) => existsSync(candidate))
  if (!entryPath) {
    // Not fatal: the app stays usable, only live collaboration is missing.
    // eslint-disable-next-line no-console
    console.error('[dopame] realtime bundle not found; continuing without a collaboration relay')
    return null
  }

  const port = await freeLoopbackPort()
  const child = spawnService('realtime', join(bundles.node, 'bin', 'node'), [entryPath], {
    // The relay validates its environment at module load and exits if any of
    // these is missing, so they are passed explicitly rather than relied on to
    // arrive through the inherited `process.env`.
    PORT: String(port),
    DATABASE_URL: databaseUrl,
    REDIS_URL: redisUrl,
    NODE_ENV: 'production',
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL || 'http://acde.local',
    INTERNAL_API_SECRET: process.env.INTERNAL_API_SECRET,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL || 'http://acde.local',
    // Same-origin pages reach the relay through the app; the relay's own origin
    // list is what Socket.IO checks the handshake against.
    ALLOWED_ORIGINS: process.env.ACDE_APP_ORIGIN || 'http://acde.local',
  })

  try {
    await waitForService('the collaboration relay', child, () => canReachHealth(port), 'realtime')
    return port
  } catch (error) {
    // A relay that cannot come up must not keep the app from opening; the
    // window works, collaboration does not. The cause is in the error message
    // and in its log file, so it is loud in the log rather than silent.
    // eslint-disable-next-line no-console
    console.error('[dopame] collaboration relay did not start', error)
    return null
  }
}

function endpointsOf(record: SharedRuntime): ServiceEndpoints {
  return {
    databaseUrl: `postgresql://postgres@127.0.0.1:${record.postgresPort}/simstudio`,
    redisUrl: `redis://127.0.0.1:${record.redisPort}`,
    socketServerUrl: record.realtimePort ? `http://127.0.0.1:${record.realtimePort}` : null,
  }
}

/**
 * Start (or attach to) every service the app needs and return their endpoints.
 *
 * Safe to call from several backend processes at once: the first one boots the
 * services under a lock, the others wait for the record and attach.
 */
export async function startServices(
  bundles: RuntimeBundles,
  moduleDir: string,
  hooks: StartupHooks = {}
): Promise<ServiceEndpoints> {
  if (endpoints) return endpoints

  const existing = readRuntimeRecord()
  if (
    existing &&
    existing.payloadVersion === bundles.version &&
    (await runtimeIsHealthy(existing))
  ) {
    // Another window's backend already runs everything, and it is alive.
    endpoints = endpointsOf(existing)
    return endpoints
  }

  if (acquireBootLock()) {
    try {
      // Someone may have finished between the check above and the lock.
      const current = readRuntimeRecord()
      if (
        current &&
        current.payloadVersion === bundles.version &&
        (await runtimeIsHealthy(current))
      ) {
        endpoints = endpointsOf(current)
        return endpoints
      }

      const postgresPort = await startPostgres(bundles.postgres)
      await ensureDatabase(bundles.postgres, postgresPort)
      const redisPort = await startRedis(bundles.redis)
      const databaseUrl = `postgresql://postgres@127.0.0.1:${postgresPort}/simstudio`
      const redisUrl = `redis://127.0.0.1:${redisPort}`

      // Migrations first: the relay validates the live schema at startup and
      // exits when it does not match, so on a fresh data directory it has to
      // find a migrated database rather than an empty one.
      await hooks.beforeRealtime?.({ databaseUrl, redisUrl })

      const realtimePort = await startRealtime(bundles, moduleDir, databaseUrl, redisUrl)

      const record: SharedRuntime = {
        payloadVersion: bundles.version,
        postgresPort,
        redisPort,
        realtimePort,
        ownerPid: process.pid,
        startedAt: new Date().toISOString(),
      }
      writeRuntimeRecord(record)
      ownsServices = true
      endpoints = endpointsOf(record)
      return endpoints
    } finally {
      releaseBootLock()
    }
  }

  // Another backend is booting: attach instead of competing.
  const record = await waitForRuntimeRecord(
    (candidate) =>
      candidate.payloadVersion === bundles.version ? runtimeIsHealthy(candidate) : Promise.resolve(false)
  )
  if (!record) {
    throw new Error('[dopame] timed out waiting for the shared services to come up')
  }
  endpoints = endpointsOf(record)
  return endpoints
}

/**
 * Stop the services this process started.
 *
 * A backend that merely attached to another window's services must not stop
 * them: that would break the window that owns them. Only the owner stops, and
 * only while it is still the recorded owner.
 */
export function stopServices(): void {
  const record = readRuntimeRecord()
  const stillOwner = ownsServices && record?.ownerPid === process.pid
  if (!stillOwner) {
    endpoints = null
    return
  }

  for (const { name, child } of [...children].reverse()) {
    try {
      child.kill('SIGTERM')
    } catch {
      // eslint-disable-next-line no-console
      console.error(`[dopame] failed to signal ${name}`)
    }
  }
  children.length = 0
  clearRuntimeRecord()
  endpoints = null
  ownsServices = false
}

/** True while this process is the one that owns the shared services. */
export function isServiceOwner(): boolean {
  return ownsServices
}

/** Exposed so the bootstrap can report a record left by a dead owner. */
export function describeStaleRecord(): string | null {
  const record = readRuntimeRecord()
  if (!record) return null
  if (isOwnerAlive(record)) return null
  return `services were last started by pid ${record.ownerPid} at ${record.startedAt}`
}