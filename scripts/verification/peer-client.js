/**
 * Second client for the "two windows edit the same canvas" check.
 *
 * Runs *inside the app's own page* (so cookies and origin are already right) and
 * acts as an independent Socket.IO client: it mints its own socket token, joins
 * the workflow room as a second tab, adds one block through the same
 * `batch-add-blocks` operation the editor sends, and reports what came back.
 * The first client (the visible window) should show the new block immediately,
 * without a reload.
 *
 * Usage, with a workflow open in the acdev window:
 *
 *   acdev eval sim - --session <pid> < scripts/verification/peer-client.js
 *
 * Remove the block it created with `cleanup-peer-blocks.js`.
 */
(async () => {
  // Take the workflow id from the URL rather than hard-coding one.
  const match = location.pathname.match(/\/w\/([0-9a-f-]{8,})/i)
  const WF = match?.[1]
  const out = { workflowId: WF, steps: [], received: [], error: null }
  if (!WF) {
    out.error = 'open a workflow (/workspace/<id>/w/<workflowId>) before running this script'
    return out
  }

  const loadIo = () =>
    new Promise((resolve, reject) => {
      if (window.io) return resolve()
      const script = document.createElement('script')
      script.src = '/api/realtime/socket.io.js'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('socket.io client failed to load'))
      document.head.appendChild(script)
    })

  const waitFor = (sock, event, ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms)
      sock.once(event, (payload) => {
        clearTimeout(timer)
        resolve(payload)
      })
    })

  try {
    await loadIo()
    out.steps.push(`io-runtime:${typeof window.io}`)

    const tokenRes = await fetch('/api/auth/socket-token', {
      method: 'POST',
      credentials: 'include',
      headers: { 'cache-control': 'no-store' },
    })
    out.steps.push(`socket-token:${tokenRes.status}`)
    const { token } = await tokenRes.json()

    const sock = window.io({
      path: '/api/realtime',
      transports: ['polling'],
      withCredentials: true,
      auth: { token },
      reconnection: false,
    })

    const connected = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000)
      sock.on('connect', () => {
        clearTimeout(timer)
        resolve(true)
      })
      sock.on('connect_error', (err) => {
        out.error = `connect_error:${err && err.message}`
      })
    })
    out.steps.push(`peer-connected:${connected}:${sock.id || 'noid'}`)
    if (!connected) return out

    sock.on('workflow-operation', (data) =>
      out.received.push({ event: 'workflow-operation', operation: data.operation, senderId: data.senderId })
    )
    sock.on('cursor-update', (data) => out.received.push({ event: 'cursor-update', userName: data.userName }))
    sock.on('operation-forbidden', (data) => out.received.push({ event: 'operation-forbidden', ...data }))
    sock.on('operation-failed', (data) => out.received.push({ event: 'operation-failed', ...data }))

    sock.emit('join-workflow', { workflowId: WF, tabSessionId: 'peer-window-1' })
    const joinResult = await waitFor(sock, 'join-workflow-success', 8000)
    out.steps.push(`join-success:${Boolean(joinResult)}`)
    if (joinResult) out.presenceUsers = (joinResult.presenceUsers || []).length

    // Copy a real block from the workflow instead of hand-writing a shape the
    // canvas renderer might reject.
    const wfRes = await fetch(`/api/workflows/${WF}`, { credentials: 'include' })
    const wfJson = await wfRes.json()
    out.steps.push(`workflow-fetch:${wfRes.status}`)
    const state = wfJson?.state || wfJson?.data?.state || {}
    const blocks = state.blocks || {}
    const template =
      Object.values(blocks).find((b) => b && b.type === 'function') || Object.values(blocks)[0]
    if (!template) {
      out.error = 'workflow has no block to copy from'
      return out
    }

    const newId = `peer-block-${Math.random().toString(36).slice(2, 10)}`
    const peerBlock = JSON.parse(JSON.stringify(template))
    peerBlock.id = newId
    peerBlock.name = 'Peer Edit'
    peerBlock.position = { x: (template.position?.x || 0) + 40, y: (template.position?.y || 0) + 320 }
    if (peerBlock.data) peerBlock.data = { ...peerBlock.data, id: newId }

    const operationId = `peer-op-${Date.now()}`
    sock.emit('workflow-operation', {
      workflowId: WF,
      operation: 'batch-add-blocks',
      target: 'blocks',
      payload: { blocks: [peerBlock], edges: [] },
      timestamp: Date.now(),
      operationId,
    })
    out.steps.push(`operation-sent:${operationId}`)

    await new Promise((r) => setTimeout(r, 4000))
    out.blockId = newId
    out.peerSocketId = sock.id
    window.__peerSocket = sock
    return out
  } catch (err) {
    out.error = String(err && err.stack ? err.stack : err)
    return out
  }
})()