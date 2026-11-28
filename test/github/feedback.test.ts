import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../../src/github/app.ts'
import type { Repository } from '../../src/github/app.ts'
import { Feedback } from '../../src/github/feedback.ts'
import { Catalog } from '../../src/store/catalog.ts'
import type { Task } from '../../src/store/catalog.ts'
import { Database } from '../../src/store/db.ts'

const secret = 'local-test-webhook-secret'
const databaseUrl = process.env.DATABASE_URL!
let db: Database, catalog: Catalog, feedback: Feedback, repo: Repository, task: Task
// Projections from https://api.github.com/repos/octokit/rest.js/actions/runs/46167451726 and
// https://api.github.com/repos/octokit/rest.js/pulls/666. Substitute the unique test task's repo and branch.
const numbers = { repo: 359215305, pr: 666, user: 29139614, run: 46167451726, workflow: 8264599 }
const originalHead = 'be4723fa23e18a98315c019548e1357be81620c8'
const mergeHead = 'e4e0d35e1768f569102f5d213ab812c3c9ecbb56'
const author = { id: 456, login: 'reviewer', type: 'User' }
let currentHead: string, permission: string, closed: boolean, merged: boolean, prAuthor: number
function runFixture(id: number) {
  const repository = { id: numbers.repo, full_name: repo.slug }
  return { id, workflow_id: numbers.workflow, path: '.github/workflows/test.yml', run_attempt: 1,
    event: 'pull_request', status: 'completed', conclusion: 'failure', head_branch: task.branch, head_sha: currentHead,
    repository, head_repository: repository,
    pull_requests: [{ number: numbers.pr, head: { ref: task.branch, sha: currentHead, repo: {id: numbers.repo} }, base: {ref: 'main', repo: {id: numbers.repo}} }] }
}
let runs: Map<number, ReturnType<typeof runFixture>>
const app = {
  async token() { return 'local-test-installation' },
  async api<T>(token: string, path: string): Promise<T> {
    expect(token).toBe('local-test-installation')
    const origin = '/repos/' + repo.slug
    if (path === origin + '/pulls/' + numbers.pr) {
      const repository = { id: numbers.repo, full_name: repo.slug }
      return { number: numbers.pr, state: closed ? 'closed' : 'open', merged, merge_commit_sha: mergeHead, user: { id: prAuthor },
        head: { sha: currentHead, ref: task.branch, repo: repository }, base: { ref: 'main', repo: repository } } as T
    }
    if (path === origin + '/collaborators/reviewer/permission') {
      if (permission === 'revoked') throw new ApiError(404)
      if (permission === 'outage') throw new ApiError(503)
      return { permission, user: { id: author.id } } as T
    }
    const route = path.slice((origin + '/actions/runs/').length)
    if (/^\d+$/.test(route) && runs.has(Number(route))) return runs.get(Number(route)) as T
    if (/^\d+\/attempts\/1\/jobs\?per_page=10$/.test(route)) return {
      jobs: [{name:'failing name',conclusion:'failure',log:'do not fetch or include'}, {name:'successful name',conclusion:'success'}]
    } as T
    throw new Error('Unexpected mock API path ' + path)
  },
}
function signed(event: string, payload: unknown, delivery: string = randomUUID()) {
  return raw(event, JSON.stringify(payload), delivery)
}
function raw(event: string, bytes: string, delivery: string = randomUUID()) {
  return new Request('http://example.invalid/webhook', { method: 'POST', body: bytes, headers: {
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex'),
    'x-github-delivery': delivery, 'x-github-event': event,
  } })
}
function envelope() { return { repository: { full_name: repo.slug, id: numbers.repo }, installation: { id: repo.installationId } } }
function comment(id: number) {
  return { ...envelope(), action: 'created', sender: author, issue: { number: numbers.pr, pull_request: {} },
    comment: { id, user: author, body: 'Please add a test for résumé lookup.' } }
}
function workflow(id: number) {
  return { ...envelope(), action: 'completed', workflow_run: { ...runFixture(id) } }
}
async function restart() {
  await db.close()
  db = await Database.open(databaseUrl)
  catalog = new Catalog(db)
  feedback = new Feedback(catalog, app, [repo], secret)
}
async function inputs(kind: string) { return (await catalog.inputs(task.id)).filter(i => i.kind === kind) }

beforeAll(async () => { db = await Database.open(databaseUrl) })
afterAll(async () => { await db?.close() })
beforeEach(async () => {
  repo = { slug: 'fixture/' + randomUUID(), baseBranch: 'main', installationId: randomInt(100, 2**46), verify: 'true', workflows: ['.github/workflows/test.yml'] }
  catalog = new Catalog(db)
  feedback = new Feedback(catalog, app, [repo], secret)
  currentHead = originalHead
  permission = 'write'; closed = false; merged = false; prAuthor = numbers.user
  runs = new Map()
  task = await catalog.create({ owner: 'fixture', key: randomUUID(), repo: repo.slug, base: 'a'.repeat(40), model: 'test', prompt: 'test',
    ttlMs: 60000, ciLimit: 3 })
  await db.transaction(c => c.query("UPDATE app.tasks SET phase='waiting',pr_number=$2,published_sha=$3 WHERE id=$1", [task.id, numbers.pr, currentHead]))
})

