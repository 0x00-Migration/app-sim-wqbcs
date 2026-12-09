import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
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
export function applyEnvironment(databaseUrl?: string, redisUrl?: string): void {
  const setIfAbsent = (key: string, value: string) => {
    if (!process.env[key]) process.env[key] = value
  }

  const secrets = loadOrCreateSecrets()
  setIfAbsent('BETTER_AUTH_SECRET', secrets.BETTER_AUTH_SECRET)
  setIfAbsent('ENCRYPTION_KEY', secrets.ENCRYPTION_KEY)
  setIfAbsent('INTERNAL_API_SECRET', secrets.INTERNAL_API_SECRET)
  setIfAbsent('API_ENCRYPTION_KEY', secrets.API_ENCRYPTION_KEY)
  setIfAbsent('CRON_SECRET', secrets.CRON_SECRET)

  // The window origin is fixed by the platform; the app must trust it.
  const origin = process.env.ACDE_APP_ORIGIN || FIXED_ORIGIN
  setIfAbsent('BETTER_AUTH_URL', origin)
  setIfAbsent('NEXT_PUBLIC_APP_URL', origin)

  if (databaseUrl) setIfAbsent('DATABASE_URL', databaseUrl)
  if (redisUrl) setIfAbsent('REDIS_URL', redisUrl)

  if (isDopame()) {
    setIfAbsent('NODE_ENV', 'production')
    // Nothing in this build talks to Sim Cloud's own telemetry.
    setIfAbsent('NEXT_TELEMETRY_DISABLED', '1')
    setIfAbsent('TELEMETRY_DISABLED', '1')
  }
}