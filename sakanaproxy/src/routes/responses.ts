/**
 * Minimal OpenAI Responses API adapter for Codex CLI (wire_api = "responses").
 *
 * Translates POST /v1/responses → existing Sakana chat pipeline, and maps the
 * NDJSON stream into Responses SSE events that Codex understands.
 *
 * Scope: text + function tools (enough for Codex agent loops). Not a full
 * parity implementation of the Responses API.
 */
import type { Context } from 'hono'
import { stream as honoStream } from 'hono/streaming'
import crypto from 'crypto'
import { logger } from '../core/logger.js'
import { metrics } from '../core/metrics.js'
import { removeStream } from '../core/stream-registry.js'
import { releaseAccountInUse } from '../core/account-manager.js'
import { SakanaStreamParser } from '../services/sakana-stream-parser.js'
import { StreamingToolParser } from '../tools/parser.js'
import { SakanaApiError } from '../services/sakana.js'
import { config } from '../core/config.js'
import type { Message, OpenAIRequest } from '../utils/types.js'
import { openSakanaChatSession, type SakanaChatSession } from './chat.js'

interface ResponsesRequest {
  model: string
  input?: any
  instructions?: string
  stream?: boolean
  tools?: any[]
  tool_choice?: any
  temperature?: number
  max_output_tokens?: number
  [key: string]: any
}

function extractText(content: any): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (!part || typeof part !== 'object') return ''
        if (typeof part.text === 'string') return part.text
        if (typeof part.input_text === 'string') return part.input_text
        if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
          return part.text || ''
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    return JSON.stringify(content)
  }
  return String(content)
}

/**
 * Convert Responses API request body into OpenAI chat/completions shape.
 */
export function responsesBodyToChatRequest(body: ResponsesRequest): OpenAIRequest {
  const messages: Message[] = []

  if (body.instructions && String(body.instructions).trim()) {
    messages.push({ role: 'system', content: String(body.instructions) })
  }

  const input = body.input
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
  } else if (Array.isArray(input)) {
    // Pending assistant tool_calls assembly (Responses stores function_call as items)
    let pendingAssistant: Message | null = null

    const flushAssistant = () => {
      if (pendingAssistant) {
        messages.push(pendingAssistant)
        pendingAssistant = null
      }
    }

    for (const item of input) {
      if (item == null) continue

      if (typeof item === 'string') {
        flushAssistant()
        messages.push({ role: 'user', content: item })
        continue
      }

      const type = item.type || (item.role ? 'message' : undefined)

      if (type === 'message' || item.role) {
        flushAssistant()
        const role = item.role || 'user'
        if (role === 'system' || role === 'developer') {
          messages.push({ role: 'system', content: extractText(item.content) })
        } else if (role === 'assistant') {
          messages.push({ role: 'assistant', content: extractText(item.content) })
        } else {
          messages.push({ role: 'user', content: extractText(item.content) })
        }
        continue
      }

      if (type === 'function_call') {
        const callId = item.call_id || item.id || `call_${crypto.randomUUID().slice(0, 8)}`
        const name = item.name || 'unknown'
        const args = typeof item.arguments === 'string'
          ? item.arguments
          : JSON.stringify(item.arguments ?? {})

        if (!pendingAssistant) {
          pendingAssistant = {
            role: 'assistant',
            content: null,
            tool_calls: [],
          }
        }
        pendingAssistant.tool_calls = pendingAssistant.tool_calls || []
        pendingAssistant.tool_calls.push({
          id: callId,
          type: 'function',
          function: { name, arguments: args },
        })
        continue
      }

      if (type === 'function_call_output' || type === 'tool_result') {
        flushAssistant()
        messages.push({
          role: 'tool',
          content: typeof item.output === 'string' ? item.output : extractText(item.output ?? item.content),
          tool_call_id: item.call_id || item.tool_call_id || item.id,
        })
        continue
      }

      // Fallback: treat unknown objects with content as user text
      flushAssistant()
      const text = extractText(item.content ?? item.text ?? item)
      if (text) messages.push({ role: 'user', content: text })
    }
    flushAssistant()
  }

  // Map Responses flat tools → chat tools
  let tools: any[] | undefined
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    tools = body.tools.map((t: any) => {
      if (t?.type === 'function' && t.function) return t
      if (t?.type === 'function' || t?.name) {
        return {
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: t.parameters || t.input_schema || { type: 'object', properties: {} },
          },
        }
      }
      return t
    })
  }

  if (messages.length === 0) {
    messages.push({ role: 'user', content: '' })
  }

  return {
    model: body.model || 'sakana/namazu-v6.3',
    messages,
    stream: body.stream !== false,
    tools,
    tool_choice: body.tool_choice,
  }
}

