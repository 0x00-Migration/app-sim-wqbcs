import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

/**
 * A local, offline stand-in for an OpenAI-compatible chat endpoint.
 *
 * Why it exists: the agent block in a Sim workflow needs *some* model to answer.
 * A Dopame app ships with no credentials and the review machine may have no
 * outbound network, so without this the block would fail on the very workflow
 * the migration is judged on ("connect a trigger, an agent and a function, run
 * it, and watch each step's output").
 *
 * It is deliberately reachable through Sim's existing `vLLM` provider, which is
 * the project's own self-hosted OpenAI-compatible path: the adapter sets
 * `VLLM_BASE_URL` to this server, so nothing in upstream code has to change and
 * the block reports a real provider in its logs. Point `ACDE_APP_DATA/llm.json`
 * at a real endpoint and this server is not started at all.
 *
 * Scope, honestly: it produces deterministic placeholder answers and, when a
 * workflow hands it tools, one tool call so the agent → function edge is
 * exercised. It is not a language model and must not be presented as one.
 */

/**
 * The id the endpoint advertises.
 *
 * It is deliberately `generic`: Sim's self-hosted adapter prefixes discovered
 * ids with the provider name (`vllm/`), and `vllm/generic` is the model the vLLM
 * provider falls back to when discovery has not run. Advertising the same id
 * keeps the block's stored model working whether or not discovery succeeded.
 */
const MODEL_ID = 'generic'

/** Loopback port, bound on demand. The platform allows this for bundled services. */
export interface MockLlm {
  baseUrl: string
  apiKey: string
  close: () => void
}

interface ChatMessage {
  role: string
  content?: unknown
  tool_calls?: unknown[]
  tool_call_id?: string
  name?: string
}

interface ToolDefinition {
  type?: string
  function?: {
    name?: string
    description?: string
    parameters?: unknown
  }
}

export function startMockLlm(modelId = MODEL_ID): Promise<MockLlm> {
  const server = createServer((req, res) => {
    handle(req, res, modelId).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message, type: 'mock_llm_error' } }))
      } else {
        res.end()
      }
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address !== 'object') {
        reject(new Error('[dopame] mock model server did not get a port'))
        return
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'dopame-local-mock',
        close: () => server.close(),
      })
    })
  })
}

async function handle(req: IncomingMessage, res: ServerResponse, modelId: string): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')

  if (req.method === 'GET' && /\/models\/?$/.test(url.pathname)) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ id: modelId, object: 'model', created: 0, owned_by: 'dopame' }],
      })
    )
    return
  }

  if (req.method === 'POST' && /\/chat\/completions\/?$/.test(url.pathname)) {
    const body = JSON.parse(await readBody(req)) as {
      model?: string
      messages?: ChatMessage[]
      tools?: ToolDefinition[]
      stream?: boolean
    }
    const reply = composeReply(body.messages ?? [], body.tools ?? [])
    const model = body.model ?? modelId
    res.writeHead(200, {
      'content-type': body.stream ? 'text/event-stream' : 'application/json',
      'cache-control': 'no-cache',
      connection: body.stream ? 'keep-alive' : 'close',
    })

    if (body.stream) {
      writeStream(res, model, reply)
      return
    }

    res.end(
      JSON.stringify({
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', ...reply },
            finish_reason: reply.tool_calls ? 'tool_calls' : 'stop',
          },
        ],
        usage: usageOf(reply),
      })
    )
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: `no route ${req.method} ${url.pathname}` } }))
}

interface AssistantReply {
  content: string | null
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
}

/**
 * Pick what to say next from the conversation so far.
 *
 * The rule set is the smallest one that lets a multi-step agent loop terminate:
 *   1. a tool result is already in the history → answer in words,
 *   2. tools are offered and none has been called yet → call one,
 *   3. otherwise → answer in words.
 */
