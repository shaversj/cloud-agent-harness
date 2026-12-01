import type { Client } from 'pg'
import { createHash, randomUUID } from 'node:crypto'
import type { Database } from './db.ts'

export type Phase =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'publishing'
  | 'waiting'
  | 'completed'
  | 'attention'
  | 'cancelling'
  | 'cancelled'
export type Checkpoint = { kind: 'local' | 'native'; reference: string; digest: string }
export type Workspace = { kind: 'local' | 'native'; id: string; sourceSnapshot?: string }
export type Verification = {
  command: string
  exitCode: number
  output: string
  commit: string
  tree: string
}
export type Task = {
  work_title?: string | null
  id: string
  owner_name: string
  repository: string
  model: string
  base_sha: string
  branch: string
  phase: Phase
  generation: number
  deadline: Date
  ttl_ms: number
  ci_remaining: number
  checkpoint: Checkpoint | null
  workspace: Workspace | null
  verification: Verification | null
  pr_number: number | null
  pr_url: string | null
  published_sha: string | null
  reason: string | null
  reason_operation: string | null
}
export type Operation = {
  operation_id: string
  kind: string
  generation: number
  data: Record<string, unknown>
}
export type Input = { id: string; request_id: string; body: string; kind: string }
export class Conflict extends Error {}
export class RecoveryPending extends Conflict {}
export type Submission = {
  owner: string
  key: string
  repo: string
  base: string
  model: string
  prompt: string
  ttlMs: number
  ciLimit: number
}

function fingerprint(repo: string, model: string, prompt: string) {
  return createHash('sha256')
    .update(JSON.stringify([repo, model, prompt]))
    .digest('hex')
}
export function settleOperation(client: Client, id: string, key: string) {
  return client.query('UPDATE app.operations SET settled=true WHERE task_id=$1 AND operation_id=$2', [
    id,
    key,
  ])
}
export type BoardRecord = {
  id: string
  title: string
  instruction: string
  repository: string
  created_by: string
  task_id: string | null
  owner_name: string | null
  phase: Phase | null
  pr_number: number | null
  pr_url: string | null
  published_sha: string | null
  exit_code: number | null
}

async function insertTask(c: Client, data: Submission): Promise<Task> {
  const signature = fingerprint(data.repo, data.model, data.prompt)
  const id = randomUUID()
  const row = await c.query<Task>(
    `INSERT INTO app.tasks(id,owner_name,request_key,request_hash,repository,model,base_sha,branch,deadline,ttl_ms,ci_remaining)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+$9 * interval '1 millisecond',$9,$10)
    ON CONFLICT(owner_name,request_key) DO NOTHING RETURNING *`,
    [
      id,
      data.owner,
      data.key,
      signature,
      data.repo,
      data.model,
      data.base,
      'agent/' + id,
      data.ttlMs,
      data.ciLimit,
    ],
  )
  if (!row.rowCount) {
    const existing = await c.query<Task & { request_hash: string }>(
      'SELECT * FROM app.tasks WHERE owner_name=$1 AND request_key=$2',
      [data.owner, data.key],
    )
    if (existing.rows[0]?.request_hash !== signature)
      throw new Conflict('Idempotency key conflicts with an earlier task')
    return existing.rows[0]
  }
  await c.query("INSERT INTO app.inputs(task_id,request_id,body,kind) VALUES($1,$2,$3,'initial')", [
    id,
    id,
    data.prompt,
  ])
  return row.rows[0]
}

export class Catalog {
  readonly db: Database
  constructor(db: Database) {
    this.db = db
  }

  async findSubmission(
    owner: string,
    key: string,
    repo: string,
    model: string,
    prompt: string,
  ): Promise<Task | undefined> {
    return this.db.transaction(async (c) => {
      const task = (
        await c.query<Task & { request_hash: string }>(
          'SELECT * FROM app.tasks WHERE owner_name=$1 AND request_key=$2',
          [owner, key],
        )
      ).rows[0]
      if (task && task.request_hash !== fingerprint(repo, model, prompt))
        throw new Conflict('Conflicting duplicate task')
      return task
    })
  }
  async create(data: Submission): Promise<Task> {
    return this.db.transaction(c => insertTask(c, data))
  }

