import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai/models'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import type { ConversationWatch } from '@earendil-works/pi-durable'
import type { Repository } from '../github/app.ts'
import { UncertainPublication } from '../github/publish.ts'
import type { Pull } from '../github/publish.ts'
import type { SandboxIdentity } from '../workspaces/opensandbox.ts'
import type { Attached, Workspaces } from '../runtime/recovery.ts'
import { openCodingSession } from '../runtime/session.ts'
import { settleOperation } from '../store/catalog.ts'
import type { Catalog, Operation, Phase, Task, Verification } from '../store/catalog.ts'
import { PostgresStorage } from '../store/pi-postgres.ts'
import { exportBundle, publicCommitMessage, scrub, verify } from './verification.ts'
import { entryText, savedTranscriptReader, transcript } from './transcript.ts'

type CodingSession = Awaited<ReturnType<typeof openCodingSession>>
type Active = {
  running: Promise<void>
  session?: CodingSession
  watch?: ConversationWatch
  delivery?: Promise<void>
  abort?: Promise<void>
  stopping: boolean
  renewed: number
}
export interface Services {
  catalog: Catalog
  workspaces: Workspaces
  models: Models
  repository: (task: Task) => Repository
  publish?: (
    task: Task,
    proof: Verification,
    bundle: Buffer,
    checkActive: () => Promise<void>,
  ) => Promise<Pull>
  observePublication?: (
    task: Task,
    proof: Verification,
  ) => Promise<{ head: string | null; pr: Pull | null }>
  feedback?: () => Promise<void>
  concurrency: number
  scope?: (task: Task) => boolean
}
export class Scheduler {
  readonly services: Services
  readonly active = new Map<string, Active>()
  readonly #savedTranscript: ReturnType<typeof savedTranscriptReader>
  #stopped = false
  #feedback?: Promise<void>
  constructor(services: Services) {
    if (!Number.isSafeInteger(services.concurrency) || services.concurrency < 1)
      throw new Error('Concurrency must be positive')
    this.services = services
    this.#savedTranscript = savedTranscriptReader(services.catalog.db, services.models)
  }
  private get catalog() {
    return this.services.catalog
  }
  async details(task: Task, before?: number) {
    const active = this.active.get(task.id)
    if (active?.session) {
      const { root, harness } = active.session
      try {
        const result = await transcript(root, harness, this.services.models, before)
        if (!before && active.watch) {
          const view = active.watch.value
          return {
            ...result,
            entries: view.entries.map(entryText),
            before: view.before && Number(view.entries[0]?.id),
          }
        }
        return result
      } catch (e) {
        if (active.session) throw e
      }
    }
    return this.#savedTranscript(task.id, before)
  }
  private log(id: string, event: string, extra: Record<string, unknown> = {}) {
    console.info(JSON.stringify({ task: id, event, ...extra }))
  }
  async run(interval = 350) {
    while (!this.#stopped && !this.catalog.db.signal.aborted) {
      await this.tick()
      await sleep(interval)
    }
  }
  async stop() {
    this.#stopped = true
    for (const active of this.active.values()) {
      active.stopping = true
      if (active.session) active.abort ??= active.session.root.abort(ctx)
    }
    await Promise.allSettled([...this.active.values()].map((a) => a.running))
  }
  async tick() {
    this.catalog.db.signal.throwIfAborted()
    if (this.services.feedback && !this.#feedback)
      this.#feedback = this.services
        .feedback()
        .catch((e) => this.log('', 'feedback-failed', { error: scrub(String(e)) }))
        .finally(() => {
          this.#feedback = undefined
        })
    for (const task of await this.catalog.list()) {
      if (this.services.scope && !this.services.scope(task)) continue
      if (this.#stopped) return
      const active = this.active.get(task.id)
      let phase = task.phase
      if (
        ['queued', 'preparing', 'running', 'publishing'].includes(phase) &&
        task.deadline.getTime() <= Date.now()
      ) {
        await this.catalog.control(task.id, 'cancel')
        phase = 'cancelling'
      }
      if (active) {
        if (['cancelling', 'completed', 'attention'].includes(phase)) {
          active.stopping = true
          if (active.session && !active.abort)
            active.abort = active.session.root
              .abort(ctx)
              .catch((e) => this.log(task.id, 'abort-failed', { error: scrub(String(e)) }))
        } else if (phase === 'running' && active.session) {
          await this.admit(task, active)
          if (task.workspace?.kind === 'native' && Date.now() - active.renewed > 30000) {
            active.renewed = Date.now()
            try {
              await this.services.workspaces.remote?.renew(task.workspace.id)
            } catch (e) {
              await this.attention(task, e)
            }
          }
        }
        continue
      }
      if (['completed', 'cancelled', 'cancelling', 'waiting'].includes(phase)) {
        if (
          task.workspace ||
          phase === 'cancelling' ||
          (phase === 'completed' && task.checkpoint?.kind === 'native') ||
          (await this.catalog.hasPending(task.id))
        )
          await this.cleanup(task, phase)
        continue
      }
      if (['preparing', 'running', 'publishing'].includes(phase)) {
        await this.recover(task)
        continue
      }
      if (phase !== 'queued' || this.active.size >= this.services.concurrency) continue
      const claimed = await this.catalog.claim(task.id)
      if (!claimed) continue
      const activeRun: Active = { running: Promise.resolve(), stopping: false, renewed: 0 }
      this.active.set(task.id, activeRun)
      activeRun.running = this.execute(claimed, activeRun)
        .catch((e) => this.attention(claimed, e))
        .finally(() => {
          this.active.delete(task.id)
        })
      void activeRun.running.catch((e) => this.log(task.id, 'owner-lost', { error: scrub(String(e)) }))
    }
    await this.collectSnapshots()
  }
  private async attention(task: Task, error: unknown, operation?: string) {
    const reason = scrub(error instanceof Error ? error.message : String(error)).slice(0, 2000)
    const unresolved =
      operation ?? (await this.catalog.pending(task.id)).find((o) => o.kind !== 'publish')?.operation_id
    await this.catalog.change(
      task.id,
      task.generation,
      ['preparing', 'running', 'publishing', 'queued'],
      'attention',
      reason,
      unresolved,
    )
    this.log(task.id, 'needs-attention', { generation: task.generation, operation: unresolved, reason })
  }
  private async recover(task: Task) {
    try {
      for (const op of await this.catalog.pending(task.id)) {
        if (op.kind === 'publish') continue
        try {
          await this.services.workspaces.reconcile(task, op)
        } catch (e) {
          await this.attention(task, e, op.operation_id)
          return
        }
      }
      await this.services.workspaces.fence(task)
      await this.catalog.change(task.id, task.generation, [task.phase], 'queued')
    } catch (e) {
      await this.attention(task, e)
    }
  }
  private async admit(task: Task, active: Active) {
    if (!active.session || active.stopping) return
    if (active.delivery) return active.delivery
    const root = active.session.root
    active.delivery = (async () => {
      for (const input of await this.catalog.inputs(task.id)) {
        if (active.stopping || (await this.catalog.get(task.id))?.phase !== 'running') return
        const receipt = await root.submit(
          { type: 'input', content: input.body, requestId: input.request_id, whenBusy: 'steer' },
          ctx,
        )
        await this.catalog.delivered(task.id, input.request_id)
        this.log(task.id, 'admitted', { conversation: root.id, submission: receipt.id })
      }
    })().finally(() => {
      active.delivery = undefined
    })
    return active.delivery
  }
  private async execute(task: Task, active: Active) {
    const { workspaces, models } = this.services
    // A resumed attention/cancelled task can still own a fenced generation's sandbox.
    await workspaces.fence(task)
    const attached = await workspaces.prepare(task)
    let store: PostgresStorage | undefined
    try {
      const pending = (await this.catalog.pending(task.id)).find((op) => op.kind === 'publish')
      if (pending) {
        if (!(await this.catalog.change(task.id, task.generation, ['preparing'], 'publishing'))) return
        await this.publish(task, attached, pending)
        return
      }
      if (!(await this.catalog.change(task.id, task.generation, ['preparing'], 'running'))) return
      store = await PostgresStorage.open(this.catalog.db, task.id)
      const slash = task.model.indexOf('/')
      active.session = await openCodingSession({
        storage: store,
        env: attached.env,
        models,
        model: { provider: task.model.slice(0, slash), modelId: task.model.slice(slash + 1) },
        preparePullRequest: Boolean(this.services.publish),
        mutations: {
          before: async (call) => {
            await this.catalog.startOperation(task.id, task.generation, call.operationId, call.tool, {})
          },
          after: async (call) => {
            await attached.save(call.operationId)
          },
        },
      })
      const { root, harness } = active.session
      active.watch = await root.watch(ctx)
      active.watch.start(async () => {})
      let continuationAttempted = false
      let commitMessage: string | undefined
      while (!active.stopping) {
        await this.admit(task, active)
        harness.resume()
        await root.waitForIdle(ctx)
        if (active.stopping || (await this.catalog.get(task.id))?.phase !== 'running') return
        const op = (await this.catalog.pending(task.id))[0]
        if (op) throw new Error('Workspace operation ' + op.operation_id + ' did not complete')
        const latest = (
          await store.scanSubmissions(
            { conversationId: ROOT_CONVERSATION_ID, order: 'descending' },
            1,
            undefined,
            ctx,
          )
        ).items[0]
        if (latest?.status === 'unanswered') {
          if (
            !continuationAttempted &&
            task.generation > 1 &&
            !['authentication', 'invalid_request'].includes(latest.reason)
          ) {
            continuationAttempted = true
            await root.submit({ type: 'continue', requestId: 'resume-' + task.generation }, ctx)
            continue
          }
          throw new Error('Pi could not finish this turn: ' + latest.reason)
        }
        if (!latest) throw new Error('No durable submission found')
        const reserved = await this.catalog.db.transaction((c) =>
          c.query(
            `UPDATE app.tasks SET phase='publishing' WHERE id=$1 AND generation=$2 AND phase='running'
          AND NOT EXISTS(SELECT 1 FROM app.inputs WHERE task_id=$1 AND NOT delivered)`,
            [task.id, task.generation],
          ),
        )
        if (reserved.rowCount) {
          if (this.services.publish && latest.answer) {
            const answer = await store.entry(root.id, latest.answer, ctx)
            const reply = answer?.entry.model?.findLast(message => message.role === 'assistant')
            if (reply) {
              const text = reply.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
              commitMessage = publicCommitMessage(text)
            }
          }
          break
        }
      }
      if (active.stopping) return
      const verificationKey = randomUUID()
      await this.catalog.startOperation(task.id, task.generation, verificationKey, 'verify', {})
      const { proof, empty } = await verify(
        attached.env,
        this.services.repository(task).verify,
        task.base_sha,
        commitMessage,
      )
      await attached.save(verificationKey)
      await this.catalog.db.transaction((c) =>
        c.query('UPDATE app.tasks SET verification=$3 WHERE id=$1 AND generation=$2', [
          task.id,
          task.generation,
          proof,
        ]),
      )
      if (proof.exitCode !== 0) throw new Error('Repository verification exited ' + proof.exitCode)
      if (!this.services.publish || (empty && !task.pr_number) || proof.commit === task.published_sha) {
        await this.finishTurn(task, task.pr_number ? 'waiting' : 'completed')
        return
      }
      const key = randomUUID()
      const intent = {
        proof,
        repository: task.repository,
        base: task.base_sha,
        branch: task.branch,
        expectedHead: task.published_sha,
        installationId: this.services.repository(task).installationId,
      }
      await this.catalog.startOperation(task.id, task.generation, key, 'publish', intent)
      await this.publish(task, attached, {
        kind: 'publish',
        operation_id: key,
        generation: task.generation,
        data: intent,
      })
    } finally {
      await active.delivery?.catch(() => {})
      await active.abort?.catch(() => {})
      await active.watch?.stop()
      const session = active.session
      active.session = undefined
      try {
        if (session) await session.harness.close(ctx)
        else await store?.close()
      } finally {
        await attached.close()
      }
    }
  }
  private async finishTurn(task: Task, phase: Phase) {
    await this.catalog.db.transaction((c) =>
      c.query(
        `UPDATE app.tasks SET phase=CASE WHEN EXISTS(SELECT 1 FROM app.inputs WHERE task_id=$1 AND NOT delivered)
      THEN 'queued' ELSE $3 END WHERE id=$1 AND generation=$2 AND phase='publishing'`,
        [task.id, task.generation, phase],
      ),
    )
  }
  private async publish(task: Task, attached: Attached, op: Operation) {
    if (!this.services.publish) throw new Error('GitHub publisher is unavailable')
    const proof = op.data.proof as Verification
    const checkActive = async () => {
      const current = await this.catalog.get(task.id)
      if (current?.phase !== 'publishing' || current.generation !== task.generation)
        throw new Error('Task no longer eligible to publish')
    }
    await checkActive()
    if (
      op.data.repository !== task.repository ||
      op.data.base !== task.base_sha ||
      op.data.branch !== task.branch ||
      op.data.expectedHead !== task.published_sha ||
      op.data.installationId !== this.services.repository(task).installationId
    )
      throw new Error('Persisted publication target changed')
    const bundle = await exportBundle(attached.env)
    let result: Pull
    for (let attempt = 0; ; attempt++) {
      try {
        result = await this.services.publish(task, proof, bundle, checkActive)
        break
      } catch (error) {
        if (!(error instanceof UncertainPublication) || attempt >= 2) throw error
        await sleep(250 * (attempt + 1))
        await checkActive()
      }
    }
    const closed = result.state === 'closed'
    const confirmed = result.head.sha === proof.commit
    if (!closed && !confirmed) throw new UncertainPublication('Pull request head differs from the tested commit')
    await this.catalog.db.transaction(async (c) => {
      await c.query(
        `UPDATE app.tasks SET pr_number=$3,pr_url=$4,published_sha=coalesce($5,published_sha),
          phase=CASE WHEN $6 THEN 'completed' WHEN phase<>'publishing' THEN phase
            WHEN EXISTS(SELECT 1 FROM app.inputs WHERE task_id=$1 AND NOT delivered) THEN 'queued'
            ELSE 'waiting' END WHERE id=$1 AND generation=$2`,
        [task.id, task.generation, result.number, result.html_url, confirmed ? proof.commit : null, closed],
      )
      await settleOperation(c, task.id, op.operation_id)
    })
  }
  private async cleanup(task: Task, phase: Phase) {
    const allowed = await this.catalog.db.transaction(
      async (c) =>
        !(
          await c.query('SELECT 1 FROM app.cleanup_failures WHERE task_id=$1 AND retry_after>now()', [
            task.id,
          ])
        ).rowCount,
    )
    if (!allowed) return
    try {
      for (const op of await this.catalog.pending(task.id)) {
        if (op.kind === 'publish') {
          if (!this.services.observePublication) throw new Error('Publication needs reconciliation')
          const facts = await this.services.observePublication(task, op.data.proof as Verification)
          if (
            facts.head &&
            facts.head !== (op.data.proof as Verification).commit &&
            facts.head !== task.published_sha
          )
            throw new Error('Unexpected task branch during cleanup')
          await this.catalog.db.transaction((c) =>
            c.query(
              'UPDATE app.tasks SET pr_number=coalesce($2,pr_number),pr_url=coalesce($3,pr_url),published_sha=coalesce($4,published_sha) WHERE id=$1',
              [task.id, facts.pr?.number, facts.pr?.html_url, facts.head],
            ),
          )
        } else if (op.kind === 'provision') {
          await this.services.workspaces.reconcile(task, op)
        }
        if (phase === 'cancelling' && op.kind === 'bash') {
          await this.catalog.db.transaction((c) =>
            c.query('UPDATE app.tasks SET reason_operation=$2,reason=$3 WHERE id=$1', [
              task.id,
              op.operation_id,
              'Interrupted shell command may have external effects',
            ]),
          )
        }
        if (op.data.expectedDigest)
          await this.catalog.annotate(task.id, op.generation, op.operation_id, {
            discardCandidate: true,
          })
        await this.catalog.finish(task.id, op.operation_id)
      }
      await this.services.workspaces.fence(task)
      await this.catalog.db.transaction(async (c) => {
        if (phase === 'cancelling') {
          await c.query('UPDATE app.inputs SET delivered=true WHERE task_id=$1 AND NOT delivered', [
            task.id,
          ])
          await c.query("UPDATE app.tasks SET phase='cancelled' WHERE id=$1 AND phase='cancelling'", [
            task.id,
          ])
        }
        if (phase === 'completed' && task.checkpoint?.kind === 'native') {
          await c.query(
            'INSERT INTO app.retired_snapshots(reference,task_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
            [task.checkpoint.reference, task.id],
          )
          await c.query("UPDATE app.tasks SET checkpoint=NULL WHERE id=$1 AND phase='completed'", [
            task.id,
          ])
        }
        await c.query('DELETE FROM app.cleanup_failures WHERE task_id=$1', [task.id])
      })
    } catch (e) {
      await this.catalog.db.transaction((c) =>
        c.query(
          `INSERT INTO app.cleanup_failures(task_id,message,retry_after,attempts) VALUES($1,$2,now()+interval '5 seconds',1)
       ON CONFLICT(task_id) DO UPDATE SET message=excluded.message,attempts=app.cleanup_failures.attempts+1,retry_after=now()+least(300,5*(app.cleanup_failures.attempts+1))*interval '1 second'`,
          [task.id, scrub(String(e)).slice(0, 1500)],
        ),
      )
    }
  }
  private async collectSnapshots() {
    const remote = this.services.workspaces.remote
    if (!remote) return
    const discarded = await this.catalog.db.transaction(
      async (c) =>
        (
          await c.query<
            Operation & { task_id: string }
          >(`SELECT * FROM app.operations WHERE settled AND data @> '{"discardCandidate":true}'
      AND coalesce((data->>'retryAfter')::timestamptz,now())<=now() LIMIT 5`)
        ).rows,
    )
    for (const op of discarded) {
      try {
        const candidate = await remote.reconcileSnapshot(
          String(op.data.sourceSandboxId),
          op.operation_id,
        )
        if (candidate) {
          const verifier = await remote.reconcileProvision(
            op.data.verification as SandboxIdentity,
            candidate.id,
          )
          if (verifier) await remote.destroy(verifier.id)
        }
        await this.catalog.db.transaction(async (c) => {
          if (candidate)
            await c.query(
              'INSERT INTO app.retired_snapshots(reference,task_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
              [candidate.id, op.task_id],
            )
          await c.query(
            "UPDATE app.operations SET data=data-'discardCandidate'-'retryAfter' WHERE task_id=$1 AND operation_id=$2",
            [op.task_id, op.operation_id],
          )
        })
      } catch {
        await this.catalog.db.transaction((c) =>
          c.query(
            "UPDATE app.operations SET data=data||jsonb_build_object('retryAfter',now()+interval '30 seconds') WHERE task_id=$1 AND operation_id=$2",
            [op.task_id, op.operation_id],
          ),
        )
      }
    }
    const refs = await this.catalog.db.transaction(
      async (c) =>
        (
          await c.query<{
            reference: string
          }>(`SELECT reference FROM app.retired_snapshots r WHERE retry_after<=now()
      AND NOT EXISTS(SELECT 1 FROM app.tasks WHERE checkpoint->>'reference'=r.reference OR workspace->>'sourceSnapshot'=r.reference)
      AND NOT EXISTS(SELECT 1 FROM app.operations WHERE task_id=r.task_id AND NOT settled AND kind='publish') LIMIT 5`)
        ).rows,
    )
    for (const { reference } of refs) {
      try {
        await remote.deleteSnapshot(reference)
        await this.catalog.db.transaction((c) =>
          c.query('DELETE FROM app.retired_snapshots WHERE reference=$1', [reference]),
        )
      } catch {
        await this.catalog.db.transaction((c) =>
          c.query(
            "UPDATE app.retired_snapshots SET attempts=attempts+1,retry_after=now()+least(300,5*(attempts+1))*interval '1 second' WHERE reference=$1",
            [reference],
          ),
        )
      }
    }
  }
}
