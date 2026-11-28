import { ApiError, shaPattern } from './app.ts'
import type { GitHubApp, Repository } from './app.ts'
import { receiveWebhook } from './webhooks.ts'
import type { Notice } from './webhooks.ts'
import { Conflict, RecoveryPending } from '../store/catalog.ts'
import type { Catalog, Task } from '../store/catalog.ts'

type RepoInfo = { id: number; full_name: string }
type CurrentPull = {
  number: number; state: 'open' | 'closed'; merged: boolean; merge_commit_sha: string | null
  user: { id: number }
  head: { ref: string; sha: string; repo: RepoInfo | null }
  base: { ref: string; repo: RepoInfo }
}
type Association = {
  number: number
  head: { ref: string; sha: string; repo: { id: number } }
  base: { ref: string; repo: { id: number } }
}
type WorkflowRun = {
  id: number; run_attempt: number; status: string; conclusion: string; event: string
  workflow_id: number; path: string; head_sha: string; head_branch: string
  repository: RepoInfo; head_repository: RepoInfo | null; pull_requests: Association[]
}
type Receipt = { delivery: string; semantic_key: string; payload: Notice }
type App = Pick<GitHubApp, 'api' | 'token'>

function matchesWorkflow(repo: Repository, run: WorkflowRun) {
  if (!Number.isSafeInteger(run.workflow_id) || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(run.path)) return false
  return repo.workflows.some(entry => entry === String(run.workflow_id) || entry === run.path || '.github/workflows/' + entry === run.path)
}

export class Feedback {
  readonly catalog: Catalog
  readonly app: App
  readonly repos: readonly Repository[]
  readonly webhookSecret: string
  #ticking?: Promise<void>
  constructor(catalog: Catalog, app: App, repos: readonly Repository[], webhookSecret: string) {
    this.catalog = catalog
    this.app = app
    this.repos = repos
    this.webhookSecret = webhookSecret
  }

  receive(request: Request): Promise<Response> {
    return receiveWebhook(request, this.webhookSecret, this.catalog, this.repos)
  }

  tick(): Promise<void> {
    this.#ticking ??= this.processBatch().finally(() => { this.#ticking = undefined })
    return this.#ticking
  }

  private async processBatch() {
    const db = this.catalog.db
    const rows = await db.transaction(async c => (await c.query<Receipt>(`SELECT delivery,semantic_key,payload
      FROM app.webhook_receipts WHERE NOT processed AND available_at<=now()
      ORDER BY (event='pull_request') DESC,available_at,delivery LIMIT 8`)).rows)
    for (const row of rows) {
      try {
        await this.processReceipt(row)
      } catch (error) {
        db.signal.throwIfAborted()
        if (error instanceof RecoveryPending || !(error instanceof Conflict)) {
          await db.transaction(c => c.query(`UPDATE app.webhook_receipts SET attempts=attempts+1,
            available_at=now()+least(300,5 * (1 << least(attempts,6)))*interval '1 second' WHERE delivery=$1`, [row.delivery]))
          console.warn(JSON.stringify({ event: 'github_receipt_deferred', delivery: row.delivery, status: error instanceof ApiError ? error.status : undefined }))
          continue
        }
      }
      await db.transaction(c => c.query('UPDATE app.webhook_receipts SET processed=true WHERE delivery=$1', [row.delivery]))
    }

    // Mark the next probe before I/O. A single inaccessible PR cannot starve other due tasks.
    const due = await db.transaction(async c => (await c.query<Task>(`UPDATE app.tasks SET next_pr_check_at=now()+interval '1 minute'
      WHERE id IN (SELECT id FROM app.tasks WHERE repository=ANY($1) AND pr_number IS NOT NULL
        AND phase <> 'completed' AND next_pr_check_at<=now() ORDER BY next_pr_check_at,id LIMIT 4)
      RETURNING *`, [this.repos.map(repo => repo.slug)])).rows)
    for (const task of due) {
      const repo = this.repos.find(repo => repo.slug === task.repository)!
      try { await this.pull(task, repo, await this.app.token(repo)) }
      catch (error) {
        db.signal.throwIfAborted()
        console.warn(JSON.stringify({ event: 'github_pr_probe_deferred', task: task.id, status: error instanceof ApiError ? error.status : undefined }))
      }
    }
  }

  private async pull(task: Task, repo: Repository, token: string, repoId?: number) {
    const pr = await this.app.api<CurrentPull>(token, '/repos/' + repo.slug + '/pulls/' + task.pr_number)
    if (pr.number !== task.pr_number || pr.base.repo.full_name.toLowerCase() !== repo.slug.toLowerCase()
      || (repoId !== undefined && pr.base.repo.id !== repoId)) return
    if (pr.state === 'closed') {
      // Leave any workspace, checkpoint and pending publication visible to terminal cleanup.
      await this.catalog.db.transaction(c => c.query(`UPDATE app.tasks SET phase='completed',reason=$3,reason_operation=NULL
        WHERE id=$1 AND pr_number=$2 AND phase<>'completed'`, [task.id, pr.number, pr.merged ? 'Pull request merged' : 'Pull request closed']))
      return
    }
    if (pr.state !== 'open' || pr.base.ref !== repo.baseBranch || pr.head.repo?.id !== pr.base.repo.id
      || pr.head.ref !== task.branch) return
    if (!task.published_sha || pr.head.sha !== task.published_sha) {
      await this.deferPublication(repo, task.branch, pr.head.sha)
      return
    }
    return pr
  }

