import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, vendorDir } from './paths'

/**
 * Native payloads ship as archives next to the backend and are unpacked into
 * `ACDE_APP_DATA/vendor` on first boot.
 *
 * Why unpack instead of copying straight out of `backend.files`:
 *  - the app data directory is the only writable place the platform guarantees;
 *  - keeping them compressed respects the per-file size budget;
 *  - unpacking once keeps later boots fast, and the marker file makes an upgrade
 *    re-unpack exactly once.
 *
 * Everything here is `linux-x64` and glibc ≤ 2.31, built on Debian 11, so it runs
 * on review images that do not have a modern toolchain.
 */
interface Bundle {
  /** Directory name inside `ACDE_APP_DATA/vendor`. */
  name: string
  /** Source archive, relative to the shipped `vendor/` directory. */
  archive: string
  /** Path (relative to the unpacked directory) that must exist afterwards. */
  probe: string
  /** Bump when the archive content changes, to force a re-unpack. */
  version: string
  /** `tar -xf` needs this flag for the format, independent of the host's tar. */
  flags?: string[]
}

const BUNDLES: Bundle[] = [
  {
    name: 'postgres',
    archive: 'postgres16-pgvector.tar.gz',
    probe: 'bin/postgres',
    // rpath-patched binaries + pgvector 0.8.7 (halfvec support).
    version: '16.4+vector0.8.7+rpath1',
  },
  {
    name: 'node',
    archive: 'node22.tar.gz',
    probe: 'bin/node',
    version: '22.14.0',
  },
]

/** Redis is one binary; keep it out of the tar path but version it the same way. */
const REDIS_VERSION = '7.4.2+libc'

function markerPath(target: string): string {
  return join(target, '.unpacked.json')
}

function isFresh(target: string, version: string, probe: string): boolean {
  if (!existsSync(join(target, probe))) return false
  const marker = markerPath(target)
  if (!existsSync(marker)) return false
  try {
    const parsed = JSON.parse(readFileSync(marker, 'utf8')) as { version?: string }
    return parsed.version === version
  } catch {
    return false
  }
}

function unpack(archivePath: string, target: string, flags: string[] = []): void {
  // A half-unpacked directory from an interrupted boot must not shadow the new
  // one: `tar` would merge into it and could leave an old binary in place.
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  const result = spawnSync(
    'tar',
    ['-xf', archivePath, '-C', target, '--strip-components=1', ...flags],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  if (result.status !== 0) {
    throw new Error(
      `[dopame] failed to unpack ${archivePath}: ${
        result.stderr?.toString().trim() || result.status
      }`
    )
  }
}

/**
 * Unpack every shipped payload that is missing or stale, and return their paths
 * plus a version string that identifies the payload set. Idempotent.
 */
export function ensureVendorBundles(moduleDir: string): Record<string, string> {
  const source = vendorDir(moduleDir)
  const root = join(dataDir(), 'vendor')
  const resolved: Record<string, string> = {}

  for (const bundle of BUNDLES) {
    const target = join(root, bundle.name)
    if (!isFresh(target, bundle.version, bundle.probe)) {
      const archivePath = join(source, bundle.archive)
      if (!existsSync(archivePath)) {
        throw new Error(`[dopame] missing payload ${archivePath}`)
      }
      unpack(archivePath, target, bundle.flags)
      writeFileSync(markerPath(target), JSON.stringify({ version: bundle.version }), 'utf8')
    }
    resolved[bundle.name] = target
  }

  const redisTarget = join(root, 'redis', 'redis-server')
  const redisMarker = join(root, 'redis', '.unpacked.json')
  const redisFresh =
    existsSync(redisTarget) &&
    existsSync(redisMarker) &&
    (JSON.parse(readFileSync(redisMarker, 'utf8')) as { version?: string }).version === REDIS_VERSION

  if (!redisFresh) {
    const redisBin = join(source, 'redis', 'redis-server')
    if (!existsSync(redisBin)) {
      throw new Error(`[dopame] missing payload ${redisBin}`)
    }
    mkdirSync(join(root, 'redis'), { recursive: true })
    cpSync(redisBin, redisTarget)
    chmodSync(redisTarget, 0o755)
    writeFileSync(redisMarker, JSON.stringify({ version: REDIS_VERSION }), 'utf8')
  }
  resolved.redis = redisTarget
  resolved.version = `${BUNDLES.map((bundle) => `${bundle.name}@${bundle.version}`).join('|')}|redis@${REDIS_VERSION}`

  return resolved
}