it('checks raw bytes in constant time before parsing, caps chunked bodies and records only signed receipts', async () => {
  const delivery = randomUUID()
  const malformed = raw('issue_comment', '{', delivery)
  malformed.headers.set('x-hub-signature-256', 'sha256=' + '0'.repeat(64))
  expect((await feedback.receive(malformed)).status).toBe(401)
  expect((await feedback.receive(raw('issue_comment', '{', delivery))).status).toBe(400)
  expect((await feedback.receive(raw('issue_comment', 'x'.repeat(1024 * 1024 + 1), delivery))).status).toBe(413)
  expect(await db.transaction(async c => (await c.query('SELECT delivery FROM app.webhook_receipts WHERE delivery=$1', [delivery])).rowCount)).toBe(0)
})

it('recovers receipt and admission across owner loss and coalesces distinct delivery IDs for the same comment', async () => {
  const id = randomUUID(), alias = randomUUID(), data = comment(11)
  await Promise.all([id, id, alias].map(async delivery => expect((await feedback.receive(signed('issue_comment', data, delivery))).status).toBe(202)))
  expect(await inputs('comment')).toHaveLength(0)
  await restart()
  const enqueue = catalog.enqueue.bind(catalog)
  vi.spyOn(catalog, 'enqueue').mockImplementationOnce(async (...args) => {
    const admitted = await enqueue(...args)
    await db.close() // Simulate owner loss after durable input, before marking receipt processed.
    return admitted
  })
  await expect(feedback.tick()).rejects.toThrow(/closed/i)
  await restart()
  await feedback.tick()
  const accepted = await inputs('comment')
  expect(accepted).toHaveLength(1)
  expect(accepted[0].body).toContain('résumé')
  expect((await catalog.get(task.id)).phase).toBe('queued')
  const receipts = await db.transaction(async c => (await c.query('SELECT processed,semantic_key FROM app.webhook_receipts WHERE delivery=ANY($1)', [[id,alias]])).rows)
  expect(receipts).toHaveLength(2)
  expect(receipts.every(r => r.processed && r.semantic_key === accepted[0].request_id)).toBe(true)
})

it('requires a human reviewer with current write access to the installation and tracked PR', async () => {
  const data = comment(21)
  for (const invalid of [
    { ...data, issue: {number:numbers.pr} }, { ...data, installation:{id:18} },
    { ...data, sender: {...author,type:'Bot'}, comment: {...data.comment,user:{...author,type:'Bot'}} },
    { ...data, comment: {...data.comment,performed_via_github_app:{id:9}} },
    { ...data, sender:{...author,id:999} }, { ...data, issue:{number:123,pull_request:{}} },
    { ...data, action:'edited' },
  ]) await feedback.receive(signed('issue_comment', invalid))
  await feedback.tick()
  for (const [i, access] of ['read','triage','revoked'].entries()) {
    permission = access
    await feedback.receive(signed('issue_comment', comment(30+i)))
    await feedback.tick()
  }
  permission = 'write'
  prAuthor = author.id
  await feedback.receive(signed('issue_comment', comment(35)))
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(0)
  expect((await catalog.get(task.id)).phase).toBe('waiting')
})

it('retries a comment delivered between PR creation and local publication binding', async () => {
  await db.transaction(c => c.query("UPDATE app.tasks SET phase='publishing',pr_number=NULL,published_sha=NULL WHERE id=$1", [task.id]))
  await catalog.startOperation(task.id,0,'publish-response','publish',{proof:{commit:currentHead}})
  const id = randomUUID()
  await feedback.receive(signed('issue_comment', comment(39), id))
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(0)
  await restart()
  await db.transaction(async c => {
    await c.query("UPDATE app.tasks SET phase='waiting',pr_number=$2,published_sha=$3 WHERE id=$1", [task.id,numbers.pr,currentHead])
    await c.query("UPDATE app.operations SET settled=true WHERE task_id=$1 AND operation_id='publish-response'", [task.id])
    await c.query('UPDATE app.webhook_receipts SET available_at=now() WHERE delivery=$1', [id])
  })
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(1)
})

