import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyEnvironment } from './env'
import { isDopame } from './paths'

/**
 * Single entry point for everything Dopame-specific that has to happen before
 * the app can serve a request:
 *
 *   1. start the bundled PostgreSQL + Redis (no-op for an external dev setup),
 *   2. publish the environment variables the app reads,
 *   3. apply pending database migrations.
 *
 * `instrumentation.ts` awaits this, so a failure here surfaces as a boot error
 * instead of a 500 on the first request that happens to touch the database.
 *
 * Runs once per process; safe to call again (tests, second instrumentation hook).
 */
let booting: Promise<void> | null = null

export function bootstrapDopame(): Promise<void> {
  booting ??= run()
  return booting
}

async function run(): Promise<void> {
  if (!isDopame()) {
    // `next dev` on a developer machine: PostgreSQL and Redis are the ones the
    // developer already runs, configured through `.env.local`.
    applyEnvironment()
    return
  }

  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const { startServices, stopServices } = await import('./services')

  const endpoints = await startServices(moduleDir)
  applyEnvironment(endpoints.databaseUrl, endpoints.redisUrl)

  const { applyMigrations } = await import('./migrate')
  await applyMigrations(moduleDir, endpoints.databaseUrl)

  const shutdown = () => stopServices()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}