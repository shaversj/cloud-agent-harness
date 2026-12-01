import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai/models'
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import type { Conversation, EntryId, EntryRecord } from '@earendil-works/pi-durable'
import type { Database } from '../store/db.ts'
import { readTaskStorage } from '../store/pi-postgres.ts'
import { modelUsage } from '../runtime/session.ts'
import { scrub } from './verification.ts'

export type TranscriptEntry = {
  id: number
  kind: string
  text: string
  toolCalls?: { id: string; name: string }[]
  toolResult?: { id: string; name: string; failed: boolean }
}

export type Detail = {
  entries: TranscriptEntry[]
  before?: number
  usage: ReturnType<typeof modelUsage>
}
export function entryText(entry: EntryRecord): TranscriptEntry {
  const parts: string[] = []
  const toolCalls: NonNullable<TranscriptEntry['toolCalls']> = []
  let toolResult: TranscriptEntry['toolResult']
  for (const message of entry.model ?? []) {
    if (message.role === 'toolResult') {
      toolResult = { id: message.toolCallId, name: message.toolName, failed: message.isError }
    }
    if ('toolName' in message && typeof message.toolName === 'string') parts.push(message.toolName)
    if (typeof message.content === 'string') parts.push(message.content)
    else if (Array.isArray(message.content))
      for (const part of message.content) {
        if (part.type === 'text') parts.push(part.text)
        else if (part.type === 'toolCall') {
          parts.push('Calling ' + part.name)
          toolCalls.push({ id: part.id, name: part.name })
        }
      }
  }
  const result: TranscriptEntry = { id: Number(entry.id), kind: entry.kind, text: scrub(parts.join('\n').slice(0, 4000)) }
  if (toolCalls.length) result.toolCalls = toolCalls
  if (toolResult) result.toolResult = toolResult
  return result
}
export async function transcript(
  root: Conversation,
  harness: Harness,
  models: Models,
  before?: number,
): Promise<Detail> {
  const page = await root.entries(
    before ? { maxEntryId: (before - 1) as EntryId } : {},
    50,
    undefined,
    ctx,
  )
  const entries = page.items.map(entryText).reverse()
  return {
    entries,
    before: page.next ? entries[0]?.id : undefined,
    usage: modelUsage(await harness.usage(ctx), models),
  }
}
export function savedTranscriptReader(db: Database, models: Models) {
  const recent = new Map<string, { seq: string; page: Promise<Detail> }>()
  return async (id: string, before?: number): Promise<Detail> => {
    if (before !== undefined) return savedTranscript(db, id, models, before)
    const seq = await db.transaction(async client =>
      (await client.query<{seq: string}>(
        'SELECT seq FROM pi.commits WHERE task_id=$1 ORDER BY seq DESC LIMIT 1', [id],
      )).rows[0]?.seq ?? '0',
    )
    const cached = recent.get(id)
    recent.delete(id)
    if (cached?.seq === seq) {
      recent.set(id, cached)
      return cached.page
    }
    // Bound retained scrubbed pages while sharing the same replay across concurrent viewers.
    if (recent.size >= 32) recent.delete(recent.keys().next().value!)
    const page = savedTranscript(db, id, models)
    recent.set(id, {seq, page})
    try {
      return await page
    } catch (error) {
      if (recent.get(id)?.page === page) recent.delete(id)
      throw error
    }
  }
}

async function savedTranscript(
  db: Database,
  id: string,
  models: Models,
  before?: number,
): Promise<Detail> {
  const store = await readTaskStorage(db, id)
  if (!(await store.conversation(ROOT_CONVERSATION_ID, ctx))) return { entries: [], usage: [] }
  const harness = await Harness.open(store, { registry: createRegistry(), models, readOnly: true }, ctx)
  try {
    const root = await harness.conversation(ROOT_CONVERSATION_ID, ctx)
    return root ? await transcript(root, harness, models, before) : { entries: [], usage: [] }
  } finally {
    await harness.close(ctx)
  }
}
