import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { Workspaces } from '../../src/runtime/recovery.ts'
import { OpenSandboxWorkspace } from '../../src/workspaces/opensandbox.ts'
import { schedulerFixture } from '../control/scheduler-fixture.ts'

async function fixture() {
  const f = await schedulerFixture(1)
  const id = await f.submit('Hold the workspace')
  const task = (await f.catalog.claim(id))!
  function installProvider() {
    const remote = new OpenSandboxWorkspace({
      apiKey: 'fixture', image: 'sha256:' + '0'.repeat(64), url: 'http://localhost', ttlSeconds: 60,
    }, f.catalog)
    f.scheduler.services.workspaces = new Workspaces(f.catalog, f.dir, async () => Buffer.alloc(0), remote)
    return remote
  }
  return { f, task, installProvider }
}

it('cancels after the provision intent commits and before the create can be sent', async () => {
  const { f, task, installProvider } = await fixture()
  const remote = installProvider()
  const create = vi.spyOn(remote, 'provision')
  const annotate = vi.spyOn(f.catalog, 'annotate').mockRejectedValueOnce(new Error('owner lost'))
  await expect(f.scheduler.services.workspaces.prepare(task)).rejects.toThrow('owner lost')
  annotate.mockRestore()
  expect(create).not.toHaveBeenCalled()
  expect(await f.catalog.pending(task.id)).toMatchObject([{data: {dispatch: 'prepared'}}])

  await f.catalog.control(task.id, 'cancel')
  await f.restart()
  const lookup = vi.spyOn(installProvider(), 'reconcileProvision')
  await f.scheduler.tick()
  expect((await f.catalog.get(task.id)).phase).toBe('cancelled')
  expect(await f.catalog.pending(task.id)).toEqual([])
  expect(lookup).not.toHaveBeenCalled()
})

it('finds a late create and confirms deletion by its recorded ID after losing the delete response', async () => {
  const { f, task, installProvider } = await fixture()
  const remote = installProvider()
  const create = vi.spyOn(remote, 'provision').mockRejectedValue(new Error('create response lost'))
  await expect(f.scheduler.services.workspaces.prepare(task)).rejects.toThrow('create response lost')
  const [op] = await f.catalog.pending(task.id)
  expect(op.data.dispatch).toBe('sent')
  expect(op.data.reconcileUntil).toBeGreaterThan(Date.now())
  const lookup = vi.spyOn(remote, 'reconcileProvision').mockResolvedValue(null)
  // Without confirmation, ordinary recovery keeps the old generation fenced.
  await f.scheduler.tick()
  expect((await f.catalog.get(task.id)).phase).toBe('attention')
  await f.catalog.control(task.id, 'cancel')
  await f.scheduler.tick()
  expect((await f.catalog.get(task.id)).phase).toBe('cancelling')

  const retry = () => f.db.transaction(c => c.query('UPDATE app.cleanup_failures SET retry_after=now() WHERE task_id=$1', [task.id]))
  lookup.mockResolvedValue({id: 'late-create'} as NonNullable<Awaited<ReturnType<typeof remote.reconcileProvision>>>)
  const destroy = vi.spyOn(remote, 'destroy').mockRejectedValue(new Error('delete response lost'))
  await retry()
  await f.scheduler.tick()
  expect(destroy).toHaveBeenCalledWith('late-create')
  expect((await f.catalog.pending(task.id))[0].data.deletingId).toBe('late-create')
  expect(create).toHaveBeenCalledTimes(1)

  await f.restart()
  const replacement = installProvider()
  const relist = vi.spyOn(replacement, 'reconcileProvision')
  const confirmAbsent = vi.spyOn(replacement, 'destroy').mockResolvedValue(undefined)
  await retry()
  await f.scheduler.tick()
  expect(confirmAbsent).toHaveBeenCalledWith('late-create')
  expect(relist).not.toHaveBeenCalled()
  expect((await f.catalog.get(task.id)).phase).toBe('cancelled')
  expect(await f.catalog.pending(task.id)).toEqual([])
})

it('bounds cancellation of legacy provision attempts and requires a successful final lookup', async () => {
  const { f, task, installProvider } = await fixture()
  const remote = installProvider()
  const attempt = randomUUID()
  await f.catalog.startOperation(task.id, task.generation, attempt, 'provision', {
    identity: {taskId: task.id, generation: task.generation, attempt},
  })
  await f.catalog.control(task.id, 'cancel')
  const lookup = vi.spyOn(remote, 'reconcileProvision').mockResolvedValue(null)
  await f.scheduler.tick()
  const [op] = await f.catalog.pending(task.id)
  expect(op.data.reconcileUntil).toBeGreaterThan(Date.now())
  await f.catalog.annotate(task.id, task.generation, attempt, {reconcileUntil: Date.now() - 1})
  const retry = () => f.db.transaction(c => c.query('UPDATE app.cleanup_failures SET retry_after=now() WHERE task_id=$1', [task.id]))
  lookup.mockRejectedValueOnce(new Error('provider unavailable'))
  await retry()
  await f.scheduler.tick()
  expect((await f.catalog.get(task.id)).phase).toBe('cancelling')
  await retry()
  await f.scheduler.tick()
  expect((await f.catalog.get(task.id)).phase).toBe('cancelled')
  expect(await f.catalog.pending(task.id)).toEqual([])
})
