import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Filesystem layout for the Dopame build of Sim.
 *
 * Dopame gives a backend three places (see the platform notes):
 *   - `ACDE_APP_DATA`: the app's private, persistent directory. Everything we
 *     write at run time lives here, never next to the installed code.
 *   - `ACDE_APP_SOCKETS`: a per-session directory for unix sockets, recreated
 *     every time the backend starts.
 *   - the backend's own directory: read-only program files shipped in
 *     `backend.files`.
 *
 * Outside Dopame (`next dev` on a developer machine) neither variable is set,
 * so we fall back to a gitignored `.devdata/` in the project and to the system
 * temp directory for sockets.
 */

const DEV_DATA_DIR_NAME = '.devdata'

function ensure(dir: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** True when the backend is running inside the Dopame runtime. */
export function isDopame(): boolean {
  return Boolean(process.env.ACDE_APP_DATA)
}

/** Root of everything the app writes at run time. */
export function dataDir(): string {
  const dir = process.env.ACDE_APP_DATA || resolve(process.cwd(), DEV_DATA_DIR_NAME)
  return ensure(dir)
}

/** Directory for unix sockets. Dopame recreates it on every backend start. */
export function socketsDir(): string {
  const dir = process.env.ACDE_APP_SOCKETS || join(ensure(join(dataDir(), 'sockets')))
  return ensure(dir)
}

/** Postgres cluster directory (initdb target). */
export function postgresDataDir(): string {
  return ensure(join(dataDir(), 'postgres'))
}

/** Redis working directory (its dump/RDB lives here; we run without persistence). */
export function redisDataDir(): string {
  return ensure(join(dataDir(), 'redis'))
}

/** Uploaded files and other app assets. */
export function storageDir(): string {
  return ensure(join(dataDir(), 'uploads'))
}

/** Logs for the services we supervise. */
export function logDir(): string {
  return ensure(join(dataDir(), 'logs'))
}

/**
 * Directory holding the programs we ship in `backend.files`.
 *
 * In an `acdev build` package the backend bundle sits at `backend/server.js`
 * and `backend.files` are copied next to it, so `import.meta.dir`-relative
 * lookups keep working. `ACDE_APP_ROOT` is not provided by the runtime, so the
 * caller passes its own module directory.
 */
export function vendorDir(moduleDir: string): string {
  // The bundled backend keeps `vendor/` at its root, but the instrumentation
  // hook that calls this may itself live several directories deep (Next copies
  // it into `.next/server/...` under standalone), so walk upwards.
  return findUpwards(moduleDir, 'vendor') ?? join(moduleDir, '..', 'vendor')
}

/**
 * Walk from `start` towards the filesystem root looking for `name`.
 *
 * The backend bundle lives several directories below the packaged root once Next
 * has copied it into `.next/server/...`, so anything that ships in
 * `backend.files` has to be found by walking up rather than by a fixed `../..`
 * that only holds for one layout.
 */
export function findUpwards(start: string, ...name: string[]): string | null {
  let dir = start
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, ...name)
    if (existsSync(candidate)) return candidate
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}