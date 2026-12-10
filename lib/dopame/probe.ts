import { spawnSync } from 'node:child_process'

/**
 * Readiness probes for the services the bootstrap starts.
 *
 * Why they run in a child process: on Dopame the backend does not own an
 * ordinary TCP socket. The runtime serves the app's port itself, and a
 * connection opened by this process — even to `127.0.0.1` — is not the path the
 * app uses to reach a database. Probing from a spawned process tests exactly
 * the path that `createdb`, the migration runner and the relay's own clients
 * take, and it behaves the same in `acdev dev`, on a desktop, and under
 * `systemd-run`.
 *
 * The cost is one short-lived process per probe. Probes run every 200 ms only
 * while a service is starting, which is a few dozen spawns at worst.
 */

const PROBE_TIMEOUT_MS = 2500

function run(code: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): boolean {
  const result = spawnSync(process.execPath, ['-e', code], {
    env: { ...process.env, ACDE_PROBE_PORT: String(port) },
    timeout: timeoutMs,
    stdio: 'ignore',
  })
  return result.status === 0
}

/**
 * Postal protocol check: send a protocol-3.0 StartupMessage and require an `R`
 * (authentication) reply.
 *
 * A bare TCP connect succeeds as soon as the socket is bound, which happens
 * before crash recovery finished; during recovery PostgreSQL answers `E`
 * ("the database system is starting up"), so accepting any reply would let
 * `createdb` run too early. The cluster is created with `-A trust`, so `R` is
 * followed by no password exchange.
 */
const POSTGRES_PROBE = `
const net = require('node:net')
const port = Number(process.env.ACDE_PROBE_PORT)
const socket = net.connect(port, '127.0.0.1')
socket.on('connect', () => {
  const params = Buffer.from('user\\0postgres\\0database\\0postgres\\0\\0', 'utf8')
  const head = Buffer.alloc(8)
  head.writeInt32BE(8 + params.length, 0)
  head.writeInt32BE(196608, 4)
  socket.write(Buffer.concat([head, params]))
})
socket.on('data', (chunk) => process.exit(chunk[0] === 0x52 ? 0 : 1))
socket.on('error', () => process.exit(1))
setTimeout(() => process.exit(1), 1500)
`

/** Redis is up when it answers PING with the inline status reply `+PONG`. */
const REDIS_PROBE = `
const net = require('node:net')
const port = Number(process.env.ACDE_PROBE_PORT)
const socket = net.connect(port, '127.0.0.1')
socket.on('connect', () => socket.write('PING\\r\\n'))
socket.on('data', (chunk) => process.exit(String(chunk).includes('+PONG') ? 0 : 1))
socket.on('error', () => process.exit(1))
setTimeout(() => process.exit(1), 1500)
`

/** The collaboration relay is up when its own `/health` answers 2xx. */
const RELAY_PROBE = `
const http = require('node:http')
const port = Number(process.env.ACDE_PROBE_PORT)
const request = http.get({ host: '127.0.0.1', port, path: '/health' }, (response) => {
  process.exit(response.statusCode >= 200 && response.statusCode < 300 ? 0 : 1)
})
request.on('error', () => process.exit(1))
setTimeout(() => process.exit(1), 1500)
`

export function postgresIsReady(port: number): boolean {
  return run(POSTGRES_PROBE, port)
}

export function redisIsReady(port: number): boolean {
  return run(REDIS_PROBE, port)
}

export function relayIsReady(port: number): boolean {
  return run(RELAY_PROBE, port)
}

/**
 * Plain "is anything listening here" check.
 *
 * Used to tell a live service from a stale record left by a crashed backend;
 * it says nothing about whether the service is ready to serve, so it is only a
 * first filter before the protocol probes above.
 */
const TCP_PROBE = `
const net = require('node:net')
const socket = net.connect(Number(process.env.ACDE_PROBE_PORT), '127.0.0.1')
socket.on('connect', () => process.exit(0))
socket.on('error', () => process.exit(1))
setTimeout(() => process.exit(1), 800)
`

export function portIsOpen(port: number): boolean {
  return run(TCP_PROBE, port, 1200)
}