import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyEnvironment, applyLlmEndpoint, applyVendorRuntime, resolveLlmEndpoint } from './env'
import { isDopame } from './paths'

/**
 * Single entry point for everything Dopame-specific that has to happen before
 * the app can serve a request:
 *
 *   1. unpack the shipped native payloads (PostgreSQL+pgvector, Node.js),
 *   2. start the bundled PostgreSQL + Redis (no-op for an external dev setup),
 *   3. publish the environment variables the app reads,
 *   4. apply pending database migrations.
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

  // First, before anything writes: point Next's data cache at the data
  // directory. The installed package is program files — read-only input that
  // `acdev dev` watches for rebuilds — so a cache write there restarts the
  // backend under the user. See `next-cache.ts`.
  const { relocateNextCache } = await import('./next-cache')
  relocateNextCache()

  const { ensureVendorBundles } = await import('./vendor')
  const { startServices, stopServices } = await import('./services')

  // Node.js first: the sandbox worker is spawned by path lookup, so it has to be
  // on PATH before the first execution request, and the realtime relay is itself
  // a node process.
  const bundles = ensureVendorBundles(moduleDir) as unknown as {
    postgres: string
    node: string
    redis: string
    version: string
  }
  applyVendorRuntime(bundles as unknown as Record<string, string>)

  // Code execution runs the sandbox worker from a `node` child process; on
  // Dopame the working directory is the data directory, so the worker has to be
  // reachable from there. See `worker.ts`.
  const { ensureExecutionWorker } = await import('./worker')
  ensureExecutionWorker(moduleDir)

  // The worker `require`s the `isolated-vm` addon from a plain `node` process,
  // which cannot see the packaged module graph. The addon ships under `vendor/`
  // and is unpacked into the data directory; `buildWorkerEnv()` forwards this
  // path as the worker's `NODE_PATH`. See `isolated-vm.ts`.
  const { isolatedVmNodePath } = await import('./isolated-vm')
  const isolatedVmModules = isolatedVmNodePath()
  if (isolatedVmModules) process.env.DOPAME_IVM_NODE_PATH = isolatedVmModules

  // Secrets and the fixed origin have to exist before any child process starts:
  // the collaboration relay validates `BETTER_AUTH_SECRET`, `INTERNAL_API_SECRET`
  // and `NEXT_PUBLIC_APP_URL` at module load and exits when one is missing.
  applyEnvironment()

  const shutdown = () => stopServices()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)

  try {
    // Migrations run inside `startServices`, after PostgreSQL and Redis are up and
    // before the collaboration relay starts: the relay checks the live schema at
    // boot and refuses to serve when it does not match its compiled queries, which
    // is exactly the state of a first run if migrations came later.
    const endpoints = await startServices(bundles, moduleDir, {
      beforeRealtime: async ({ databaseUrl }) => {
        const { applyMigrations } = await import('./migrate')
        const { createLogger } = await import('@sim/logger')
        const logger = createLogger('DopameBootstrap')
        await applyMigrations(moduleDir, databaseUrl, (message, detail) =>
          logger.info(message, detail)
        )
      },
    })
    applyEnvironment(endpoints.databaseUrl, endpoints.redisUrl, endpoints.socketServerUrl)

    // The agent block needs a model. A configured endpoint wins; otherwise the
    // built-in offline stand-in is started so a fresh install can run a workflow
    // without any account or network. See `mock-llm.ts` for what it does.
    const configured = resolveLlmEndpoint()
    if (configured) {
      applyLlmEndpoint(configured)
    } else {
      const { startMockLlm } = await import('./mock-llm')
      const mock = await startMockLlm()
      applyLlmEndpoint({ ...mock, model: null, isMock: true })
      process.once('SIGTERM', mock.close)
      process.once('SIGINT', mock.close)
    }
  } catch (error) {
    // A boot that fails half way has already started PostgreSQL and Redis. They
    // hold the data directory and the ports, so the next attempt would fight the
    // leftovers; stop them before the error propagates, then let it fail loudly.
    stopServices()
    throw error
  }
}