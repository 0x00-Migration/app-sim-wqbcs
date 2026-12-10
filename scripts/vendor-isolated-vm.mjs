#!/usr/bin/env node
/**
 * Copies the `isolated-vm` addon (and its `node-gyp-build` loader) from
 * `node_modules` into `vendor/isolated-vm/node_modules`, which is the only
 * directory the packaged backend is guaranteed to receive.
 *
 * Why this exists: the sandbox worker (`lib/execution/isolated-vm-worker.cjs`)
 * is spawned as a plain `node` child process and `require`s `isolated-vm` from
 * outside the Next module graph, so the standalone file tracer cannot see it.
 * `next.config.ts` externalises `isolated-vm` and ships `vendor/**`, but a
 * `node_modules` dependency that nothing imports never reaches
 * `.next/standalone/node_modules` — and on `acdev dev`/`acdev build` the backend
 * is served straight out of `.next/standalone`, so the worker died with
 * "Cannot find module 'isolated-vm'".
 *
 * The runtime then points the worker's `NODE_PATH` at the unpacked copy
 * (`lib/dopame/isolated-vm.ts`). Regenerate with `bun run vendor:isolated-vm`
 * after any change to the addon version; the output is committed so a reviewer
 * never needs a network round trip to build.
 *
 * Copies are dereferenced: bun installs into `node_modules/.bun/<pkg>/...` and
 * leaves a symlink behind at the top level, and a copied symlink would point at
 * a `.bun` path that does not exist inside the package.
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const nodeModules = join(root, 'node_modules')
const outRoot = join(root, 'vendor', 'isolated-vm')
const outModules = join(outRoot, 'node_modules')

/** Files of the addon package the runtime needs; sources and tarballs stay out. */
const ADDON_ENTRIES = ['package.json', 'isolated-vm.js', 'isolated-vm.d.ts', 'README.md', 'LICENSE', 'prebuilds']

async function resolvePackageDir(name) {
  const direct = join(nodeModules, name)
  if (existsSync(direct)) return direct

  // bun keeps the real package under node_modules/.bun/<name>@<version>/node_modules/<name>.
  const bunDir = join(nodeModules, '.bun')
  if (!existsSync(bunDir)) return null
  const match = (await readdir(bunDir)).find((entry) => entry === name || entry.startsWith(`${name}@`))
  if (!match) return null
  const nested = join(bunDir, match, 'node_modules', name)
  return existsSync(nested) ? nested : null
}

async function copyDir(source, target) {
  await rm(target, { recursive: true, force: true })
  await cp(source, target, { recursive: true, dereference: true })
}

async function main() {
  const addonDir = await resolvePackageDir('isolated-vm')
  if (!addonDir) {
    throw new Error('isolated-vm is not installed; run `bun install` first.')
  }
  const loaderDir = await resolvePackageDir('node-gyp-build')
  if (!loaderDir) {
    throw new Error('node-gyp-build is not installed; it loads isolated-vm’s prebuilt addon.')
  }

  const pkg = JSON.parse(await readFile(join(addonDir, 'package.json'), 'utf8'))

  await mkdir(outModules, { recursive: true })

  const addonTarget = join(outModules, 'isolated-vm')
  await rm(addonTarget, { recursive: true, force: true })
  await mkdir(addonTarget, { recursive: true })
  for (const entry of ADDON_ENTRIES) {
    const from = join(addonDir, entry)
    if (!existsSync(from)) continue
    await cp(from, join(addonTarget, entry), { recursive: true, dereference: true })
  }

  await copyDir(loaderDir, join(outModules, 'node-gyp-build'))

  const prebuilds = await listFiles(join(addonTarget, 'prebuilds'))
  const stamp = {
    package: pkg.name,
    version: pkg.version,
    engines: pkg.engines,
    loader: JSON.parse(await readFile(join(loaderDir, 'package.json'), 'utf8')).version,
    prebuilds: prebuilds.map((file) => relative(addonTarget, file)).sort(),
  }
  await writeFile(join(outRoot, 'RUNTIME.json'), `${JSON.stringify(stamp, null, 2)}\n`)

  console.log(
    `vendored ${stamp.package}@${stamp.version} + node-gyp-build@${stamp.loader} ` +
      `(${stamp.prebuilds.length} prebuilt addons) into ${relative(root, outModules)}`
  )
}

async function listFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else out.push(full)
    }
  }
  await walk(dir)
  return out
}

await main()