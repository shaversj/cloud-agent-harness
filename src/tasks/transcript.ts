import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai/models'
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import type { Conversation, EntryId, EntryRecord } from '@earendil-works/pi-durable'
import type { Database } from '../store/db.ts'
import { readTaskStorage } from '../store/pi-postgres.ts'
import { modelUsage } from '../runtime/session.ts'
import { scrub } from './verification.ts'

export type Detail = {
  entries: { id: number; kind: string; text: string }[]
  before?: number
  usage: ReturnType<typeof modelUsage>
}
export function entryText(entry: EntryRecord) {
  const parts: string[] = []
  for (const message of entry.model ?? []) {
    if ('toolName' in message && typeof message.toolName === 'string') parts.push(message.toolName)
    if (typeof message.content === 'string') parts.push(message.content)
    else if (Array.isArray(message.content))
      for (const part of message.content) {
        if (part.type === 'text') parts.push(part.text)
        else if (part.type === 'toolCall') parts.push('Calling ' + part.name)
      }
  }
  return { id: Number(entry.id), kind: entry.kind, text: scrub(parts.join('\n').slice(0, 4000)) }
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
export async function savedTranscript(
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
