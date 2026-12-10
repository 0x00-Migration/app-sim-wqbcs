import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { dataDir, isDopame } from './paths'

/**
 * Runtime environment for the Dopame build.
 *
 * Two classes of values:
 *   - fixed: the page origin is `http://acde.local` on Dopame, so the auth base
 *     URL and the public app URL are constants here. `NEXT_PUBLIC_APP_URL` is
 *     also baked at build time through `.env.production` — keep the two in sync.
 *   - generated once per install: the signing/encryption secrets. They live in
 *     `ACDE_APP_DATA/secrets.json` so a restart (or a reinstall over the same
 *     data directory) keeps sessions and sealed tokens valid, which is what the
 *     "data survives" requirement is about.
 */

const FIXED_ORIGIN = 'http://acde.local'

interface Secrets {
  BETTER_AUTH_SECRET: string
  ENCRYPTION_KEY: string
  INTERNAL_API_SECRET: string
  API_ENCRYPTION_KEY: string
  CRON_SECRET: string
}

const SECRET_KEYS = Object.keys({
  BETTER_AUTH_SECRET: 1,
  ENCRYPTION_KEY: 1,
  INTERNAL_API_SECRET: 1,
  API_ENCRYPTION_KEY: 1,
  CRON_SECRET: 1,
} satisfies Record<keyof Secrets, 1>) as Array<keyof Secrets>

function secretsPath(): string {
  return join(dataDir(), 'secrets.json')
}