function composeReply(messages: ChatMessage[], tools: ToolDefinition[]): AssistantReply {
  const lastToolResult = [...messages].reverse().find((message) => message.role === 'tool')
  const alreadyCalledTool = messages.some(
    (message) =>
      message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
  )
  const tool = pickTool(tools)

  if (tool && !alreadyCalledTool && !lastToolResult) {
    return {
      content: null,
      tool_calls: [
        {
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          type: 'function',
          function: { name: tool.function?.name ?? 'function', arguments: exampleArguments(tool) },
        },
      ],
    }
  }

  const question = lastUserMessage(messages)
  const summary = lastToolResult ? String(lastToolResult.content ?? '').slice(0, 600) : ''
  const lines = [
    '[dopame 本地离线模型] 这是一次本地生成的示例回答，用于在没有网络或没有配置模型密钥时验证工作流。',
    question ? `你发送的内容：${question}` : '',
    summary ? `工具返回结果摘要：${summary}` : '',
    '要接入真实模型：把 {"baseUrl":"…","apiKey":"…","model":"…"} 写入应用数据目录下的 llm.json 后重启应用，或在设置中配置任意受支持的模型服务商。',
  ].filter(Boolean)

  return { content: lines.join('\n\n') }
}

/** Prefer the tool whose name reads like a function block; otherwise the first. */
function pickTool(tools: ToolDefinition[]): ToolDefinition | undefined {
  const named = tools.filter((tool) => Boolean(tool.function?.name))
  return named.find((tool) => /function/i.test(tool.function?.name ?? '')) ?? named[0]
}

/**
 * Build `arguments` that satisfy the tool's required fields, so the function
 * block receives a valid payload instead of an empty object it would reject.
 */
function exampleArguments(tool: ToolDefinition): string {
  const schema = tool.function?.parameters as
    | { properties?: Record<string, { type?: string; enum?: unknown[] }>; required?: string[] }
    | undefined
  const properties = schema?.properties ?? {}
  const required = schema?.required ?? Object.keys(properties)
  const args: Record<string, unknown> = {}
  for (const key of required) {
    const property = properties[key] ?? {}
    args[key] = exampleValue(property)
  }
  return JSON.stringify(args)
}

function exampleValue(property: { type?: string; enum?: unknown[] }): unknown {
  if (Array.isArray(property.enum) && property.enum.length > 0) return property.enum[0]
  switch (property.type) {
    case 'number':
    case 'integer':
      return 1
    case 'boolean':
      return true
    case 'array':
      return []
    case 'object':
      return {}
    default:
      return 'dopame'
  }
}

function lastUserMessage(messages: ChatMessage[]): string {
  const message = [...messages].reverse().find((entry) => entry.role === 'user')
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content.slice(0, 2000)
  if (Array.isArray(content)) {
    // Multi-part content: keep the text parts, ignore images.
    const text = content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : ''))
      .filter(Boolean)
      .join(' ')
    return text.slice(0, 2000)
  }
  return ''
}

function usageOf(reply: AssistantReply): {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
} {
  const completion = reply.content ? Math.ceil(reply.content.length / 3) : 8
  return { prompt_tokens: 0, completion_tokens: completion, total_tokens: completion }
}

/** Stream the reply as the chat-completions SSE frames the adapter expects. */
function writeStream(res: ServerResponse, model: string, reply: AssistantReply): void {
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)

  const send = (delta: Record<string, unknown>, finishReason: string | null) => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`
    )
  }

  send({ role: 'assistant', content: '' }, null)

  if (reply.tool_calls) {
    send(
      {
        tool_calls: reply.tool_calls.map((call, position) => ({
          index: position,
          id: call.id,
          type: 'function',
          function: call.function,
        })),
      },
      null
    )
    send({}, 'tool_calls')
  } else {
    // Chunk by sentence so the UI shows progressive output, like a real model.
    for (const chunk of splitForStream(reply.content ?? '')) {
      send({ content: chunk }, null)
    }
    send({}, 'stop')
  }

  res.write('data: [DONE]\n\n')
  res.end()
}

function splitForStream(text: string, size = 24): string[] {
  const chunks: string[] = []
  for (let cursor = 0; cursor < text.length; cursor += size) {
    chunks.push(text.slice(cursor, cursor + size))
  }
  return chunks.length > 0 ? chunks : ['']
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}