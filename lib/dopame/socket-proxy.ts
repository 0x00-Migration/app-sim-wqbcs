import { type NextRequest, NextResponse } from 'next/server'

/**
 * Shared implementation of the same-origin proxy to the bundled realtime
 * server (Socket.IO). The `/api/realtime/*` route handler calls it for every
 * transport request, because the Socket.IO client appends its own sub-paths.
 */
const CLIENT_PATH = '/api/realtime'
const UPSTREAM_PATH = '/socket.io'
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
])

/** The origin the app is served from, as the platform and `env.ts` define it. */
function canonicalOrigin(): string {
  const origin =
    process.env.ACDE_APP_ORIGIN || process.env.NEXT_PUBLIC_APP_URL || 'http://acde.local'
  return origin.replace(/\/$/, '')
}

export async function forwardSocketRequest(request: NextRequest): Promise<Response> {
  const base = process.env.SOCKET_SERVER_URL?.replace(/\/$/, '')
  if (!base) {
    return NextResponse.json(
      { error: 'realtime server is not configured (SOCKET_SERVER_URL is unset)' },
      { status: 503 }
    )
  }

  const incoming = new URL(request.url)
  /* `/api/realtime/?EIO=4...` and `/api/realtime/socket.io.js` are the
   * client's view; the relay only ever speaks `/socket.io/...`. Next normalises
   * the trailing slash of a page-like path away, so the bare handshake arrives
   * as `/api/realtime` and must be sent upstream *with* its slash: the engine
   * answers `/socket.io?EIO=4` with 404 and `/socket.io/?EIO=4` with the
   * handshake. */
  let upstreamPath = incoming.pathname.startsWith(CLIENT_PATH)
    ? `${UPSTREAM_PATH}${incoming.pathname.slice(CLIENT_PATH.length)}`
    : incoming.pathname
  if (upstreamPath === UPSTREAM_PATH) upstreamPath = `${UPSTREAM_PATH}/`
  const upstream = `${base}${upstreamPath}${incoming.search}`

  const headers = new Headers()
  for (const [key, value] of request.headers.entries()) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) headers.set(key, value)
  }

  // The platform's host presents requests to the backend with a `localhost`
  // origin even though the page is served from the canonical one. The relay's
  // CORS list trusts only the canonical origin, so a forwarded handshake would
  // be answered with an empty 403 and the client would retry forever. Rewriting
  // here keeps the relay's policy intact: this process is the trust boundary,
  // and the only requests it forwards are its own page's.
  if (headers.has('origin')) {
    headers.set('origin', canonicalOrigin())
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  const response = await fetch(upstream, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : undefined,
    redirect: 'manual',
  })

  const out = new Headers()
  for (const [key, value] of response.headers.entries()) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) out.set(key, value)
  }

  return new Response(response.body, { status: response.status, headers: out })
}