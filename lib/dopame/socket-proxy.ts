import { type NextRequest, NextResponse } from 'next/server'

/**
 * Shared implementation of the same-origin proxy to the bundled realtime
 * server (Socket.IO). Both `/socket.io` and `/socket.io/*` route handlers call
 * it, because the Socket.IO client appends its own sub-paths.
 */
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

export async function forwardSocketRequest(request: NextRequest): Promise<Response> {
  const base = process.env.SOCKET_SERVER_URL?.replace(/\/$/, '')
  if (!base) {
    return NextResponse.json(
      { error: 'realtime server is not configured (SOCKET_SERVER_URL is unset)' },
      { status: 503 }
    )
  }

  const incoming = new URL(request.url)
  const upstream = `${base}${incoming.pathname}${incoming.search}`

  const headers = new Headers()
  for (const [key, value] of request.headers.entries()) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) headers.set(key, value)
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