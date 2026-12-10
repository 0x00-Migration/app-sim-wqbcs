import type { NextRequest } from 'next/server'
import { forwardSocketRequest } from '@/lib/dopame/socket-proxy'

/**
 * Socket.IO sub-paths (`/socket.io/socket.io.js`, long-polling POSTs with a
 * session id, ...). Same proxy as the parent route.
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