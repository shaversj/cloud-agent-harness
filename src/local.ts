import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Workspaces } from './runtime/recovery.ts'
import { configuredModels, DEFAULT_MODEL } from './runtime/session.ts'
import { Catalog } from './store/catalog.ts'
import { Database } from './store/db.ts'
import { Scheduler } from './tasks/scheduler.ts'

const git = promisify(execFile)
export async function bundleLocal(checkout: string, base: string) {
  const dir = await mkdtemp(join(tmpdir(), 'local-seed-'))
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    const options = { env, maxBuffer: 2 * 1024 * 1024 }
    await git(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        'clone',
        '--bare',
        '--no-local',
        '--',
        checkout,
        join(dir, 'repo'),
      ],
      options,
    )
    await git('git', ['-C', join(dir, 'repo'), 'update-ref', '--no-deref', 'HEAD', base], options)
    const file = join(dir, 'seed.bundle')
    await git('git', ['-C', join(dir, 'repo'), 'bundle', 'create', file, 'HEAD'], options)
    return await readFile(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
async function main() {
  const [action, first, ...rest] = process.argv.slice(2)
  if (!process.env.DATABASE_URL || !['run', 'resume', 'restore'].includes(action) || !first)
    throw new Error(
      'Use DATABASE_URL with: npm run local -- run CHECKOUT "instruction" | resume TASK_ID [operation-id disposition] | restore TASK_ID NEW_DIRECTORY',
    )
  const db = await Database.open(process.env.DATABASE_URL)
  try {
    const catalog = new Catalog(db)
    const data = resolve(process.env.HARNESS_DATA_DIR ?? '.data')
    const workspaces = new Workspaces(catalog, data, (task) =>
      bundleLocal(task.repository, task.base_sha),
    )
    let id = first
    if (action === 'run') {
      const checkout = await realpath(first)
      if (!rest.join(' ').trim()) throw new Error('Provide an instruction')
      const base = (await git('git', ['-C', checkout, 'rev-parse', 'HEAD'])).stdout.trim()
      const task = await catalog.create({
        owner: 'local',
        key: randomUUID(),
        repo: checkout,
        base,
        model: process.env.HARNESS_MODEL ?? DEFAULT_MODEL.provider + '/' + DEFAULT_MODEL.modelId,
        prompt: rest.join(' '),
        ttlMs: 3600000,
        ciLimit: 0,
      })
      id = task.id
      console.info('Task ' + id)
    } else {
      const task = await catalog.get(id)
      if (!task || task.owner_name !== 'local') throw new Error('Local task missing')
      if (action === 'restore') {
        if (!rest[0] || task.checkpoint?.kind !== 'local')
          throw new Error('Supply an empty destination path for a verified local checkpoint')
        await workspaces.archives.restore(task.checkpoint.reference, resolve(rest[0]))
        return
      }
      if (task.phase === 'attention' || task.phase === 'cancelled')
        await catalog.control(
          id,
          'resume',
          rest[0] ? { operationId: rest[0], disposition: rest.slice(1).join(' ') } : undefined,
        )
    }
    const scheduler = new Scheduler({
      catalog,
      workspaces,
      models: configuredModels(),
      concurrency: 1,
      scope: (t) => t.id === id && t.owner_name === 'local',
      repository: (task) => ({
        slug: 'local',
        baseBranch: 'HEAD',
        installationId: 0,
        verify: process.env.HARNESS_VERIFY ?? 'git diff --check ' + task.base_sha + ' HEAD',
        workflows: [],
      }),
    })
    while (true) {
      await scheduler.tick()
      const task = await catalog.get(id)
      if (['attention', 'cancelled', 'completed'].includes(task.phase) && !scheduler.active.size) {
        console.info(
          JSON.stringify({
            id,
            phase: task.phase,
            checkpoint: task.checkpoint,
            verification: task.verification,
            reason: task.reason,
            operation: task.reason_operation,
          }),
        )
        if (task.phase !== 'completed') process.exitCode = 1
        break
      }
      await sleep(300)
    }
  } finally {
    await db.close()
  }
}
if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href)
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