it('does not lose a receipt during a GitHub outage or run pending feedback after cancellation', async () => {
  const id = randomUUID()
  permission = 'outage'
  await feedback.receive(signed('issue_comment', comment(41), id))
  await feedback.tick()
  expect(await db.transaction(async c => (await c.query('SELECT processed,attempts FROM app.webhook_receipts WHERE delivery=$1', [id])).rows[0]))
    .toEqual({processed:false,attempts:1})
  permission = 'write'
  await catalog.control(task.id, 'cancel')
  await db.transaction(c => c.query('UPDATE app.webhook_receipts SET available_at=now() WHERE delivery=$1', [id]))
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(0)
  expect((await catalog.get(task.id)).phase).toBe('cancelling')
})

it('holds signed feedback through recovery and rechecks eligibility before admitting it once', async () => {
  await db.transaction(c => c.query("UPDATE app.tasks SET phase='attention' WHERE id=$1", [task.id]))
  const id = randomUUID(), alias = randomUUID(), ci = randomUUID()
  const run = runFixture(numbers.run)
  runs.set(run.id, run)
  for (const delivery of [id, alias]) await feedback.receive(signed('issue_comment', comment(42), delivery))
  await feedback.receive(signed('workflow_run', workflow(run.id), ci))
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(0)
  expect(await inputs('ci')).toHaveLength(0)
  expect(await catalog.get(task.id)).toMatchObject({phase: 'attention', ci_remaining: 3})
  await restart()
  await catalog.control(task.id, 'resume')
  await db.transaction(c => c.query('UPDATE app.webhook_receipts SET available_at=now() WHERE delivery=ANY($1)', [[id, alias, ci]]))
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(1)
  expect(await inputs('ci')).toHaveLength(1)
  expect((await catalog.get(task.id)).ci_remaining).toBe(2)
})

it('accepts a PR head and current merge ref, preserving the configured CI budget across new heads, simultaneous failures and restarts', async () => {
  async function deliver(run: ReturnType<typeof runFixture>) {
    runs.set(run.id, run)
    return feedback.receive(signed('workflow_run', workflow(run.id)))
  }
  await deliver(runFixture(numbers.run))
  await deliver(runFixture(numbers.run))
  await feedback.tick()
  const [first] = await inputs('ci')
  expect(first.body).toContain('failing name')
  expect(first.body).not.toMatch(/successful name|do not fetch/)
  expect((await catalog.get(task.id)).ci_remaining).toBe(2)
  await restart()
  currentHead = 'c'.repeat(40)
  await db.transaction(c => c.query("UPDATE app.tasks SET phase='waiting',published_sha=$2 WHERE id=$1", [task.id, currentHead]))
  await deliver({ ...runFixture(numbers.run+1), head_sha: mergeHead })
  await feedback.tick()
  expect((await inputs('ci')).some(i => i.body.includes(mergeHead))).toBe(true)
  await Promise.all([deliver(runFixture(numbers.run+2)), deliver(runFixture(numbers.run+3))])
  await Promise.all([feedback.tick(),feedback.tick()])
  expect(await inputs('ci')).toHaveLength(3)
  expect((await catalog.get(task.id)).ci_remaining).toBe(0)
})

it('ignores unproven associations, stale attempts or commits, forks, successes and unrelated workflows', async () => {
  const base = runFixture(50)
  const candidates = [
    { pull_requests: [] }, { head_sha: 'f'.repeat(40) }, { run_attempt: 2 }, { conclusion:'success' },
    { head_repository: {id:500,full_name:'fork/repo'} }, { path:'.github/workflows/alternate.yml' },
    { pull_requests:[{...base.pull_requests[0],head:{...base.pull_requests[0].head,sha:'d'.repeat(40)}}] },
    { event:'pull_request_target' },
  ]
  for (const [i,changes] of candidates.entries()) {
    const id = 50+i
    runs.set(id, {...base,id,...changes})
    await feedback.receive(signed('workflow_run', workflow(id)))
  }
  await feedback.tick()
  expect(await inputs('ci')).toHaveLength(0)
  expect((await catalog.get(task.id)).ci_remaining).toBe(3)
})

it.each([false,true])('prioritizes a closed PR over a queued comment and detects offline merge=%s', async (offline) => {
  const workspace = {kind:'native',id:'fixture'}
  await db.transaction(c => c.query('UPDATE app.tasks SET workspace=$2 WHERE id=$1', [task.id, workspace]))
  if (!offline) {
    await feedback.receive(signed('issue_comment', comment(71)))
    await feedback.receive(signed('pull_request', {...envelope(), action:'closed', number:numbers.pr}))
  } else await restart()
  closed = true; merged = offline
  await feedback.tick()
  expect(await inputs('comment')).toHaveLength(0)
  expect(await catalog.get(task.id)).toMatchObject({phase:'completed', reason: offline ? 'Pull request merged' : 'Pull request closed', workspace})
  await expect(catalog.enqueue(task.id, randomUUID(), 'late message', 'message')).rejects.toThrow()
})