function writeSse(writer: any, event: string, data: any) {
  try {
    writer.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  } catch {
    // client disconnected
  }
}

/**
 * Stream Sakana output as OpenAI Responses SSE events.
 */
export function handleResponsesStreaming(c: Context, session: SakanaChatSession): any {
  c.header('Content-Type', 'text/event-stream')
  c.header('Cache-Control', 'no-cache, no-transform')
  c.header('Connection', 'keep-alive')
  c.header('X-Accel-Buffering', 'no')

  const responseId = 'resp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const messageItemId = 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const createdAt = Math.floor(Date.now() / 1000)

  return honoStream(c, async (writer: any) => {
    let heartbeatInterval: any
    let idleTimer: any
    let finished = false
    const parser = new SakanaStreamParser()
    const toolParser = new StreamingToolParser([])
    let lastIdleReset = Date.now()
    let completionTokens = 0
    const promptTokens = Math.ceil(session.finalPrompt.length / 3.5)
    let fullContent = ''
    let messageStarted = false
    let toolCallIndex = 0
    const emittedToolIds = new Set<string>()
    const completedToolCalls: Array<{ id: string; call_id: string; name: string; arguments: string }> = []

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      lastIdleReset = Date.now()
      idleTimer = setTimeout(() => {
        if (!finished) {
          logger.warn('Responses', `Idle timeout after ${Date.now() - lastIdleReset}ms`)
          finish('completed')
        }
      }, config.timeouts.streamIdle)
    }

    const ensureMessageStarted = () => {
      if (messageStarted) return
      messageStarted = true
      writeSse(writer, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          type: 'message',
          id: messageItemId,
          status: 'in_progress',
          role: 'assistant',
          content: [],
        },
      })
      writeSse(writer, 'response.content_part.added', {
        type: 'response.content_part.added',
        item_id: messageItemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
    }

    const emitTextDelta = (text: string) => {
      if (!text) return
      ensureMessageStarted()
      fullContent += text
      completionTokens += Math.ceil(text.length / 4)
      writeSse(writer, 'response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: messageItemId,
        output_index: 0,
        content_index: 0,
        delta: text,
      })
    }

    const emitToolCall = (tc: { id: string; name: string; arguments: Record<string, unknown> }) => {
      if (emittedToolIds.has(tc.id)) return
      emittedToolIds.add(tc.id)

      const callId = tc.id.startsWith('call_') ? tc.id : `call_${tc.id}`
      const itemId = `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
      const argsStr = JSON.stringify(tc.arguments ?? {})
      const outputIndex = messageStarted ? 1 + toolCallIndex : toolCallIndex
      toolCallIndex++

      completedToolCalls.push({ id: itemId, call_id: callId, name: tc.name, arguments: argsStr })

      writeSse(writer, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: {
          type: 'function_call',
          id: itemId,
          call_id: callId,
          name: tc.name,
          arguments: '',
          status: 'in_progress',
        },
      })
      writeSse(writer, 'response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: itemId,
        output_index: outputIndex,
        delta: argsStr,
      })
      writeSse(writer, 'response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: itemId,
        output_index: outputIndex,
        arguments: argsStr,
      })
      writeSse(writer, 'response.output_item.done', {
        type: 'response.output_item.done',
        output_index: outputIndex,
        item: {
          type: 'function_call',
          id: itemId,
          call_id: callId,
          name: tc.name,
          arguments: argsStr,
          status: 'completed',
        },
      })
    }

    const buildResponseObject = (status: string) => {
      const output: any[] = []
      if (messageStarted || fullContent) {
        output.push({
          type: 'message',
          id: messageItemId,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: fullContent, annotations: [] }],
        })
      }
      for (const tc of completedToolCalls) {
        output.push({
          type: 'function_call',
          id: tc.id,
          call_id: tc.call_id,
          name: tc.name,
          arguments: tc.arguments,
          status: 'completed',
        })
      }
      return {
        id: responseId,
        object: 'response',
        created_at: createdAt,
        status,
        model: session.model,
        output,
        usage: {
          input_tokens: promptTokens,
          output_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      }
    }

    const finish = (status: 'completed' | 'failed' = 'completed') => {
      if (finished) return
      finished = true
      if (heartbeatInterval) clearInterval(heartbeatInterval)
      if (idleTimer) clearTimeout(idleTimer)

      if (messageStarted) {
        writeSse(writer, 'response.output_text.done', {
          type: 'response.output_text.done',
          item_id: messageItemId,
          output_index: 0,
          content_index: 0,
          text: fullContent,
        })
        writeSse(writer, 'response.content_part.done', {
          type: 'response.content_part.done',
          item_id: messageItemId,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: fullContent, annotations: [] },
        })
        writeSse(writer, 'response.output_item.done', {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'message',
            id: messageItemId,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: fullContent, annotations: [] }],
          },
        })
      }

      const response = buildResponseObject(status)
      writeSse(writer, status === 'completed' ? 'response.completed' : 'response.failed', {
        type: status === 'completed' ? 'response.completed' : 'response.failed',
        response,
      })

      removeStream(session.completionId)
      releaseAccountInUse(session.accountId)
    }

    try {
      // lifecycle
      writeSse(writer, 'response.created', {
        type: 'response.created',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'in_progress',
          model: session.model,
          output: [],
        },
      })
      writeSse(writer, 'response.in_progress', {
        type: 'response.in_progress',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'in_progress',
          model: session.model,
          output: [],
        },
      })

      heartbeatInterval = setInterval(() => {
        try { writer.write(': keep-alive\n\n') } catch { clearInterval(heartbeatInterval) }
      }, 15000)

      resetIdle()

      const reader = session.stream.getReader()
      const decoder = new TextDecoder()

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunkStr = decoder.decode(value, { stream: true })
        const events = parser.parse(chunkStr)
        if (events.length > 0) resetIdle()

        for (const evt of events) {
          switch (evt.kind) {
            case 'token': {
              if (!evt.token) continue
              const { text, toolCalls } = toolParser.feed(evt.token)
              if (text) emitTextDelta(text)
              for (const tc of toolCalls) emitToolCall(tc)
              break
            }
            case 'reasoningToken':
              // Surface reasoning as plain text prefix for Codex (optional)
              // Skip to keep output clean — reasoning not required for agent loop
              break
            case 'status':
              if (evt.status === 'error') {
                emitTextDelta(`\n\n[error: ${evt.message || 'unknown'}]`)
                finish('failed')
                return
              }
              break
            case 'final':
              if (evt.text && evt.text !== fullContent) {
                if (evt.text.startsWith(fullContent)) {
                  const extra = evt.text.slice(fullContent.length)
                  if (extra) emitTextDelta(extra)
                } else if (!fullContent) {
                  emitTextDelta(evt.text)
                }
              }
              // flush tools
              {
                const flush = toolParser.flush()
                if (flush.text) emitTextDelta(flush.text)
                for (const tc of flush.toolCalls) emitToolCall(tc)
              }
              finish('completed')
              return
            default:
              break
          }
        }
      }

      const flush = toolParser.flush()
      if (flush.text) emitTextDelta(flush.text)
      for (const tc of flush.toolCalls) emitToolCall(tc)
      finish('completed')
    } catch (err: any) {
      logger.error('Responses', `Stream error: ${err.message}`)
      if (!finished) {
        emitTextDelta(`\n\n[stream error: ${err.message}]`)
        finish('failed')
      }
    } finally {
      if (heartbeatInterval) clearInterval(heartbeatInterval)
      if (idleTimer) clearTimeout(idleTimer)
      metrics.histogram('latency.stream', Date.now() - lastIdleReset)
    }
  })
}

async function handleResponsesNonStreaming(c: Context, session: SakanaChatSession) {
  // Collect stream into a single response object
  const parser = new SakanaStreamParser()
  const toolParser = new StreamingToolParser([])
  const reader = session.stream.getReader()
  const decoder = new TextDecoder()
  let fullContent = ''
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = []
  const emitted = new Set<string>()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const events = parser.parse(decoder.decode(value, { stream: true }))
      for (const evt of events) {
        if (evt.kind === 'token' && evt.token) {
          const { text, toolCalls: tcs } = toolParser.feed(evt.token)
          if (text) fullContent += text
          for (const tc of tcs) {
            if (emitted.has(tc.id)) continue
            emitted.add(tc.id)
            toolCalls.push({
              id: tc.id,
              name: tc.name,
              arguments: JSON.stringify(tc.arguments ?? {}),
            })
          }
        } else if (evt.kind === 'final' && evt.text) {
          if (!fullContent) fullContent = evt.text
          else if (evt.text.startsWith(fullContent)) fullContent = evt.text
        }
      }
    }
    const flush = toolParser.flush()
    if (flush.text) fullContent += flush.text
    for (const tc of flush.toolCalls) {
      if (emitted.has(tc.id)) continue
      toolCalls.push({
        id: tc.id,
        name: tc.name,
        arguments: JSON.stringify(tc.arguments ?? {}),
      })
    }
  } finally {
    removeStream(session.completionId)
    releaseAccountInUse(session.accountId)
  }

  const responseId = 'resp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const output: any[] = []
  if (fullContent || toolCalls.length === 0) {
    output.push({
      type: 'message',
      id: 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16),
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: fullContent, annotations: [] }],
    })
  }
  for (const tc of toolCalls) {
    output.push({
      type: 'function_call',
      id: 'fc_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
      call_id: tc.id.startsWith('call_') ? tc.id : `call_${tc.id}`,
      name: tc.name,
      arguments: tc.arguments,
      status: 'completed',
    })
  }

  return c.json({
    id: responseId,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: session.model,
    output,
    usage: {
      input_tokens: Math.ceil(session.finalPrompt.length / 3.5),
      output_tokens: Math.ceil(fullContent.length / 4),
      total_tokens: Math.ceil(session.finalPrompt.length / 3.5) + Math.ceil(fullContent.length / 4),
    },
  })
}

export async function createResponse(c: Context) {
  metrics.increment('requests.responses')
  const start = Date.now()

  try {
    const body = await c.req.json() as ResponsesRequest
    const chatBody = responsesBodyToChatRequest(body)
    // Codex always streams in practice; default true
    const isStream = body.stream !== false

    logger.info('Responses', `model=${chatBody.model} stream=${isStream} messages=${chatBody.messages.length} tools=${chatBody.tools?.length || 0}`)

    const session = await openSakanaChatSession(chatBody)
    // Use Responses-style response id in stream registry key (keep chat id for abort compat)
    metrics.histogram('latency.chat_init', Date.now() - start)

    if (!isStream) {
      return await handleResponsesNonStreaming(c, session)
    }
    return handleResponsesStreaming(c, session)
  } catch (err: any) {
    metrics.increment('requests.errors')
    logger.error('Responses', `Error: ${err.message}`, { stack: err.stack })
    const status = err.status || (err instanceof SakanaApiError ? err.status : 500)
    return c.json(
      { error: { message: err.message, type: err.name || 'UnknownError' } },
      status >= 400 && status <= 599 ? status : 500,
    )
  }
}
