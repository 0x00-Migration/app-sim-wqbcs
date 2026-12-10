import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getPostgresErrorCode } from '@sim/utils/errors'
import { backoffWithJitter } from '@sim/utils/retry'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Sql } from 'postgres'
import { runScriptMigrations } from '../../packages/db/script-migrations'

/**
 * Applies the database schema on first start (and after every upgrade).
 *
 * Upstream applies migrations from a separate container
 * (`packages/db/scripts/migrate.ts`, run by `bun run db:migrate`) before the app
 * container starts. A Dopame app has no such step, so this module does the same
 * work from inside the backend, before it serves the first request.
 *
 * **Why this is a re-implementation rather than a subprocess call.** The
 * obvious approach — spawn `bun run packages/db/scripts/migrate.ts` — does not
 * survive the standalone build. That script is TypeScript outside the Next
 * graph, so it is not bundled, and it imports `drizzle-orm`, `postgres` and the
 * `@sim/*` workspace packages by name. Next traces only what the server bundle
 * imports; the standalone tree has no `node_modules/drizzle-orm` and no
 * `node_modules/@sim`, so the script dies with `Cannot find module` on the very
 * first import. Tracing those in would mean shipping a second, parallel
 * dependency tree with its own version skew.
 *
 * Running in-process removes the problem at its source: everything below is
 * imported normally, so the bundler includes it and the shipped tree is
 * complete by construction. Upstream's order is preserved exactly — advisory
 * lock, drizzle SQL migrations, script migrations, invalid-index report —
 * because each step depends on the previous one having finished.
 *
 * The one thing deliberately not copied is upstream's `process.exit(1)`: a
 * failure here throws into the bootstrap, which stops the services and reports
 * through the app's own logger instead of killing the process mid-startup.
 *
 * Statements go through `client.unsafe` with literal SQL rather than the tagged
 * template: every value in them is a module constant, and the tagged form's
 * parameter binding is typed to reject the `bigint` the advisory lock key needs.
 */

/**
 * Cross-process migration lock. Several windows of this app can open at once,
 * and each starts its own backend; without the lock two of them would run
 * drizzle's `migrate()` concurrently, which has no built-in serialization.
 * Kept as a decimal string so it can be inlined into SQL as a `bigint`.
 */
const MIGRATION_LOCK_KEY = '4961002270'
const LOCK_ACQUIRE_DEADLINE_MS = 30 * 60_000
const LOCK_RETRY_INTERVAL_MS = 5_000

/**
 * How long a single DDL statement may queue for a table lock. Without it, DDL
 * waiting on an AccessExclusiveLock blocks every other query on that table for
 * the whole wait.
 */
const DDL_LOCK_TIMEOUT = '5s'
/** Time-based budget for retrying lock timeouts, kept under the lock deadline. */
const MIGRATE_LOCK_RETRY_BUDGET_MS = 20 * 60_000
const MIGRATE_RETRY_BACKOFF = { baseMs: 2_000, maxMs: 30_000 } as const

const CONNECT_MAX_ATTEMPTS = 10
const CONNECT_RETRY_BACKOFF = { baseMs: 1_000, maxMs: 15_000 } as const

/** `55P03` — `lock_not_available`, what `lock_timeout` raises on expiry. */
const LOCK_NOT_AVAILABLE = '55P03'

/**
 * Codes that mean "the database was momentarily unreachable", not "the
 * migration is wrong": the connection-exception class, exhausted connection
 * slots, and the driver's own transport codes.
 */
const TRANSIENT_CONNECT_CODES = new Set([
  '53300',
  '53400',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
])

type Log = (message: string, detail?: Record<string, unknown>) => void

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

function isTransientConnectError(error: unknown): boolean {
  const code = getPostgresErrorCode(error)
  if (!code) return false
  return TRANSIENT_CONNECT_CODES.has(code) || code.startsWith('08')
}

