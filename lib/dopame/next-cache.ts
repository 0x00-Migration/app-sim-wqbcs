import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, findUpwards } from './paths'

/**
 * Keep Next's runtime cache out of the installed package.
 *
 * `next start` (and the standalone server) writes the data cache — fetch cache
 * entries, ISR payloads — under `<backend>/.next/cache` while it serves. That
 * directory lives in the program files, which Dopame treats as read-only input
 * and, in `acdev dev`, watches for rebuilds: every cache write looked like a
 * source change, so the backend was restarted roughly every 90 seconds and the
 * page reloaded under the user (state restored, unsaved canvas work lost).
 *
 * The runtime already has a writable home for exactly this kind of state, the
 * app's data directory, so `.next/cache` becomes a symlink to
 * `<dataDir>/next-cache`. Writes then land in the data directory, the package
 * stays untouched, and the cache survives a reinstall — closer to what Next
 * expects than dropping the cache on every boot.
 *
 * The swap is idempotent: a second boot on an already-linked install does no
 * work, and a pre-fix install (a real directory) has its entries moved over
 * once. Anything unexpected — a read-only package, a `.next/cache` that is a
 * symlink to somewhere else — leaves the cache as it was and returns `null`;
 * this is an optimisation, not a requirement, so it must not fail the boot.
 */
let resolved: string | null | undefined

/**
 * Make `<backend>/.next/cache` point at the data directory, and return the
 * directory it now lives in. `null` when the swap was not possible or not
 * needed (a plain `next dev` checkout, where the developer owns `.next`).
 *
 * `backendDir` is only for tests: a running server has no reason to pass it, and
 * the module memoises the first answer, so call it without it in production.
 */
export function relocateNextCache(backendDir?: string): string | null {
  if (resolved !== undefined) return resolved
  resolved = relocate(backendDir)
  return resolved
}

function relocate(backendDir?: string): string | null {
  const cacheDir = nextCacheDir(backendDir)
  if (!cacheDir) return null

  const target = join(dataDir(), 'next-cache')
  try {
    mkdirSync(target, { recursive: true })

    if (isSymlinkTo(cacheDir, target)) return target

    if (isSymlink(cacheDir)) {
      // Linked somewhere else by a previous layout: take it over.
      rmSync(cacheDir, { force: true })
    } else if (existsSync(cacheDir)) {
      moveEntries(cacheDir, target)
      rmSync(cacheDir, { recursive: true, force: true })
    }

    symlinkSync(target, cacheDir, 'dir')
    return target
  } catch {
    // Read-only package, or another process already replaced it. Serving still
    // works; the only cost is the cache staying next to the program files.
    return null
  }
}

/**
 * The `<backend>/.next/cache` Next will write to.
 *
 * The standalone server chdirs into its own directory before serving, so
 * `process.cwd()` is the backend root; the walk upwards covers a layout where
 * that is not true (tests, an unusual launcher).
 */
function nextCacheDir(backendDir?: string): string | null {
  if (backendDir) return join(backendDir, '.next', 'cache')

  const fromCwd = join(process.cwd(), '.next')
  if (existsSync(fromCwd)) return join(fromCwd, 'cache')

  const found = findUpwards(dirname(fileURLToPath(import.meta.url)), '.next')
  return found ? join(found, 'cache') : null
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function isSymlinkTo(path: string, target: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && readlinkSync(path) === target
  } catch {
    return false
  }
}

/**
 * Move the entries of `from` into `to` without overwriting what is already
 * there: a restart after the fix must not lose cache entries written since.
 */
function moveEntries(from: string, to: string): void {
  for (const entry of readdirSync(from)) {
    const source = join(from, entry)
    const destination = join(to, entry)
    if (existsSync(destination)) continue
    renameSync(source, destination)
  }
}