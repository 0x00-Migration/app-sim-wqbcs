import type { NextRequest } from 'next/server'
import { forwardSocketRequest } from '@/lib/dopame/socket-proxy'

/**
 * Socket.IO transport endpoint for Dopame.
 *
 * The platform host only forwards `/api/*` and the app's known page routes to
 * the backend; a bare `/socket.io` prefix is answered by the host itself with
 * an empty 403 before the request ever reaches Next. The Socket.IO client is
 * therefore configured with `path: '/api/realtime'` (see
 * `NEXT_PUBLIC_REALTIME_PATH`) and `forwardSocketRequest` rewrites that prefix
 * back to `/socket.io` when it talks to the realtime child process.
 */
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const revalidate = 0

export async function GET(request: NextRequest) {
  return forwardSocketRequest(request)
}

export async function POST(request: NextRequest) {
  return forwardSocketRequest(request)
}

export async function OPTIONS(request: NextRequest) {
  return forwardSocketRequest(request)
}