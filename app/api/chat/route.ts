import { isEmptyMessage, runAgent } from '@/lib/agent'
import { getConfig, hostFor, isCloudHost, normalizeModelName } from '@/lib/config'
import { isValidTimeZone } from '@/lib/datetime'
import { describeError } from '@/lib/errors'
import { defaultModelFor } from '@/lib/models'
import { encodeNdjson } from '@/lib/ndjson'
import { parseClientHistory } from '@/lib/history'
import { getOllamaClient } from '@/lib/ollama'
import { requestUser, unauthorized } from '@/lib/auth'
import { beginChat, endChat } from '@/lib/run-state'
import { getStore, isValidConversationId, newConversation, summarize } from '@/lib/store'
import { deriveTitle } from '@/lib/title'
import {
  isBackend,
  THINK_OPTIONS,
  type ChatMessage,
  type ChatRequestBody,
  type Conversation,
  type StreamEvent,
} from '@/lib/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

function jsonError(error: string, status: number) {
  return Response.json({ error }, { status })
}

export async function POST(request: Request) {
  const user = await requestUser(request)
  if (!user) return unauthorized()
  let body: Partial<ChatRequestBody>
  try {
    body = await request.json()
  } catch {
    return jsonError('Invalid JSON body', 400)
  }

  const text = typeof body.message === 'string' ? body.message.trim() : ''
  if (!text) return jsonError('Message is required', 400)
  if (body.think !== undefined && !THINK_OPTIONS.includes(body.think)) return jsonError('Invalid think option', 400)
  if (body.editIndex !== undefined && (!Number.isInteger(body.editIndex) || body.editIndex < 0)) {
    return jsonError('Invalid edit index', 400)
  }
  if (body.backend !== undefined && !isBackend(body.backend)) return jsonError('Invalid backend', 400)
  if (body.private !== undefined && typeof body.private !== 'boolean') return jsonError('Invalid private flag', 400)
  if (body.private && body.conversationId) return jsonError('Private conversations are not saved, so have no id', 400)
  if (!body.private && body.history !== undefined) return jsonError('History is only sent for private conversations', 400)

  const config = getConfig()
  if (isCloudHost(hostFor(config, body.backend)) && !config.apiKey) {
    return jsonError('OLLAMA_API_KEY is not set. Add it to .env.local and restart the server.', 500)
  }
  // Claimed before the conversation is read, so a schedule can't refresh it underneath this reply.
  const id = body.conversationId || null
  if (id) {
    if (!isValidConversationId(id)) return jsonError('Invalid conversation id', 400)
    if (!beginChat(id)) return jsonError('This conversation is refreshing. Try again when the new report is in.', 409)
  }
  let released = false
  const release = () => {
    if (id && !released) endChat(id)
    released = true
  }
  try {
    const response = await reply(request, user.id, body, text, release)
    if (!response.ok) release()
    return response
  } catch (error) {
    release()
    throw error
  }
}

/** Streams the reply, calling `release` once the conversation has been saved for the last time. */
async function reply(
  request: Request,
  userId: string,
  body: Partial<ChatRequestBody>,
  text: string,
  release: () => void,
) {
  const config = getConfig()
  // A private conversation never touches the database: the browser sends it in full each time and keeps it.
  const save = body.private ? async () => {} : (c: Conversation) => getStore(userId).save(c)
  let conversation: Conversation
  if (body.private) {
    const history = parseClientHistory(body.history)
    if (!history) return jsonError('Invalid history', 400)
    if (body.editIndex !== undefined && body.editIndex > history.length) return jsonError('Edit index out of range', 400)
    const messages = history.slice(0, body.editIndex)
    const firstUser = messages.find((m) => m.role === 'user')
    conversation = { ...newConversation({ title: deriveTitle(firstUser?.content ?? text) }), messages }
  } else if (body.conversationId) {
    const store = getStore(userId)
    const existing = await store.get(body.conversationId)
    if (!existing) return jsonError('Conversation not found', 404)
    if (existing.archived) return jsonError('Conversation is archived; restore it to continue', 409)
    conversation = existing
    // Editing replaces the edited message and everything after it with this new message.
    if (body.editIndex !== undefined) {
      if (body.editIndex > conversation.messages.length) return jsonError('Edit index out of range', 400)
      conversation.messages = conversation.messages.slice(0, body.editIndex)
    }
  } else {
    if (body.editIndex !== undefined) return jsonError('Edit index requires a conversation', 400)
    conversation = newConversation({ title: deriveTitle(text) })
  }

  const backend = body.backend ?? 'cloud'
  const host = hostFor(config, backend)
  const model = normalizeModelName(body.model?.trim() || conversation.model || (await defaultModelFor(backend)), host)
  if (!model) return jsonError(`No model available at ${host}. Is Ollama running there, with a model pulled?`, 400)
  const timeZone = typeof body.timezone === 'string' && isValidTimeZone(body.timezone) ? body.timezone : undefined
  const now = new Date().toISOString()
  conversation.messages.push({ role: 'user', content: text, created_at: now, ...(timeZone && { timezone: timeZone }) })
  conversation.model = model
  conversation.updated_at = now
  // Persist the user's message before calling the model so it survives failures.
  await save(conversation)

  const history = [...conversation.messages]
  const abort = new AbortController()
  const onRequestAbort = () => abort.abort()
  request.signal?.addEventListener('abort', onRequestAbort)

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true
      const send = (event: StreamEvent) => {
        if (!open) return
        try {
          controller.enqueue(encodeNdjson(event))
        } catch {
          open = false
        }
      }

      send({ type: 'start', conversation: summarize(conversation), model })
      const produced: ChatMessage[] = []
      try {
        for await (const event of runAgent({
          client: getOllamaClient(backend),
          model,
          history,
          systemPrompt: config.systemPrompt,
          think: body.think,
          timeZone,
          signal: abort.signal,
          output: produced,
        })) {
          send(event)
        }
      } catch (error) {
        send({ type: 'error', message: describeError(error) })
      } finally {
        request.signal?.removeEventListener('abort', onRequestAbort)
        conversation.messages.push(...produced.filter((m) => !isEmptyMessage(m)))
        conversation.updated_at = new Date().toISOString()
        try {
          await save(conversation)
        } catch (error) {
          send({ type: 'error', message: `Could not save the conversation: ${describeError(error)}` })
        }
        release()
        send({ type: 'done', conversation: summarize(conversation), aborted: abort.signal.aborted })
        if (open) {
          try {
            controller.close()
          } catch {
            // Stream already cancelled by the client.
          }
        }
      }
    },
    cancel() {
      abort.abort()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}