export async function applyMigrations(
  moduleDir: string,
  databaseUrl: string,
  log: Log
): Promise<void> {
  const folder = findMigrationsFolder(moduleDir)
  if (!folder) {
    throw new Error(
      `[dopame] migrations folder not found next to ${moduleDir}; expected packages/db/migrations in the package`
    )
  }

  const { drizzle } = await import('drizzle-orm/postgres-js')
  const { migrate } = await import('drizzle-orm/postgres-js/migrator')
  const { default: postgres } = await import('postgres')

  // `max_lifetime: null` pins the session for the whole run: the driver default
  // recycles connections after 30–60 min, which would silently drop the session
  // advisory lock and the session `SET`s while the run is still going.
  const client = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 15,
    max_lifetime: null,
    connection: { application_name: 'sim-migrate' },
    onnotice: () => {},
  })

  try {
    await connectWithRetry(client, log)
    const lockPid = await acquireLock(client, log)
    try {
      await runSqlMigrations(client, migrate, drizzle(client), folder, lockPid, log)
      // Script migrations run in the same session, right after the SQL phase,
      // so each one sees the fully migrated schema of this release.
      await runScriptMigrations(client)
      await warnOnInvalidIndexes(client, log)
    } finally {
      // A failed unlock must not mask a successful migration: the session lock
      // is released when the connection closes either way.
      try {
        await client.unsafe(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY}::bigint)`)
      } catch (error) {
        log('[dopame] pg_advisory_unlock failed; the lock is released with the session', {
          error: String(error),
        })
      }
    }
  } finally {
    await client.end({ timeout: 5 })
  }
}

async function connectWithRetry(client: Sql, log: Log): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.unsafe('SELECT 1')
      return
    } catch (error) {
      if (!isTransientConnectError(error) || attempt >= CONNECT_MAX_ATTEMPTS) throw error
      const delayMs = backoffWithJitter(attempt, null, CONNECT_RETRY_BACKOFF)
      log(`[dopame] database unavailable; retrying in ${Math.round(delayMs)}ms`, {
        attempt,
        code: getPostgresErrorCode(error),
      })
      await sleep(delayMs)
    }
  }
}

async function acquireLock(client: Sql, log: Log): Promise<number> {
  const deadline = Date.now() + LOCK_ACQUIRE_DEADLINE_MS
  for (;;) {
    const rows = await client.unsafe<{ locked: boolean; pid: number }[]>(
      `SELECT pg_try_advisory_lock(${MIGRATION_LOCK_KEY}::bigint) AS locked, pg_backend_pid() AS pid`
    )
    const { locked, pid } = rows[0]
    if (locked) return pid
    if (Date.now() >= deadline) {
      throw new Error(
        '[dopame] timed out waiting for the migration advisory lock; another runner is likely stuck'
      )
    }
    log('[dopame] waiting for the migration advisory lock')
    await sleep(LOCK_RETRY_INTERVAL_MS)
  }
}

/**
 * Verify the session still holds the lock. A changed backend pid means the
 * driver recycled the connection and the lock was silently dropped — carrying
 * on would run migrations unserialized.
 */
async function assertLockHeld(client: Sql, lockPid: number): Promise<void> {
  const rows = await client.unsafe<{ pid: number }[]>('SELECT pg_backend_pid() AS pid')
  if (rows[0].pid !== lockPid) {
    throw new Error(
      `[dopame] database session changed mid-run (${lockPid} -> ${rows[0].pid}); ` +
        'the migration advisory lock was lost'
    )
  }
}

/**
 * Run drizzle's migrations, retrying `lock_timeout` expiry within a time budget.
 *
 * Each attempt re-checks the lock session and re-asserts the session timeouts,
 * because a migration file may have changed them and `SET` cannot be
 * parameterized. A retry is safe: drizzle rolls the failed batch back, and
 * statements after an embedded `COMMIT;` are written to be idempotent.
 */
async function runSqlMigrations(
  client: Sql,
  migrate: (
    db: PostgresJsDatabase<Record<string, never>>,
    options: { migrationsFolder: string }
  ) => Promise<void>,
  db: PostgresJsDatabase<Record<string, never>>,
  folder: string,
  lockPid: number,
  log: Log
): Promise<void> {
  const startedAt = Date.now()
  for (let attempt = 1; ; attempt++) {
    try {
      await assertLockHeld(client, lockPid)
      await client.unsafe('SET statement_timeout = 0')
      await client.unsafe(`SET lock_timeout = '${DDL_LOCK_TIMEOUT}'`)
      await migrate(db, { migrationsFolder: folder })
      log('[dopame] SQL migrations applied', { folder })
      return
    } catch (error) {
      if (getPostgresErrorCode(error) !== LOCK_NOT_AVAILABLE) throw error
      const delayMs = backoffWithJitter(attempt, null, MIGRATE_RETRY_BACKOFF)
      const elapsedMs = Date.now() - startedAt
      if (elapsedMs + delayMs >= MIGRATE_LOCK_RETRY_BUDGET_MS) throw error
      log(
        `[dopame] migration DDL hit lock_timeout; retrying in ${Math.round(delayMs)}ms ` +
          `(${Math.round(elapsedMs / 1000)}s of ${Math.round(MIGRATE_LOCK_RETRY_BUDGET_MS / 1000)}s budget)`,
        { attempt }
      )
      await sleep(delayMs)
    }
  }
}

/**
 * A `CONCURRENTLY` build that fails partway leaves an INVALID index, and
 * `IF NOT EXISTS` skips it forever. Warn rather than fail: the migration itself
 * committed.
 */
async function warnOnInvalidIndexes(client: Sql, log: Log): Promise<void> {
  try {
    const rows = await client.unsafe<{ schema: string; index: string }[]>(`
      SELECT n.nspname AS schema, c.relname AS index
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT i.indisvalid
    `)
    for (const row of rows) {
      log(`[dopame] invalid index ${row.schema}.${row.index}; drop and rebuild it`)
    }
  } catch (error) {
    log('[dopame] could not check for invalid indexes', { error: String(error) })
  }
}

function findMigrationsFolder(moduleDir: string): string | null {
  // The caller lives deep inside the standalone tree while the migrations sit
  // at the backend root, so walk upwards rather than assume a depth.
  let dir = moduleDir
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'packages', 'db', 'migrations')
    if (existsSync(join(candidate, 'meta'))) return candidate
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  const cwdCandidate = join(process.cwd(), 'packages', 'db', 'migrations')
  return existsSync(join(cwdCandidate, 'meta')) ? cwdCandidate : null
}