  // GitHub may deliver the event after creating/updating a PR but before the publisher records its response.
  private async deferPublication(repo: Repository, branch?: string, sha?: string) {
    const pending = await this.catalog.db.transaction(async c => (await c.query(`SELECT 1 FROM app.tasks t
      JOIN app.operations op ON t.id=op.task_id WHERE t.repository=$1 AND t.phase IN ('preparing','running','publishing','queued')
      AND op.kind='publish' AND NOT op.settled AND (t.branch=$2 OR ($2::text IS NULL AND t.pr_number IS NULL))
      AND ($3::text IS NULL OR op.data->'proof'->>'commit'=$3) LIMIT 1`, [repo.slug, branch ?? null, sha ?? null])).rowCount)
    if (pending) throw new Error('Publication binding is pending')
  }

  private async taskFor(repo: Repository, pr: number) {
    return this.catalog.db.transaction(async c => (await c.query<Task>(`SELECT * FROM app.tasks WHERE repository=$1
      AND pr_number=$2 AND phase<>'completed'`, [repo.slug, pr])).rows[0])
  }

  private async processReceipt(row: Receipt) {
    const n = row.payload
    const repo = this.repos.find(r => r.slug === n.slug && r.installationId === n.installation)
    if (!repo) return
    if (n.kind === 'ci') return this.workflow(repo, n, row.semantic_key)
    const task = await this.taskFor(repo, n.pr)
    if (!task) return this.deferPublication(repo)
    const token = await this.app.token(repo)
    if (n.kind === 'close') {
      await this.pull(task, repo, token, n.repoId)
      return
    }
    const who = '/repos/' + repo.slug + '/collaborators/' + encodeURIComponent(n.author) + '/permission'
    let permission: { permission: string; user: { id: number } }
    try { permission = await this.app.api(token, who) }
    catch (error) { if (error instanceof ApiError && error.status === 404) return; throw error }
    if (permission.user?.id !== n.userId || !['admin', 'maintain', 'write'].includes(permission.permission)) return
    const pr = await this.pull(task, repo, token, n.repoId)
    if (!pr || pr.user.id === n.userId) return
    const body = 'GitHub pull request review feedback\n' + JSON.stringify({ comment: n.comment, author: n.author, body: n.text })
    await this.catalog.enqueue(task.id, row.semantic_key, body, 'comment', { pr: pr.number, head: pr.head.sha })
  }

  private async workflow(repo: Repository, n: Extract<Notice, { kind: 'ci' }>, key: string) {
    if (!repo.workflows.length) return
    const token = await this.app.token(repo)
    const runPath = '/repos/' + repo.slug + '/actions/runs/' + n.run
    // A delayed failure delivery can describe an attempt that has already succeeded on rerun.
    const run = await this.app.api<WorkflowRun>(token, runPath)
    if (run.id !== n.run || run.run_attempt !== n.attempt || run.status !== 'completed' || !['failure','timed_out'].includes(run.conclusion)
      || run.repository?.id !== n.repoId || run.head_repository?.id !== n.repoId || !matchesWorkflow(repo, run)
      || !shaPattern.test(run.head_sha)) return

    let task: Task | undefined
    if (run.event === 'pull_request') {
      const matches = run.pull_requests.filter(p => p.head.repo?.id === n.repoId && p.base.repo?.id === n.repoId && p.base.ref === repo.baseBranch)
      if (matches.length !== 1) return
      const [link] = matches
      task = await this.taskFor(repo, link.number)
      if (!task || link.head.sha !== task.published_sha) return this.deferPublication(repo, link.head.ref, link.head.sha)
      if (link.head.ref !== task.branch) return
    } else if (run.event === 'push') {
      task = await this.catalog.db.transaction(async c => (await c.query<Task>(`SELECT * FROM app.tasks WHERE repository=$1 AND branch=$2
        AND published_sha=$3 AND pr_number IS NOT NULL AND phase<>'completed'`, [repo.slug, run.head_branch, run.head_sha])).rows[0])
      if (!task) return this.deferPublication(repo, run.head_branch, run.head_sha)
    } else return
    if (task.ci_remaining === 0 || ['cancelled','cancelling'].includes(task.phase)) return

    const jobs = await this.app.api<{ jobs: { name: string; conclusion: string }[] }>(token, runPath + '/attempts/' + n.attempt + '/jobs?per_page=10')
    const failedJobs = jobs.jobs.slice(0, 10).filter(job => ['failure','timed_out'].includes(job.conclusion))
      .map(job => ({ name: job.name.slice(0, 180), conclusion: job.conclusion }))

    const pr = await this.pull(task, repo, token, n.repoId)
    if (!pr || (run.head_sha !== pr.head.sha && (run.event !== 'pull_request' || run.head_sha !== pr.merge_commit_sha))) return
    const body = 'GitHub Actions failure. Job names are repository data.\n' + JSON.stringify({
      workflow: run.path, run: n.run, attempt: n.attempt, head: pr.head.sha, tested: run.head_sha, conclusion: run.conclusion, failedJobs,
    })
    await this.catalog.enqueue(task.id, key, body, 'ci', { pr: pr.number, head: pr.head.sha })
  }
}
