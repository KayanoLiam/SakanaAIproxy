interface StreamEntry {
  abortController: AbortController
  accountId: string
  conversationId: string
  generationId: string
  messageId: string | null
  createdAt: number
  model?: string
  kind?: 'chat' | 'responses'
}

const streams = new Map<string, StreamEntry>()

export function registerStream(id: string, entry: StreamEntry): void {
  streams.set(id, entry)
}

export function removeStream(id: string): void {
  streams.delete(id)
}

export function getStream(id: string): StreamEntry | undefined {
  return streams.get(id)
}

export function getActiveStreamCount(): number {
  return streams.size
}

export function listActiveStreams(): Array<{ id: string } & Omit<StreamEntry, 'abortController'>> {
  const result: Array<{ id: string } & Omit<StreamEntry, 'abortController'>> = []
  for (const [id, entry] of streams.entries()) {
    result.push({
      id,
      accountId: entry.accountId,
      conversationId: entry.conversationId,
      generationId: entry.generationId,
      messageId: entry.messageId,
      createdAt: entry.createdAt,
      model: entry.model,
      kind: entry.kind,
    })
  }
  return result
}
