/**
 * Removes the blocks left behind by `peer-client.js` (ids prefixed `peer-block-`).
 *
 * Runs in the app's page like the peer script; safe to run repeatedly.
 *
 *   acdev eval sim - --session <pid> < scripts/verification/cleanup-peer-blocks.js
 */
(async () => {
  const match = location.pathname.match(/\/w\/([0-9a-f-]{8,})/i)
  const WF = match?.[1]
  const out = { workflowId: WF, removed: [], error: null }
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

  try {
    await loadIo()
    const { token } = await (
      await fetch('/api/auth/socket-token', { method: 'POST', credentials: 'include' })
    ).json()
    const sock = window.io({
      path: '/api/realtime',
      transports: ['polling'],
      withCredentials: true,
      auth: { token },
      reconnection: false,
    })
    await new Promise((r) => sock.on('connect', r))
    sock.emit('join-workflow', { workflowId: WF, tabSessionId: 'cleanup' })
    await new Promise((r) => sock.once('join-workflow-success', r))

    const wf = await (await fetch(`/api/workflows/${WF}`, { credentials: 'include' })).json()
    const blocks = (wf?.state || wf?.data?.state || {}).blocks || {}
    const ids = Object.keys(blocks).filter((id) => id.startsWith('peer-block-'))
    out.removed = ids
    if (ids.length) {
      sock.emit('workflow-operation', {
        workflowId: WF,
        operation: 'batch-remove-blocks',
        target: 'blocks',
        payload: { ids },
        timestamp: Date.now(),
        operationId: `cleanup-${Date.now()}`,
      })
      await new Promise((r) => setTimeout(r, 3000))
    }
    sock.close()
    return out
  } catch (err) {
    out.error = String(err)
    return out
  }
})()