function loadOrCreateSecrets(): Secrets {
  const path = secretsPath()
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Secrets>
      const complete = SECRET_KEYS.every(
        (key) => typeof parsed[key] === 'string' && (parsed[key] as string).length >= 32
      )
      if (complete) return parsed as Secrets
    } catch {
      // fall through and regenerate: a corrupt file must not brick the app
    }
  }

  const created = Object.fromEntries(
    SECRET_KEYS.map((key) => [key, randomBytes(32).toString('hex')])
  ) as unknown as Secrets

  writeFileSync(path, `${JSON.stringify(created, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // best effort on filesystems without POSIX modes
  }
  return created
}

/**
 * Set every environment variable the app reads, without touching ones the
 * developer already exported (so `SIM_*` overrides keep working locally).
 */
export function applyEnvironment(
  databaseUrl?: string,
  redisUrl?: string,
  socketServerUrl?: string | null
): void {
  const setIfAbsent = (key: string, value: string) => {
    if (!process.env[key]) process.env[key] = value
  }

  const secrets = loadOrCreateSecrets()
  // Assigned, not defaulted: `.env.production` carries build-time placeholders
  // for these names (page-data collection imports modules that read them at
  // scope), and the persisted secrets file is the only real source at runtime.
  process.env.BETTER_AUTH_SECRET = secrets.BETTER_AUTH_SECRET
  process.env.ENCRYPTION_KEY = secrets.ENCRYPTION_KEY
  process.env.INTERNAL_API_SECRET = secrets.INTERNAL_API_SECRET
  process.env.API_ENCRYPTION_KEY = secrets.API_ENCRYPTION_KEY
  process.env.CRON_SECRET = secrets.CRON_SECRET

  // The window origin is fixed by the platform; the app must trust it.
  const origin = process.env.ACDE_APP_ORIGIN || FIXED_ORIGIN
  setIfAbsent('BETTER_AUTH_URL', origin)
  setIfAbsent('NEXT_PUBLIC_APP_URL', origin)

  // Same reasoning as the secrets: this process started the database and knows
  // its real address, so it wins over anything a .env file may have supplied.
  if (databaseUrl) process.env.DATABASE_URL = databaseUrl
  if (redisUrl) process.env.REDIS_URL = redisUrl

  // Server-side calls into the collaboration relay go to its loopback port; the
  // page itself reaches the same server through the `/socket.io` proxy on the
  // app's own origin, so no public URL has to be published.
  if (socketServerUrl) {
    process.env.SOCKET_SERVER_URL = socketServerUrl
    setIfAbsent('NEXT_PUBLIC_SOCKET_URL', origin)
    // The relay's CORS allowlist is built from its own `ALLOWED_ORIGINS`; the
    // bundled relay is only ever reached through this app's proxy, and the
    // platform's host presents loopback origins, so the canonical origin is
    // listed first and the loopback spellings follow (see `socket-proxy.ts`).
    setIfAbsent(
      'ALLOWED_ORIGINS',
      [origin, 'http://localhost', 'http://localhost:3000', 'http://127.0.0.1:3000'].join(',')
    )
  }

  if (isDopame()) {
    setIfAbsent('NODE_ENV', 'production')
    // Nothing in this build talks to Sim Cloud's own telemetry.
    setIfAbsent('NEXT_TELEMETRY_DISABLED', '1')
    setIfAbsent('TELEMETRY_DISABLED', '1')
  }
}

/**
 * Route the agent block at a model.
 *
 * Order of preference, so the app never depends on outbound network to be usable:
 *   1. variables the operator already exported (a real key wins, always),
 *   2. `ACDE_APP_DATA/llm.json` — `{ "baseUrl", "apiKey", "model" }` for any
 *      OpenAI-compatible endpoint, including a hosted one,
 *   3. otherwise the built-in offline stand-in from `mock-llm.ts`.
 *
 * The endpoint is published through the `vLLM` provider, which is upstream's own
 * self-hosted OpenAI-compatible adapter: it reads `VLLM_BASE_URL`, needs no
 * database credential and needs no patch to any block.
 */
export interface LlmEndpoint {
  baseUrl: string
  apiKey: string
  model: string | null
  /** `true` when the endpoint is the built-in offline stand-in. */
  isMock: boolean
}

interface LlmFile {
  baseUrl?: string
  apiKey?: string
  model?: string
}

export function resolveLlmEndpoint(): LlmEndpoint | null {
  if (process.env.VLLM_BASE_URL) {
    return {
      baseUrl: process.env.VLLM_BASE_URL,
      apiKey: process.env.VLLM_API_KEY ?? 'empty',
      model: process.env.VLLM_MODEL ?? null,
      isMock: false,
    }
  }

  const path = join(dataDir(), 'llm.json')
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as LlmFile
      if (typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()) {
        return {
          baseUrl: parsed.baseUrl.trim(),
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : 'empty',
          model: typeof parsed.model === 'string' ? parsed.model : null,
          isMock: false,
        }
      }
    } catch {
      // A malformed file must not keep the app from starting; fall through to
      // the offline endpoint and let the operator fix the file.
    }
  }

  return null
}

/** Publish an LLM endpoint into the environment the providers read. */
export function applyLlmEndpoint(endpoint: LlmEndpoint): void {
  process.env.VLLM_BASE_URL = endpoint.baseUrl
  process.env.VLLM_API_KEY = endpoint.apiKey
  if (!process.env.VLLM_MODEL && endpoint.model) process.env.VLLM_MODEL = endpoint.model
  if (endpoint.isMock) process.env.DOPAME_OFFLINE_LLM = '1'
}

/**
 * Put the shipped Node.js on PATH so that `spawn('node', ...)` inside the code
 * execution layer resolves to the version this app packages.
 *
 * The backend itself runs on Node (Next.js standalone), and the sandbox worker
 * has to be the same runtime family as the one `isolated-vm`'s native binary was
 * built for. Prepending the vendored `bin` directory is enough: the upstream
 * spawn keeps `PATH` and nothing else, so no source patch is needed. The library
 * path matters for distributions that ship Node without its C++ runtime.
 */
export function applyVendorRuntime(bundles: Record<string, string>): void {
  const node = bundles.node
  if (!node) return

  const binDir = join(node, 'bin')
  if (!existsSync(join(binDir, 'node'))) return

  const pathEntries = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  if (!pathEntries.includes(binDir)) {
    process.env.PATH = [binDir, ...pathEntries].join(delimiter)
  }

  const libDir = join(node, 'lib')
  if (existsSync(libDir)) {
    const libEntries = (process.env.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean)
    if (!libEntries.includes(libDir)) {
      process.env.LD_LIBRARY_PATH = [libDir, ...libEntries].join(delimiter)
    }
  }
}