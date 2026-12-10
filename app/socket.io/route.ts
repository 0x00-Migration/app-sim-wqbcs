import type { NextRequest } from 'next/server'
import { forwardSocketRequest } from '@/lib/dopame/socket-proxy'

/**
 * Socket.IO entry point (`/socket.io?EIO=4&transport=polling`). The realtime
 * server runs as a child process; see `lib/dopame/socket-proxy.ts`.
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