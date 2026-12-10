#!/usr/bin/env node
/**
 * Layering gate for the Dopame adaptation layer (`lib/dopame/`).
 *
 * The migration is only worth anything if the platform layer stays a thin,
 * replaceable shell around an untouched upstream: everything the app needs from
 * Dopame goes through `lib/dopame/`, and nothing there reaches back into product
 * code. If that direction is broken once, the next upstream merge turns into
 * archaeology. This script fails the build when it happens.
 *
 * Two rules, both cheap to check and both things a human reviewer would flag:
 *
 *   1. Only platform-level imports. Node builtins, Next's server helpers, the
 *      database driver, `@sim/*` utilities and relative imports inside this
 *      directory. A product module (`@/lib/...`, `@/components/...`) imported
 *      here means platform code is reaching into the app.
 *   2. No machine-specific paths. `/root/...`, `/mnt/d/...`, `/home/<someone>`
 *      and `C:\` are facts about one developer's computer, not about Dopame.
 *
 * Run: `node scripts/check-layering.mjs` (also `bun run gate:layering`).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const layerDir = join(root, 'lib', 'dopame')

const ALLOWED_PACKAGES = [
  'next/server',
  'next/navigation',
  'postgres',
  'drizzle-orm',
  'server-only',
]

const ALLOWED_PREFIXES = ['node:', './', '../', '@sim/']

const FORBIDDEN_PATH_PATTERNS = [
  /['"`]\/root\//,
  /['"`]\/mnt\/[a-z]\//,
  /['"`]\/home\/[a-z0-9_-]+\//i,
  /['"`][A-Za-z]:\\\\/,
]

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)[^'"`\n]*?from\s*['"]([^'"]+)['"]/g

/** Every `.ts` file directly in `lib/dopame/`, tests excluded. */
function layerFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile())
}

function importSpecifiers(source) {
  const found = []
  for (const match of source.matchAll(IMPORT_RE)) found.push(match[1])
  return found
}

const problems = []

for (const file of layerFiles(layerDir)) {
  const source = readFileSync(file, 'utf8')
  const where = relative(root, file)

  for (const specifier of importSpecifiers(source)) {
    const allowed =
      ALLOWED_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`)) ||
      ALLOWED_PREFIXES.some((prefix) => specifier.startsWith(prefix))
    if (!allowed) {
      problems.push(`${where}: imports "${specifier}", which is outside the platform layer`)
    }
  }

  for (const pattern of FORBIDDEN_PATH_PATTERNS) {
    const hit = source.match(pattern)
    if (hit) problems.push(`${where}: hard-codes a machine-specific path (${hit[0]})`)
  }
}

if (problems.length > 0) {
  console.error('Layering gate failed:\n')
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error(
    `\n${problems.length} problem(s). Keep lib/dopame/ on platform imports and relative paths.`
  )
  process.exit(1)
}

console.log(`Layering gate passed (${layerFiles(layerDir).length} files in lib/dopame/).`)