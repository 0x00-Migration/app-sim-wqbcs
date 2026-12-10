import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './paths'
import { portIsOpen, redisIsReady, relayIsReady } from './probe'

/**
 * A record of the services running for this app, shared by every backend
 * process.
 *
 * Why this exists: a Dopame app may open more than one window, and each window
 * gets its own backend process. If each one started its own PostgreSQL, the
 * second `postgres` would refuse the data directory the first one holds locked —
 * the app would fail to open a second window at all. So the first backend to
 * boot starts the services, writes this record, and every later backend attaches
 * to the same PostgreSQL, Redis and collaboration relay. That sharing is also
 * what makes two windows see the same canvas: they join the same relay rooms.
 *
 * The record is advisory, never authoritative: a stale file (from a crash) is
 * detected by probing the ports, and the next boot simply replaces it.
 */
export interface SharedRuntime {
  /** Vendored payload version, so an upgrade cannot reuse old port numbers. */
  payloadVersion: string
  postgresPort: number
  redisPort: number
  realtimePort: number | null
  /** Backend process that owns (and stops) the services. */
  ownerPid: number
  startedAt: string
}

interface LockOwner {
  pid: number
  at: string
}

const RUNTIME_FILE = 'runtime.json'
const LOCK_DIR = 'services.lock'
/**
 * A boot may legitimately take minutes: on a cold first run the owner runs
 * `initdb` and then 492 migrations before it can publish the record. While the
 * owner process is alive the lock is therefore honoured, and this age only
 * bounds how long a stuck-but-alive owner may block the next window.
 */
const LOCK_MAX_AGE_MS = 30 * 60_000

export function runtimeRecordPath(): string {
  return join(dataDir(), RUNTIME_FILE)
}

export function readRuntimeRecord(): SharedRuntime | null {
  const path = runtimeRecordPath()
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SharedRuntime>
    if (
      typeof parsed.postgresPort === 'number' &&
      typeof parsed.redisPort === 'number' &&
      typeof parsed.payloadVersion === 'string'
    ) {
      return {
        payloadVersion: parsed.payloadVersion,
        postgresPort: parsed.postgresPort,
        redisPort: parsed.redisPort,
        realtimePort: typeof parsed.realtimePort === 'number' ? parsed.realtimePort : null,
        ownerPid: typeof parsed.ownerPid === 'number' ? parsed.ownerPid : 0,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      }
    }
  } catch {
    // Corrupt record: treat as absent and let the next boot rewrite it.
  }
  return null
}

/** Write the record atomically so a reader never sees a half-written file. */
export function writeRuntimeRecord(record: SharedRuntime): void {
  const path = runtimeRecordPath()
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

export function clearRuntimeRecord(): void {
  try {
    rmSync(runtimeRecordPath(), { force: true })
  } catch {
    // best effort
  }
}

/**
 * Take the boot lock so only one backend starts the services.
 *
 * `mkdir` is the atomic primitive available everywhere: two processes racing for
 * the same directory, exactly one wins. The loser waits for the winner's record
 * instead of starting a second set of services.
 */
export function acquireBootLock(timeoutMs = 120_000): boolean {
  const lock = join(dataDir(), LOCK_DIR)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      mkdirSync(lock)
      writeFileSync(join(lock, 'owner.json'), JSON.stringify(lockOwner()), { mode: 0o600 })
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      if (isLockStale(lock)) {
        try {
          rmSync(lock, { recursive: true, force: true })
        } catch {
          // another process cleaned it up first; retry the mkdir
        }
        continue
      }
      // Someone is booting right now: give them the time to finish.
      return false
    }
  }
  return false
}

export function releaseBootLock(): void {
  const lock = join(dataDir(), LOCK_DIR)
  const owner = readLockOwner(lock)
  if (owner && owner.pid !== process.pid) return
  try {
    rmSync(lock, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

function lockOwner(): LockOwner {
  return { pid: process.pid, at: new Date().toISOString() }
}

function readLockOwner(lock: string): LockOwner | null {
  try {
    return JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')) as LockOwner
  } catch {
    return null
  }
}

function isLockStale(lock: string): boolean {
  const owner = readLockOwner(lock)
  if (owner) {
    // A dead owner is the normal stale case (the backend was killed while
    // booting). A live one keeps the lock: it is very likely mid-migration.
    if (!isProcessAlive(owner.pid)) return true
    const age = Date.now() - Date.parse(owner.at)
    return Number.isFinite(age) && age > LOCK_MAX_AGE_MS
  }
  // No owner file yet: it either is being written this instant or the writer
  // died between mkdir and write. Only treat it as stale once it is old.
  try {
    return Date.now() - statSync(lock).mtimeMs > 10_000
  } catch {
    return false
  }
}

function isProcessAlive(pid: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Wait until a booting process publishes a usable record. */
export async function waitForRuntimeRecord(
  accept: (record: SharedRuntime) => Promise<boolean>,
  // Generous on purpose: the window that blocks here is the second one, waiting
  // for a first boot that includes `initdb` plus every migration.
  timeoutMs = 600_000
): Promise<SharedRuntime | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = readRuntimeRecord()
    if (record && (await accept(record))) return record
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return null
}

/**
 * Readiness probes, run in a child process. See `probe.ts` for why: on Dopame a
 * connection opened by the backend process itself is not how the app reaches a
 * database, so the probe has to take the same path the app does.
 */
export async function canConnect(port: number): Promise<boolean> {
  return portIsOpen(port)
}

/** Redis answers PING with `+PONG`; a TCP connect alone does not prove it is Redis. */
export async function canPingRedis(port: number): Promise<boolean> {
  return redisIsReady(port)
}

/** HTTP GET against the relay's health route, from a child process. */
export async function canReachHealth(port: number): Promise<boolean> {
  return relayIsReady(port)
}

/** Mark the record's services usable only when all three answer. */
export async function runtimeIsHealthy(record: SharedRuntime): Promise<boolean> {
  if (!(await canConnect(record.postgresPort))) return false
  if (!(await canPingRedis(record.redisPort))) return false
  if (record.realtimePort && !(await canReachHealth(record.realtimePort))) return false
  return true
}

/** Detect an owner that died without cleaning up. */
export function isOwnerAlive(record: SharedRuntime): boolean {
  return isProcessAlive(record.ownerPid)
}

/** Release the lock file at process exit; safe to call more than once. */
export function closeFdQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // ignore
  }
}

/** Used by the bootstrap to keep the journal file descriptor open. */
export function openAppendLog(path: string): number {
  return openSync(path, 'a')
}