  async workItems(repositories: string[], id?: string) {
    return this.db.transaction(async c => (await c.query<BoardRecord>(
      `SELECT w.id, w.title, w.instruction, w.repository, w.created_by, w.task_id,
              t.owner_name, t.phase, t.pr_number, t.pr_url, t.published_sha,
              (t.verification->>'exitCode')::integer AS exit_code
       FROM app.work_items w LEFT JOIN app.tasks t ON t.id=w.task_id
       WHERE w.repository=ANY($1::text[]) AND ($2::uuid IS NULL OR w.id=$2)
       ORDER BY w.created_at DESC, w.id`, [repositories, id ?? null],
    )).rows)
  }

  async addWorkItem(owner: string, key: string, repo: string, title: string, instruction: string) {
    return this.db.transaction(async c => {
      const values = [randomUUID(), owner, key, repo, title, instruction]
      const result = await c.query<{id: string}>(
        `INSERT INTO app.work_items(id,created_by,request_key,repository,title,instruction)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(created_by,request_key) DO NOTHING RETURNING id`, values)
      if (result.rows[0]) return result.rows[0].id
      const existing = (await c.query<{id: string}>(
        `SELECT id FROM app.work_items WHERE created_by=$1 AND request_key=$2
         AND repository=$3 AND title=$4 AND instruction=$5`, values.slice(1))).rows[0]
      if (!existing) throw new Conflict('Idempotency key conflicts with an earlier work item')
      return existing.id
    })
  }

  async dispatchWorkItem(id: string, data: Omit<Submission, 'repo' | 'key' | 'prompt'>) {
    await this.db.transaction(async c => {
      // Claim and create its initial input in one transaction, even if two developers pick the same card.
      const item = (await c.query<Pick<BoardRecord, 'repository' | 'instruction' | 'task_id'>>(
        'SELECT repository,instruction,task_id FROM app.work_items WHERE id=$1 FOR UPDATE', [id])).rows[0]
      if (!item) throw new Conflict('Work item is unavailable')
      if (item.task_id) return
      const task = await insertTask(c, {...data, repo: item.repository, key: 'factory:' + id, prompt: item.instruction})
      await c.query('UPDATE app.work_items SET task_id=$2 WHERE id=$1', [id, task.id])
    })
  }

