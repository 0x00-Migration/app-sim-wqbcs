import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  lstatSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `relocateNextCache()` links `<backend>/.next/cache` to the data directory so a
 * serving Next stops writing into the installed package (which `acdev dev`
 * watches, so every cache write restarted the backend mid-session).
 *
 * The module memoises its answer, so each case re-imports it; the backend root is
 * passed in rather than taken from `process.cwd()` because Vitest runs tests in
 * worker threads, where `process.chdir()` is not allowed.
 */
const ORIGINAL_DATA = process.env.ACDE_APP_DATA

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sim-next-cache-'))
  vi.resetModules()
})

afterEach(() => {
  if (ORIGINAL_DATA === undefined) delete process.env.ACDE_APP_DATA
  else process.env.ACDE_APP_DATA = ORIGINAL_DATA
  rmSync(root, { recursive: true, force: true })
})

/** A backend directory with a populated (real) `.next/cache`, and a data dir. */
function arrange(): { backend: string; data: string; cache: string } {
  const backend = join(root, 'backend')
  const cache = join(backend, '.next', 'cache')
  const data = join(root, 'data')
  mkdirSync(join(cache, 'fetch-cache'), { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(join(cache, 'fetch-cache', 'entry-a'), 'kept')
  process.env.ACDE_APP_DATA = data
  return { backend, data, cache }
}

describe('relocateNextCache', () => {
  it('moves an existing cache into the data directory and links it back', async () => {
    const { backend, data, cache } = arrange()
    const { relocateNextCache } = await import('./next-cache')

    const target = relocateNextCache(backend)

    expect(target).toBe(join(data, 'next-cache'))
    expect(lstatSync(cache).isSymbolicLink()).toBe(true)
    // Existing entries are moved, not dropped: the cache is worth keeping.
    expect(readFileSync(join(target as string, 'fetch-cache', 'entry-a'), 'utf8')).toBe('kept')
  })

  it('is idempotent across a second boot', async () => {
    const { backend, data, cache } = arrange()
    const first = (await import('./next-cache')).relocateNextCache(backend)

    vi.resetModules()
    const second = (await import('./next-cache')).relocateNextCache(backend)

    expect(second).toBe(first)
    expect(lstatSync(cache).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(data, 'next-cache', 'fetch-cache', 'entry-a'), 'utf8')).toBe('kept')
  })

  it('takes over a link that points somewhere else', async () => {
    const { backend, data, cache } = arrange()
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere, { recursive: true })
    rmSync(cache, { recursive: true, force: true })
    symlinkSync(elsewhere, cache, 'dir')

    const target = (await import('./next-cache')).relocateNextCache(backend)

    expect(target).toBe(join(data, 'next-cache'))
    expect(lstatSync(cache).isSymbolicLink()).toBe(true)
  })

  it('creates the link when the cache directory does not exist yet', async () => {
    const backend = join(root, 'fresh')
    const data = join(root, 'data')
    mkdirSync(join(backend, '.next'), { recursive: true })
    mkdirSync(data, { recursive: true })
    process.env.ACDE_APP_DATA = data

    const target = (await import('./next-cache')).relocateNextCache(backend)

    expect(target).toBe(join(data, 'next-cache'))
    expect(lstatSync(join(backend, '.next', 'cache')).isSymbolicLink()).toBe(true)
  })
})
