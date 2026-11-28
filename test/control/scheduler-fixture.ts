import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { expect, onTestFinished } from 'vitest'

import { createApp } from '../../src/http/tasks.ts'
import { bundleLocal } from '../../src/local.ts'
import { Workspaces } from '../../src/runtime/recovery.ts'
import { listModels } from '../../src/runtime/session.ts'
import { Catalog } from '../../src/store/catalog.ts'
import { Database } from '../../src/store/db.ts'
import { readTaskStorage } from '../../src/store/pi-postgres.ts'
import { Scheduler } from '../../src/tasks/scheduler.ts'

export async function schedulerFixture(concurrency: number) {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-control-'))
  const source = join(dir, 'source')
  const user = { name: randomUUID(), password: randomUUID(), repositories: ['fixture/repo'] }
  const repo = {
    slug: 'fixture/repo',
    installationId: 1,
    baseBranch: 'main',
    verify: 'test -s answer',
    workflows: [],
  }
  const headers = {
    Authorization: 'Basic ' + Buffer.from(user.name + ':' + user.password).toString('base64'),
    'Content-Type': 'application/json',
    'X-Requested-With': 'cloud-agent-harness',
  }
  const models = createModels()
  const model = fauxProvider({ provider: 'fixture', models: [{ id: 'coding' }] })
  models.setProvider(model.provider)

  let db: Database
  let scheduler: Scheduler
  onTestFinished(async () => {
    try {
      await scheduler?.stop()
    } finally {
      await db?.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
  await mkdir(source)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { encoding: 'utf8' },
    ).trim()
  git('init', '-q', '-b', 'main')
  await writeFile(join(source, 'answer'), 'original\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const bundle = await bundleLocal(source, base)

  async function openOwner() {
    db = await Database.open(process.env.DATABASE_URL!)
    const catalog = new Catalog(db)
    const workspaces = new Workspaces(catalog, dir, async () => bundle)
    scheduler = new Scheduler({
      catalog,
      models,
      workspaces,
      repository: () => repo,
      concurrency,
      scope: (t) => t.owner_name === user.name,
    })
    const app = createApp({
      catalog,
      users: [user],
      repositories: [repo],
      ttlMs: 120_000,
      ciLimit: 2,
      models: () => listModels(models),
      base: async () => base,
      details: (task, before) => scheduler.details(task, before),
      webhook: async () => new Response(null, { status: 404 }),
    })
    return { catalog, app }
  }
  let owner = await openOwner()
  const post = (path: string, body: object = {}, key = randomUUID()) =>
    owner.app.request(path, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': key },
      body: JSON.stringify(body),
    })

  return {
    get db() {
      return db
    },
    get catalog() {
      return owner.catalog
    },
    get scheduler() {
      return scheduler
    },
    dir,
    model,
    models,
    post,
    async submit(instruction: string, key = randomUUID()): Promise<string> {
      const response = await post(
        '/api/tasks',
        { repository: repo.slug, model: 'fixture/coding', instruction },
        key,
      )
      expect(response.status).toBe(202)
      return (await response.json()).task.id
    },
    async restart() {
      await scheduler.stop()
      await db.close()
      owner = await openOwner()
    },
    async disconnectViewer(id: string) {
      const controller = new AbortController()
      const response = await owner.app.request('/api/tasks/' + id + '/events', {
        headers,
        signal: controller.signal,
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: snapshot')
      } finally {
        controller.abort()
        await reader.cancel()
      }
    },
    async submissions(id: string) {
      const store = await readTaskStorage(db, id)
      return (
        await store.scanSubmissions(
          { conversationId: ROOT_CONVERSATION_ID },
          20,
          undefined,
          BACKGROUND_CONTEXT,
        )
      ).items
    },
    async until(description: string, ready: () => Promise<boolean>) {
      const deadline = Date.now() + 25_000
      do {
        await scheduler.tick()
        expect(scheduler.active.size).toBeLessThanOrEqual(concurrency)
        if (await ready()) return
        await delay(20)
      } while (Date.now() < deadline)
      const tasks = (await owner.catalog.list(user.name)).map(({ id, phase, reason }) => ({
        id,
        phase,
        reason,
      }))
      throw new Error(description + ': ' + JSON.stringify(tasks))
    },
  }
}
