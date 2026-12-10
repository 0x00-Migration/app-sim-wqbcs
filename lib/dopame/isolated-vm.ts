import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, findUpwards } from './paths'

/**
 * Unpack the vendored `isolated-vm` addon so the sandbox worker can `require` it.
 *
 * The worker is a plain `node` child process, so its module resolution starts at
 * the worker file and walks up through `node_modules` — it never sees the
 * Next bundle's module graph. `scripts/vendor-isolated-vm.mjs` copies the addon
 * and its `node-gyp-build` loader into `vendor/isolated-vm/node_modules`, which
 * `next.config.ts` already ships through the `./vendor/**` trace include, and
 * this module unpacks that copy into the app's data directory on boot.
 *
 * The unpacked directory is handed to the worker as `NODE_PATH`
 * (`buildWorkerEnv()` in `lib/execution/isolated-vm.ts` forwards it), which keeps
 * the change out of the upstream executor's path-resolution logic entirely.
 *
 * Unpacking is skipped when the stamp file matches, so a restart touches no disk.
 * The stamp is the vendored `RUNTIME.json` verbatim: it names the addon and
 * loader versions plus every prebuilt platform, so bumping either one
 * invalidates the copy.
 */
const STAMP_FILE = 'RUNTIME.json'

const moduleDir = dirname(fileURLToPath(import.meta.url))

let resolved: string | null | undefined

/**
 * Path to the unpacked `node_modules` holding `isolated-vm`, or `null` when this
 * build has no vendored copy (a plain `next dev` checkout resolves the addon
 * from its own `node_modules` and needs none of this).
 *
 * Memoised: the answer cannot change while the process lives.
 */
export function isolatedVmNodePath(): string | null {
  if (resolved !== undefined) return resolved
  resolved = unpack()
  return resolved
}

function unpack(): string | null {
  const source = findUpwards(moduleDir, 'vendor', 'isolated-vm')
  if (!source || !existsSync(join(source, 'node_modules', 'isolated-vm'))) return null

  const stamp = readStamp(source)
  const target = join(dataDir(), 'vendor', 'isolated-vm')
  const modules = join(target, 'node_modules')

  if (stamp !== null && readStamp(target) === stamp) return modules

  // Remove only the two directories this function owns; the data directory holds
  // Postgres, Redis and uploads that must survive a re-unpack.
  rmSync(join(modules, 'isolated-vm'), { recursive: true, force: true })
  rmSync(join(modules, 'node-gyp-build'), { recursive: true, force: true })
  mkdirSync(modules, { recursive: true })
  cpSync(join(source, 'node_modules'), modules, { recursive: true, dereference: true })
  if (stamp !== null) writeFileSync(join(target, STAMP_FILE), stamp)

  return modules
}

function readStamp(dir: string): string | null {
  const file = join(dir, STAMP_FILE)
  if (!existsSync(file)) return null
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}