import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, findUpwards } from './paths'

/**
 * Make the isolated-VM worker reachable from the backend's working directory.
 *
 * Sim executes user code in a separate `node` process (`isolated-vm-worker.cjs`)
 * because `isolated-vm` is a V8-API addon: the Next backend may run on Bun, which
 * cannot load it, so the addon only ever loads inside the shipped Node.js. That
 * worker file is copied into the package by `backend.files`.
 *
 * The executor looks for it in four places, two of which are relative to the
 * process working directory — and on Dopame the working directory is the app's
 * data directory, not the backend's install directory. Rather than patch upstream
 * path logic, the file is placed where the executor already looks:
 * `<cwd>/lib/execution/isolated-vm-worker.cjs`.
 *
 * The copy is skipped when the content is already identical, so a second boot
 * does not touch the disk.
 */
export function ensureExecutionWorker(moduleDir: string): string | null {
  const source = findUpwards(moduleDir, 'lib', 'execution', 'isolated-vm-worker.cjs')
  if (!source) return null

  const targetDir = join(dataDir(), 'lib', 'execution')
  const target = join(targetDir, 'isolated-vm-worker.cjs')

  if (existsSync(target) && isSameContent(source, target)) return target

  mkdirSync(targetDir, { recursive: true })
  copyFileSync(source, target)
  return target
}

function isSameContent(left: string, right: string): boolean {
  try {
    if (statSync(left).size !== statSync(right).size) return false
    return readFileSync(left).equals(readFileSync(right))
  } catch {
    return false
  }
}