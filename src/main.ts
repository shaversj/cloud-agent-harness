import { serve } from '@hono/node-server'
import { configuration } from './config.ts'
import { GitHubApp, ApiError } from './github/app.ts'
import { matchingPull, publish, seedBundle } from './github/publish.ts'
import { Feedback } from './github/feedback.ts'
import { createApp } from './http/tasks.ts'
import { Workspaces } from './runtime/recovery.ts'
import { configuredModels, listModels } from './runtime/session.ts'
import { Catalog } from './store/catalog.ts'
import type { Task } from './store/catalog.ts'
import { Database } from './store/db.ts'
import { Scheduler } from './tasks/scheduler.ts'
import { OpenSandboxWorkspace } from './workspaces/opensandbox.ts'

const config = await configuration()
const db = await Database.open(config.database)
const catalog = new Catalog(db)
const github = new GitHubApp(config.appId, config.keyPath)
const models = configuredModels()
const repositories = new Map(config.repos.map((r) => [r.slug, r]))
const repository = (task: Task) => {
  const repo = repositories.get(task.repository)
  if (!repo) throw new Error('Task repository is no longer configured')
  return repo
}
const remote = new OpenSandboxWorkspace(
  { ...config.remote, dependencyHosts: config.dependencyHosts },
  catalog,
)
const workspaces = new Workspaces(
  catalog,
  config.data,
  async (task) => {
    const repo = repository(task)
    return seedBundle(repo, task.base_sha, await github.token(repo))
  },
  remote,
)
const feedback = new Feedback(catalog, github, config.repos, config.webhook)
const scheduler = new Scheduler({
  catalog,
  models,
  workspaces,
  repository,
  concurrency: config.concurrency,
  scope: (task) => task.owner_name !== 'local',
  feedback: () => feedback.tick(),
  publish: (task, proof, bytes, active) => publish(github, repository(task), task, proof, bytes, active),
  observePublication: async (task) => {
    const repo = repository(task),
      token = await github.token(repo)
    return {
      head: await github.head(repo, task.branch, token),
      pr: await matchingPull(github, repo, task, token),
    }
  },
})
const app = createApp({
  catalog,
  users: config.users,
  repositories: config.repos,
  ttlMs: config.ttlMs,
  ciLimit: config.ciLimit,
  models: () => listModels(models),
  base: async (repo) => {
    const sha = await github.head(repo, repo.baseBranch, await github.token(repo))
    if (!sha) throw new Error('Base branch is missing')
    return sha
  },
  details: (task, before) => scheduler.details(task, before),
  webhook: (req) => feedback.receive(req),
})
const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' })
let shuttingDown = false
async function stop() {
  if (shuttingDown) return
  shuttingDown = true
  server.close()
  try {
    await scheduler.stop()
  } finally {
    await db.close()
  }
}
db.signal.addEventListener(
  'abort',
  () => {
    if (!shuttingDown) {
      console.error('PostgreSQL ownership lost. Exiting before further dispatch.')
      process.exit(1)
    }
  },
  { once: true },
)
process.once('SIGINT', () => {
  void stop()
})
process.once('SIGTERM', () => {
  void stop()
})
try {
  await scheduler.run()
} catch (error) {
  console.error('Coordinator failed:', error instanceof ApiError ? error.status : String(error))
  process.exitCode = 1
  await stop()
}
