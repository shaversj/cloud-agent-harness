import type { Client } from 'pg'
import type { Context } from '@earendil-works/chord/context'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  MemoryStorage,
  StorageRequestError,
  type CommitResult,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Id,
  type Page,
  type Seq,
  type Storage,
  type StorageWrite,
} from '@earendil-works/pi-durable'
import type { Database } from './db.ts'

const openTasks = new WeakMap<Database, Set<string>>()

async function replay(client: Client, taskId: string, projection: MemoryStorage) {
  let after = 0
  for (;;) {
    const { rows } = await client.query<{ seq: string; writes: string }>(
      'SELECT seq, writes FROM pi.commits WHERE task_id = $1 AND seq > $2 ORDER BY seq LIMIT 256',
      [taskId, after],
    )
    for (const row of rows) {
      after = Number(row.seq)
      projection.prepareCommit(JSON.parse(row.writes), after as Seq).apply()
    }
    if (rows.length < 256) break
  }
}

export async function readTaskStorage(db: Database, taskId: string) {
  const view = new MemoryStorage()
  await db.transaction((client) => replay(client, taskId, view))
  return view
}

export class PostgresStorage implements Storage {
  readonly #db: Database
  readonly #taskId: string
  readonly #projection = new MemoryStorage()
  #pending: Promise<void> = Promise.resolve()
  #closing?: Promise<void>
  #failure?: Error

  private constructor(db: Database, taskId: string) {
    this.#db = db
    this.#taskId = taskId
  }

  static async open(db: Database, taskId: string): Promise<PostgresStorage> {
    if (!taskId || !taskId.isWellFormed() || taskId.includes('\0')) {
      throw new Error('Pi storage requires a valid text task ID')
    }
    const active = openTasks.get(db) ?? new Set<string>()
    openTasks.set(db, active)
    if (active.has(taskId)) throw new Error('Pi storage already open for this task')
    active.add(taskId)
    const store = new PostgresStorage(db, taskId)
    try {
      await db.transaction(async (client) => {
        await client.query('INSERT INTO pi.tasks (task_id) VALUES ($1) ON CONFLICT DO NOTHING', [taskId])
        await replay(client, taskId, store.#projection)
      })
      return store
    } catch (error) {
      active.delete(taskId)
      throw error
    }
  }

  private async read<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closing) throw new Error('Pi storage is closed')
    await this.#pending
    this.#db.signal.throwIfAborted()
    if (this.#failure) throw this.#failure
    return work()
  }

  private write<T>(work: () => Promise<T>): Promise<T> {
    const result = this.read(work)
    this.#pending = result.then(
      () => {},
      () => {},
    )
    return result
  }

  commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    return this.write(async () => {
      const seqs: Seq[] = []
      let result: CommitResult
      try {
        result = await this.#db.transaction(async (client) => {
          const payloads: string[] = []
          let lastId = 1
          let refusal: { error: unknown } | undefined
          for (const batch of batches) {
            let prepared
            try {
              prepared = this.#projection.prepareCommit(batch)
            } catch (error) {
              refusal = { error }
              break
            }
            payloads.push(JSON.stringify(prepared.writes))
            for (const write of prepared.writes) {
              const id =
                'value' in write ? write.value.id : 'record' in write ? write.record.id : write.id
              lastId = Math.max(lastId, id)
            }
            // The next batch validates against its predecessor. All readers wait at the gate until COMMIT.
            seqs.push(prepared.apply())
          }
          if (seqs.length) {
            await client.query(
              `WITH allocated AS (
                UPDATE pi.tasks SET last_id = greatest(last_id, $2) WHERE task_id = $1 RETURNING task_id
              )
              INSERT INTO pi.commits (task_id, seq, writes)
              SELECT task_id, seq, writes FROM allocated CROSS JOIN unnest($3::bigint[], $4::text[]) AS b(seq, writes)`,
              [this.#taskId, lastId, seqs, payloads],
            )
          }
          if (refusal) return { kind: 'refused', stored: seqs.length, refused: refusal.error }
          return { kind: 'stored', stored: seqs.length }
        })
      } catch (cause) {
        // Never reuse a projection that may have advanced past the durable journal.
        this.#failure = new Error('Pi commit failed; reopen storage and reconcile its journal', {
          cause,
        })
        throw this.#failure
      }
      for (const [index, seq] of seqs.entries()) receive(index, seq)
      return result
    })
  }

  mintId<I extends Id<string>>(): Promise<I> {
    return this.write(() =>
      this.#db.transaction(async (client) => {
        const { rows } = await client.query<{ last_id: string }>(
          `UPDATE pi.tasks SET last_id = last_id + 1
         WHERE task_id = $1 AND last_id < 9007199254740991 RETURNING last_id`,
          [this.#taskId],
        )
        if (!rows.length) throw new Error('ID space is exhausted')
        return Number(rows[0].last_id) as I
      }),
    )
  }

  private scan<Q, T>(
    fn: (
      query: Q,
      limit: number,
      cursor: Cursor | undefined,
      context: Context,
    ) => Promise<Page<T, Cursor>>,
  ) {
    return (query: Q, limit: number, cursor: Cursor | undefined, context: Context) =>
      this.read(async () => {
        if (cursor && cursor.taskId !== this.#taskId)
          throw new StorageRequestError('Invalid task cursor')
        const page = await fn(query, limit, cursor, context)
        return page.next ? { ...page, next: { ...page.next, taskId: this.#taskId } } : page
      })
  }

  readonly scanConversations = this.scan(this.#projection.scanConversations.bind(this.#projection))
  readonly scanEntries = this.scan(this.#projection.scanEntries.bind(this.#projection))
  readonly scanTasks = this.scan(this.#projection.scanTasks.bind(this.#projection))
  readonly scanSubmissions = this.scan(this.#projection.scanSubmissions.bind(this.#projection))
  readonly scanDocuments = this.scan(this.#projection.scanDocuments.bind(this.#projection))

  conversation(...args: Parameters<Storage['conversation']>) {
    return this.read(() => this.#projection.conversation(...args))
  }

  task(...args: Parameters<Storage['task']>) {
    return this.read(() => this.#projection.task(...args))
  }

  submission(...args: Parameters<Storage['submission']>) {
    return this.read(() => this.#projection.submission(...args))
  }

  submissionByRequest(...args: Parameters<Storage['submissionByRequest']>) {
    return this.read(() => this.#projection.submissionByRequest(...args))
  }

  document(...args: Parameters<Storage['document']>) {
    return this.read(() => this.#projection.document(...args))
  }

  findDocument(...args: Parameters<Storage['findDocument']>) {
    return this.read(() => this.#projection.findDocument(...args))
  }

  findLatestHeadMarker(...args: Parameters<Storage['findLatestHeadMarker']>) {
    return this.read(() => this.#projection.findLatestHeadMarker(...args))
  }

  entry(id: EntryId, context: Context): ReturnType<Storage['entry']>
  entry(conversationId: ConversationId, id: EntryId, context: Context): ReturnType<Storage['entry']>
  entry(...args: [EntryId, Context] | [ConversationId, EntryId, Context]) {
    if (args.length === 2) {
      const [id, context] = args
      return this.read(() => this.#projection.entry(id, context))
    }
    const [conversationId, id, context] = args
    return this.read(() => this.#projection.entry(conversationId, id, context))
  }

  close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    this.#closing ??= this.#pending.then(async () => {
      await this.#projection.close(context)
      openTasks.get(this.#db)?.delete(this.#taskId)
    })
    return this.#closing
  }
}
