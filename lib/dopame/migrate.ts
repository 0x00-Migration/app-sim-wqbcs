import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Applies the database schema on first start (and after every upgrade).
 *
 * Sim ships its schema as drizzle migrations in `packages/db/migrations`, which
 * `acdev build` copies next to the backend through `backend.files`. Upstream
 * runs them from a separate container (`bun run db:migrate`); a Dopame app has
 * no such step, so the backend does it itself, before serving the first request.
 *
 * Re-running on every boot is what the drizzle migrator is designed for: it
 * journals applied migrations and no-ops when there is nothing pending.
 */
export async function applyMigrations(moduleDir: string, databaseUrl: string): Promise<void> {
  const folder = findMigrationsFolder(moduleDir)
  if (!folder) {
    throw new Error(
      `[dopame] migrations folder not found next to ${moduleDir}; expected packages/db/migrations in backend.files`
    )
  }

  const { drizzle } = await import('drizzle-orm/postgres-js')
  const { migrate } = await import('drizzle-orm/postgres-js/migrator')
  const { default: postgres } = await import('postgres')

  const client = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 15,
    // Keep the session pinned for the whole run: migrations rely on session
    // settings (`lock_timeout`, `statement_timeout`) staying in effect.
    max_lifetime: null,
    onnotice: () => {},
  })

  try {
    await migrate(drizzle(client), { migrationsFolder: folder })
  } finally {
    await client.end({ timeout: 5 })
  }
}

function findMigrationsFolder(moduleDir: string): string | null {
  // Same reasoning as `vendorDir`: the caller may live deep inside the
  // standalone tree, while the migrated folder sits at the backend root.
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