import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Repository } from './app.ts'
import type { Catalog } from '../store/catalog.ts'

type Envelope = { slug: string; installation: number; repoId: number }
export type Notice = Envelope & (
  | { kind: 'comment'; pr: number; author: string; userId: number; text: string; comment: number }
  | { kind: 'ci'; run: number; attempt: number }
  | { kind: 'close'; pr: number }
)

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function id(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function notice(event: string, value: unknown, repos: readonly Repository[]): Notice | undefined {
  const body = object(value), repository = object(body.repository), installation = object(body.installation).id
  const slug = repository.full_name, repoId = repository.id
  if (typeof slug !== 'string' || !id(repoId) || !id(installation)) return
  const repo = repos.find(r => r.slug.toLowerCase() === slug.toLowerCase() && r.installationId === installation)
  if (!repo) return
  const envelope = { slug: repo.slug, installation, repoId }
  if (event === 'issue_comment' && body.action === 'created') {
    const issue = object(body.issue), comment = object(body.comment), sender = object(body.sender), author = object(comment.user)
    if (!issue.pull_request || !id(issue.number) || !id(comment.id) || !id(author.id) || sender.id !== author.id
      || author.type !== 'User' || sender.type !== 'User' || comment.performed_via_github_app
      || typeof author.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(author.login)
      || typeof comment.body !== 'string' || !comment.body.trim()) return
    // PostgreSQL jsonb cannot encode NUL or unmatched UTF-16 surrogates.
    const text = comment.body.slice(0, 16384).replaceAll('\u0000', '').toWellFormed()
    return { ...envelope, kind: 'comment', pr: issue.number, author: author.login, userId: author.id, text, comment: comment.id }
  }
  if (event === 'workflow_run' && body.action === 'completed') {
    const run = object(body.workflow_run)
    if (run.status !== 'completed' || !['failure','timed_out'].includes(String(run.conclusion)) || !id(run.id) || !id(run.run_attempt)) return
    return { ...envelope, kind: 'ci', run: run.id, attempt: run.run_attempt }
  }
  if (event === 'pull_request' && body.action === 'closed' && id(body.number)) {
    return { ...envelope, kind: 'close', pr: body.number }
  }
}

const maxBytes = 1024 * 1024
export async function receiveWebhook(request: Request, secret: string, catalog: Catalog, repos: readonly Repository[]): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  if (!secret) return new Response(null, { status: 503 })
  const signature = request.headers.get('x-hub-signature-256')
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return new Response(null, { status: 401 })
  const delivery = request.headers.get('x-github-delivery'), event = request.headers.get('x-github-event')
  if (!delivery || !/^[a-zA-Z0-9-]{1,128}$/.test(delivery) || !event || !/^[a-z_]{1,64}$/.test(event)) return new Response(null, { status: 400 })
  if (Number(request.headers.get('content-length')) > maxBytes) return new Response(null, { status: 413 })
  const reader = request.body?.getReader()
  if (!reader) return new Response(null, { status: 400 })
  const hmac = createHmac('sha256', secret)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        return new Response(null, { status: 413 })
      }
      chunks.push(part.value)
      hmac.update(part.value)
    }
  } finally { reader.releaseLock() }
  if (!timingSafeEqual(hmac.digest(), Buffer.from(signature.slice(7), 'hex'))) return new Response(null, { status: 401 })
  let payload: unknown
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  catch { return new Response(null, { status: 400 }) }

  const action = notice(event, payload, repos)
  let key: string | null = null
  if (action) {
    const prefix = 'github:' + action.installation + ':' + action.repoId + ':'
    if (action.kind === 'comment') key = prefix + 'comment:' + action.comment
    if (action.kind === 'ci') key = prefix + 'run:' + action.run + ':' + action.attempt
    if (action.kind === 'close') key = prefix + 'close:' + action.pr + ':' + delivery
  }
  // This process owns the database and serializes transactions, including simultaneous redeliveries.
  await catalog.db.transaction(c => c.query(`INSERT INTO app.webhook_receipts (delivery,event,semantic_key,payload,processed)
    SELECT $1,$2,$3,$4,$3::text IS NULL OR EXISTS(SELECT 1 FROM app.webhook_receipts WHERE semantic_key=$3)
    ON CONFLICT(delivery) DO NOTHING`, [delivery, event, key, action ?? {}]))
  return new Response(null, { status: 202 })
}
