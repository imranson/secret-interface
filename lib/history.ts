import type { Message } from 'ollama'
import { sentTimestamp } from './datetime'
import type { ChatMessage, Role, ToolCallRecord } from './types'

const ROLES: ReadonlySet<string> = new Set<Role>(['system', 'user', 'assistant', 'tool'])

const CLIENT_ROLES: ReadonlySet<string> = new Set<Role>(['user', 'assistant', 'tool'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const optionalString = (value: unknown) => value === undefined || typeof value === 'string'

function parseToolCall(raw: unknown): ToolCallRecord | null {
  if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.function.name !== 'string') return null
  const args = raw.function.arguments ?? {}
  if (!isRecord(args)) return null
  return { function: { name: raw.function.name, arguments: args } }
}

function parseClientMessage(raw: unknown): ChatMessage | null {
  if (!isRecord(raw) || typeof raw.role !== 'string' || !CLIENT_ROLES.has(raw.role)) return null
  if (typeof raw.content !== 'string') return null
  const { thinking, tool_name, created_at, timezone } = raw
  if (![thinking, tool_name, created_at, timezone].every(optionalString)) return null
  if (raw.tool_calls !== undefined && !Array.isArray(raw.tool_calls)) return null
  const toolCalls = ((raw.tool_calls as unknown[] | undefined) ?? []).map(parseToolCall)
  if (toolCalls.includes(null)) return null
  const message: ChatMessage = { role: raw.role as Role, content: raw.content }
  if (thinking) message.thinking = thinking as string
  if (toolCalls.length) message.tool_calls = toolCalls as ToolCallRecord[]
  if (tool_name) message.tool_name = tool_name as string
  if (raw.tool_error === true) message.tool_error = true
  if (created_at) message.created_at = created_at as string
  if (timezone) message.timezone = timezone as string
  return message
}

/**
 * Validates a conversation sent by the browser (a private conversation, which the server never stores), keeping only
 * the fields the model needs. System messages are refused so the configured system prompt always applies. Null if
 * anything is malformed.
 */
export function parseClientHistory(raw: unknown): ChatMessage[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const messages = raw.map(parseClientMessage)
  return messages.includes(null) ? null : (messages as ChatMessage[])
}

/**
 * Converts stored messages into the payload sent to Ollama.
 *
 * - Prepends the system prompt unless the conversation already starts with a system message.
 * - Keeps `thinking` only for the current turn (after the last user message), which tool-calling
 *   models need mid-loop; older reasoning is dropped to save context.
 * - Starts each user message with when it was sent, in the sender's time zone (else `timeZone`, else UTC).
 * - Strips UI-only metadata and drops messages with roles Ollama does not understand.
 */
export function toOllamaMessages(systemPrompt: string, messages: ChatMessage[], timeZone?: string): Message[] {
  let lastUser = -1
  messages.forEach((m, i) => {
    if (m.role === 'user') lastUser = i
  })

  const out: Message[] = []
  if (systemPrompt && messages[0]?.role !== 'system') {
    out.push({ role: 'system', content: systemPrompt })
  }
  messages.forEach((m, i) => {
    if (!ROLES.has(m.role)) return
    const msg: Message = { role: m.role, content: m.content ?? '' }
    if (m.role === 'user') {
      const stamp = sentTimestamp(m.created_at, m.timezone ?? timeZone)
      if (stamp) msg.content = `${stamp}\n${msg.content}`
    }
    if (m.thinking && i > lastUser) msg.thinking = m.thinking
    if (m.tool_calls?.length) msg.tool_calls = m.tool_calls
    if (m.tool_name) msg.tool_name = m.tool_name
    out.push(msg)
  })
  return out
}
