import type { ChatMessage } from '@velaros-ai/ui/conversation/contracts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** An incompatible project remains an opaque entry when healthy sibling sessions are saved. */
export function readStandaloneChatHistory(raw: string): {
  activeSessionId?: string
  sessions: unknown[]
} {
  try {
    const stored = record(JSON.parse(raw))
    if (stored.version === 2 && Array.isArray(stored.sessions))
      return {
        activeSessionId:
          typeof stored.activeSessionId === 'string' ? stored.activeSessionId : undefined,
        sessions: stored.sessions,
      }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  return { sessions: [{ damagedHistory: raw }] }
}

function isStoredChatMessage(value: unknown): value is ChatMessage {
  const message = record(value)
  return (
    typeof message.id === 'string' &&
    (message.role === 'user' || message.role === 'assistant') &&
    typeof message.timestamp === 'number' &&
    Array.isArray(message.blocks) &&
    message.blocks.every((value) => {
      const block = record(value)
      switch (block.type) {
        case 'text':
        case 'thinking':
          return typeof block.text === 'string'
        case 'tool-call':
          return typeof block.toolCallId === 'string' && typeof block.toolName === 'string'
        case 'script-execution':
          return (
            typeof block.id === 'string' &&
            typeof block.source === 'string' &&
            Array.isArray(block.calls)
          )
        case 'interaction':
          return (
            typeof block.id === 'string' &&
            typeof block.message === 'string' &&
            (block.options == null || Array.isArray(block.options)) &&
            (block.fields == null || Array.isArray(block.fields))
          )
        case 'widget':
          return typeof block.id === 'string' && typeof block.code === 'string'
        case 'media-generation':
          return (
            typeof block.id === 'string' &&
            (block.status !== 'ready' || typeof block.src === 'string')
          )
        case 'assistant-generated-file':
          return typeof block.id === 'string' && typeof block.mediaType === 'string'
        case 'assistant-source':
          return typeof block.id === 'string' && typeof block.url === 'string'
        default:
          return false
      }
    })
  )
}

/** Restore each row independently. Preserve the source even when a product-specific decoder fails. */
export function restoreStandaloneHistoryEntries<T>(
  rows: unknown[],
  restore: (row: Record<string, unknown>) => T | null,
  damaged: (original: unknown, id?: string) => T
): T[] {
  const rowsById = new Map<string, number>()
  for (const row of rows) {
    const id = record(row).sessionId
    if (typeof id === 'string') rowsById.set(id, (rowsById.get(id) ?? 0) + 1)
  }
  return rows.map((row) => {
    const entry = record(row)
    const id =
      typeof entry.sessionId === 'string' &&
      entry.sessionId.trim() &&
      rowsById.get(entry.sessionId) === 1
        ? entry.sessionId
        : undefined
    if (Object.hasOwn(entry, 'damagedHistory')) return damaged(entry.damagedHistory, id)
    if (id && Array.isArray(entry.messages) && entry.messages.every(isStoredChatMessage)) {
      try {
        const result = restore(entry)
        if (result) return result
      } catch {
        // A malformed message payload must not take down the rest of the project.
      }
    }
    return damaged(row, id)
  })
}

export function readDamagedChatText(original: unknown): ChatMessage[] {
  const { messages } = record(original)
  if (!Array.isArray(messages)) return []
  return messages.flatMap((value, index) => {
    const { role, blocks, timestamp } = record(value)
    if ((role !== 'user' && role !== 'assistant') || !Array.isArray(blocks)) return []
    const text = blocks
      .map(record)
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    return text.trim()
      ? [
          {
            id: `text-${index}`,
            role,
            timestamp: typeof timestamp === 'number' ? timestamp : 0,
            blocks: [{ type: 'text', text }],
          },
        ]
      : []
  })
}
