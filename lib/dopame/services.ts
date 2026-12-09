import { spawn, type ChildProcess } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import { existsSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { logDir, postgresDataDir, redisDataDir, socketsDir, vendorDir } from './paths'

/**
 * Supervisor for the two services Sim needs: PostgreSQL (with pgvector) and
 * Redis. Both ship inside the app (`backend.files`), start as child processes
 * of the backend, keep their data in `ACDE_APP_DATA`, and are stopped by the
 * runtime together with the backend's process group.
 *
 * PostgreSQL listens on a unix socket in `ACDE_APP_SOCKETS` only (no TCP at
 * all). Redis speaks TCP on 127.0.0.1 because `node-redis` takes a URL and has
 * no socket-path form; the port is picked at start time from the ephemeral
 * range and never fixed.
 */

export interface ServiceEndpoints {
  databaseUrl: string
  redisUrl: string
}

const PG_SOCKET_NAME = '.s.PGSQL.5432'
const START_TIMEOUT_MS = 60_000

let started = false
let endpoints: ServiceEndpoints | null = null
const children: Array<{ name: string; child: ChildProcess }> = []

/** Binaries shipped by this app, resolved relative to the backend module dir. */
function binaries(moduleDir: string) {
  const vendor = vendorDir(moduleDir)
  return {
    initdb: join(vendor, 'postgres', 'bin', 'initdb'),
    postgres: join(vendor, 'postgres', 'bin', 'postgres'),
    psql: join(vendor, 'postgres', 'bin', 'psql'),
    createdb: join(vendor, 'postgres', 'bin', 'createdb'),
    redis: join(vendor, 'redis', 'redis-server'),
  }
}

function logFilePath(name: string): string {
  return join(logDir(), `${name}.log`)
}

function spawnService(name: string, bin: string, args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  const out = openSync(logFilePath(name), 'a')
  const child = spawn(bin, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', out, out],
    // Foreground: the runtime stops the whole process group when the backend
    // stops, so a daemonised service would escape and leak.
    detached: false,
  })
  child.on('exit', (code, signal) => {
    // eslint-disable-next-line no-console
    console.error(`[dopame] ${name} exited (code=${code} signal=${signal})`)
  })
  children.push({ name, child })
  return child
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = START_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`[dopame] timed out waiting for ${description}`)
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

async function ensurePostgres(moduleDir: string): Promise<string> {
  const bin = binaries(moduleDir)
  const data = postgresDataDir()
  const sockets = socketsDir()
  const socketPath = join(sockets, PG_SOCKET_NAME)

  if (!existsSync(join(data, 'PG_VERSION'))) {
    // First start: initialise the cluster here, in the app's data directory.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        bin.initdb,
        ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
        {
          stdio: ['ignore', 'inherit', 'inherit'],
          env: { ...process.env, LC_ALL: 'C' },
        }
      )
      child.on('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`initdb failed with code ${code}`))
      )
      child.on('error', reject)
    })
  }

  if (!existsSync(socketPath)) {
    spawnService('postgres', bin.postgres, [
      '-D',
      data,
      '-k',
      sockets,
      '-c',
      "listen_addresses=''",
      '-c',
      'unix_socket_permissions=0700',
      // The backend box is at most 4 GiB and shares it with Next; keep the
      // cluster modest instead of taking the defaults meant for a whole host.
      '-c',
      'shared_buffers=128MB',
      '-c',
      'max_connections=64',
      '-c',
      'work_mem=8MB',
    ])
    await waitFor(() => existsSync(socketPath), `postgres socket ${socketPath}`)
  }

  // Create the application database on first run (idempotent).
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      bin.createdb,
      ['-h', sockets, '-p', '5432', '-U', 'postgres', 'simstudio'],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    let stderr = ''
    child.stderr?.on('data', (d) => {
      stderr += String(d)
    })
    child.on('exit', (code) => {
      // 1 with "already exists" is the normal path after the first boot.
      if (code === 0 || /already exists/i.test(stderr)) resolve()
      else reject(new Error(`createdb failed (${code}): ${stderr.trim()}`))
    })
    child.on('error', reject)
  })

  return `postgresql://postgres@localhost/simstudio?host=${encodeURIComponent(sockets)}`
}

async function ensureRedis(moduleDir: string): Promise<string> {
  const bin = binaries(moduleDir)
  const port = await freeLoopbackPort()
  spawnService('redis', bin.redis, [
    '--port',
    String(port),
    '--bind',
    '127.0.0.1',
    '--save',
    '',
    '--appendonly',
    'no',
    '--dir',
    redisDataDir(),
  ])

  await waitForRedis(port)

  return `redis://127.0.0.1:${port}`
}

function ping(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    socket.setTimeout(1000)
    socket.on('connect', () => socket.write('PING\r\n'))
    socket.on('data', (buf) => {
      resolve(String(buf).startsWith('+PONG'))
      socket.destroy()
    })
    socket.on('timeout', () => {
      resolve(false)
      socket.destroy()
    })
    socket.on('error', () => resolve(false))
  })
}

async function waitForRedis(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await ping(port)) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('[dopame] redis did not answer PING')
}

/**
 * Start (idempotently) every service the app needs and return their endpoints.
 */
export async function startServices(moduleDir: string): Promise<ServiceEndpoints> {
  if (started && endpoints) return endpoints
  const databaseUrl = await ensurePostgres(moduleDir)
  const redisUrl = await ensureRedis(moduleDir)
  endpoints = { databaseUrl, redisUrl }
  started = true
  return endpoints
}

/** Stop the services we started (used on shutdown and in tests). */
export function stopServices(): void {
  for (const { name, child } of children.reverse()) {
    try {
      child.kill('SIGTERM')
    } catch {
      // eslint-disable-next-line no-console
      console.error(`[dopame] failed to signal ${name}`)
    }
  }
  children.length = 0
  started = false
  endpoints = null
}