  async get(id: string) {
    return this.db.transaction(
      async (c) => (await c.query<Task>(
        'SELECT t.*, w.title AS work_title FROM app.tasks t LEFT JOIN app.work_items w ON w.task_id=t.id WHERE t.id=$1',
        [id],
      )).rows[0],
    )
  }
  async list(owner?: string) {
    return this.db.transaction(
      async (c) =>
        (
          await c.query<Task>(
            'SELECT * FROM app.tasks WHERE ($1::text IS NULL OR owner_name=$1) ORDER BY created_at,id',
            [owner ?? null],
          )
        ).rows,
    )
  }
  async claim(id: string) {
    return this.db.transaction(
      async (c) =>
        (
          await c.query<Task>(
            "UPDATE app.tasks SET phase='preparing',generation=generation+1 WHERE phase='queued' AND id=$1 RETURNING *",
            [id],
          )
        ).rows[0],
    )
  }
  async change(
    id: string,
    generation: number,
    from: Phase[],
    to: Phase,
    reason: string | null = null,
    op: string | null = null,
  ) {
    return this.db.transaction(
      async (c) =>
        (
          await c.query(
            'UPDATE app.tasks SET phase=$3,reason=$4,reason_operation=$5 WHERE id=$1 AND generation=$2 AND phase=ANY($6) RETURNING id',
            [id, generation, to, reason, op, from],
          )
        ).rowCount === 1,
    )
  }
  async setWorkspace(id: string, generation: number, workspace: Workspace | null) {
    await this.db.transaction(async (c) => {
      if (
        !(
          await c.query('UPDATE app.tasks SET workspace=$3 WHERE id=$1 AND generation=$2', [
            id,
            generation,
            workspace,
          ])
        ).rowCount
      )
        throw new Conflict('Stale workspace generation')
    })
  }
  async startOperation(
    id: string,
    generation: number,
    key: string,
    kind: string,
    data: Record<string, unknown>,
  ) {
    await this.db.transaction(async (c) => {
      const inserted = await c.query(
        `INSERT INTO app.operations(task_id,generation,operation_id,kind,data)
        SELECT id,generation,$3,$4,$5 FROM app.tasks WHERE id=$1 AND generation=$2 AND phase IN ('preparing','running','publishing')`,
        [id, generation, key, kind, data],
      )
      if (!inserted.rowCount) throw new Conflict('Stale operation or cancelled task')
    })
  }
  async annotate(id: string, generation: number, key: string, data: Record<string, unknown>) {
    await this.db.transaction(async (c) => {
      if (
        !(
          await c.query(
            `UPDATE app.operations SET data=data || $4::jsonb WHERE task_id=$1 AND generation=$2 AND operation_id=$3 AND NOT settled`,
            [id, generation, key, data],
          )
        ).rowCount
      )
        throw new Conflict('Operation is no longer pending')
    })
  }
  async finish(id: string, key: string) {
    await this.db.transaction((c) => settleOperation(c, id, key))
  }
  async hasPending(id: string) {
    return this.db.transaction(
      async (c) =>
        (
          await c.query<{ present: boolean }>(
            'SELECT EXISTS(SELECT 1 FROM app.operations WHERE task_id=$1 AND NOT settled) AS present',
            [id],
          )
        ).rows[0].present,
    )
  }
  async pending(id: string) {
    return this.db.transaction(
      async (c) =>
        (
          await c.query<Operation>(
            'SELECT * FROM app.operations WHERE task_id=$1 AND NOT settled ORDER BY operation_id',
            [id],
          )
        ).rows,
    )
  }
  async select(id: string, generation: number, key: string, ref: Checkpoint) {
    await this.db.transaction(async (c) => {
      const previous = (
        await c.query<{ checkpoint: Checkpoint | null }>(
          'SELECT checkpoint FROM app.tasks WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]?.checkpoint
      const row = await c.query(
        `UPDATE app.tasks SET checkpoint=$4 WHERE id=$1 AND generation=$2 AND phase IN ('preparing','running','publishing')
        AND EXISTS(SELECT 1 FROM app.operations WHERE task_id=$1 AND generation=$2 AND operation_id=$3 AND NOT settled)`,
        [id, generation, key, ref],
      )
      if (!row.rowCount) throw new Conflict('Stale or cancelled checkpoint')
      if (previous?.kind === 'native' && previous.reference !== ref.reference)
        await c.query(
          'INSERT INTO app.retired_snapshots(reference,task_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
          [previous.reference, id],
        )
      await settleOperation(c, id, key)
    })
  }
  async inputs(id: string) {
    return this.db.transaction(
      async (c) =>
        (
          await c.query<Input>(
            'SELECT * FROM app.inputs WHERE task_id=$1 AND NOT delivered ORDER BY id',
            [id],
          )
        ).rows,
    )
  }
  async delivered(id: string, requestId: string) {
    await this.db.transaction((c) =>
      c.query('UPDATE app.inputs SET delivered=true WHERE task_id=$1 AND request_id=$2', [
        id,
        requestId,
      ]),
    )
  }
  async enqueue(
    id: string,
    key: string,
    body: string,
    kind: 'message' | 'comment' | 'ci',
    expected?: { pr: number; head: string },
  ) {
    return this.db.transaction(async (c) => {
      const task = (await c.query<Task>('SELECT * FROM app.tasks WHERE id=$1 FOR UPDATE', [id])).rows[0]
      if (!task) throw new Conflict('Task missing')
      const prior = (
        await c.query('SELECT body,kind FROM app.inputs WHERE task_id=$1 AND request_id=$2', [id, key])
      ).rows[0]
      if (prior) {
        if (prior.body !== body || prior.kind !== kind) throw new Conflict('Conflicting duplicate input')
        return false
      }
      if (expected && (task.pr_number !== expected.pr || task.published_sha !== expected.head))
        throw new Conflict('Pull request head changed')
      const failedCheck = task.phase === 'attention' && !task.reason_operation && task.verification && task.verification.exitCode !== 0
      if (['completed', 'cancelling', 'cancelled'].includes(task.phase))
        throw new Conflict('Task cannot receive input in its current phase')
      if (kind === 'ci' && task.ci_remaining === 0) return false
      if (task.phase === 'attention' && !(failedCheck && kind === 'message'))
        throw new RecoveryPending('Task is awaiting recovery')
      await c.query('INSERT INTO app.inputs(task_id,request_id,body,kind) VALUES($1,$2,$3,$4)', [
        id,
        key,
        body,
        kind,
      ])
      await c.query(
        `UPDATE app.tasks SET phase=CASE WHEN phase IN ('waiting','attention') THEN 'queued' ELSE phase END,
        reason=CASE WHEN phase='attention' THEN NULL ELSE reason END, deadline=CASE WHEN phase IN ('waiting','attention') THEN now()+ttl_ms*interval '1 millisecond' ELSE deadline END,
        ci_remaining=ci_remaining-$2 WHERE id=$1`,
        [id, kind === 'ci' ? 1 : 0],
      )
      return true
    })
  }
  async control(
    id: string,
    action: 'cancel' | 'resume',
    resolution?: { operationId: string; disposition: string },
  ) {
    return this.db.transaction(async (c) => {
      const task = (await c.query<Task>('SELECT * FROM app.tasks WHERE id=$1 FOR UPDATE', [id])).rows[0]
      if (action === 'cancel' && task && !['completed', 'cancelled'].includes(task.phase)) {
        await c.query("UPDATE app.tasks SET phase='cancelling' WHERE id=$1", [id])
        return
      }
      if (action === 'resume' && task && ['attention', 'cancelled'].includes(task.phase)) {
        if (resolution && resolution.operationId !== task.reason_operation)
          throw new Conflict('Recovery operation changed')
        if (task.reason_operation) {
          if (!resolution?.disposition.trim())
            throw new Conflict('Current operation needs a disposition')
          await c.query(
            "UPDATE app.operations SET settled=true,data=CASE WHEN data ? 'expectedDigest' THEN data || '{\"discardCandidate\":true}'::jsonb ELSE data END WHERE task_id=$1 AND operation_id=$2",
            [id, resolution.operationId],
          )
          await c.query(
            "INSERT INTO app.inputs(task_id,request_id,body,kind) VALUES($1,$2,$3,'message')",
            [id, randomUUID(), resolution.disposition],
          )
        }
        await c.query(
          "UPDATE app.tasks SET phase='queued',reason=NULL,reason_operation=NULL,deadline=now()+ttl_ms*interval '1 millisecond' WHERE id=$1",
          [id],
        )
        return
      }
      throw new Conflict('Task state changed')
    })
  }
  async recordSession(sandboxId: string, pipeId: string | null) {
    await this.db.transaction((c) =>
      c.query(
        'INSERT INTO app.sessions(sandbox_id,pipe_id) VALUES($1,$2) ON CONFLICT(sandbox_id) DO UPDATE SET pipe_id=excluded.pipe_id',
        [sandboxId, pipeId],
      ),
    )
  }
  async readSession(sandboxId: string): Promise<string | null> {
    return this.db.transaction(
      async (c) =>
        (await c.query('SELECT pipe_id FROM app.sessions WHERE sandbox_id=$1', [sandboxId])).rows[0]
          ?.pipe_id ?? null,
    )
  }
}
