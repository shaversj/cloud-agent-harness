import { randomUUID } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { expect, it } from 'vitest'

import { schedulerFixture } from './scheduler-fixture.ts'

it('honors capacity after restart, drains cancellation and deadline, and resumes only explicit work', async () => {
  const f = await schedulerFixture(2)
  const key = randomUUID()
  const first = await f.submit('Hold a shell command', key)
  expect(await f.submit('Hold a shell command', key)).toBe(first)
  const second = await f.submit('Wait for the deadline')
  const third = await f.submit('Finish while the first two are idle')
  await f.restart()

  let deadlineStarted = false
  let deadlineAborted = false
  let resumed = false
  const answer: FauxResponseFactory = async (context, options) => {
    if (!resumed) {
      const input = JSON.stringify(context.messages)
      if (input.includes('Hold a shell command')) {
        return fauxAssistantMessage(
          fauxToolCall('bash', { command: 'echo running > in-flight && exec sleep 30' }),
          { stopReason: 'toolUse' },
        )
      }
      if (input.includes('Wait for the deadline')) {
        deadlineStarted = true
        try {
          await delay(30_000, undefined, { signal: options?.signal })
        } finally {
          deadlineAborted = options?.signal?.aborted === true
        }
      }
    }
    return fauxAssistantMessage('Finished')
  }
  f.model.setResponses(Array.from({ length: 10 }, () => answer))
  await f.until('Both workers reached their interruptible operations', async () => {
    const task = await f.catalog.get(first)
    return (
      !!task.workspace &&
      deadlineStarted &&
      (await readFile(join(task.workspace.id, 'in-flight'), 'utf8').catch(() => '')) === 'running\n'
    )
  })
  const before = await Promise.all([first, second].map((id) => f.catalog.get(id)))
  expect(before.map((t) => t.phase)).toEqual(['running', 'running'])
  expect(f.scheduler.active.size).toBe(2)
  expect(await f.catalog.get(third)).toMatchObject({ phase: 'queued', generation: 0, workspace: null })
  const steerKey = randomUUID()
  expect(
    (
      await f.post(
        '/api/tasks/' + first + '/messages',
        { instruction: 'Inspect the shell output' },
        steerKey,
      )
    ).status,
  ).toBe(202)
  await f.scheduler.tick()
  expect((await f.submissions(first)).find((s) => s.requestId === 'web:' + steerKey)?.status).toBe(
    'queued',
  )
  await f.disconnectViewer(first)
  await f.disconnectViewer(second)
  expect(
    (await f.post('/api/tasks/' + first + '/messages', { instruction: 'Obsolete instruction' })).status,
  ).toBe(202)
  const pendingShell = (await f.catalog.pending(first)).find((op) => op.kind === 'bash')!
  expect(pendingShell).toBeDefined()

  expect((await f.post('/api/tasks/' + first + '/cancel')).status).toBe(202)
  expect(await f.catalog.get(first)).toMatchObject({
    phase: 'cancelling',
    workspace: before[0].workspace,
  })
  // Expire the persisted deadline after confirming that Pi is running, regardless of machine speed.
  await f.db.transaction((c) =>
    c.query('UPDATE app.tasks SET deadline=clock_timestamp() WHERE id=$1', [second]),
  )
  await f.until('Both cancelled workspaces cleared and the queued task completed', async () => {
    const tasks = await Promise.all([first, second, third].map((id) => f.catalog.get(id)))
    return (
      ['cancelled', 'cancelled', 'completed'].every(
        (phase, i) => tasks[i].phase === phase && !tasks[i].workspace,
      ) && f.scheduler.active.size === 0
    )
  })
  expect(deadlineAborted).toBe(true)
  for (const task of before)
    await expect(access(task.workspace!.id)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await f.catalog.inputs(first)).toEqual([])
  expect((await f.submissions(first)).find((s) => s.requestId === 'web:' + steerKey)?.status).toBe(
    'unanswered',
  )
  expect((await f.submissions(second)).map((s) => s.status)).toEqual(['unanswered'])
  const callsBeforeRestart = f.model.state.callCount
  await f.restart()
  await f.scheduler.tick()
  expect(f.scheduler.active.size).toBe(0)
  expect(f.model.state.callCount).toBe(callsBeforeRestart)
  expect(await f.catalog.get(first)).toMatchObject({
    phase: 'cancelled',
    reason_operation: pendingShell.operation_id,
    generation: 1,
  })
  expect(await f.catalog.get(second)).toMatchObject({ phase: 'cancelled', generation: 1 })
  const resumeFirst = '/api/tasks/' + first + '/resume'
  const disposition = 'The temporary marker was confined to the discarded checkout. Continue.'
  expect((await f.post(resumeFirst)).status).toBe(409)
  expect((await f.post(resumeFirst, { operationId: 'old-shell', disposition })).status).toBe(409)
  expect(await f.catalog.get(first)).toMatchObject({
    phase: 'cancelled',
    reason_operation: pendingShell.operation_id,
  })
  resumed = true
  expect(
    (await f.post(resumeFirst, { operationId: pendingShell.operation_id, disposition })).status,
  ).toBe(202)
  expect((await f.post('/api/tasks/' + second + '/resume')).status).toBe(202)
  expect((await f.catalog.get(second)).deadline.getTime()).toBeGreaterThan(Date.now())
  await f.until('Both explicitly resumed tasks completed', async () => {
    const tasks = await Promise.all([first, second].map((id) => f.catalog.get(id)))
    return tasks.every((task) => task.phase === 'completed' && task.generation === 2 && !task.workspace)
  })
  const entries = (await f.scheduler.details(await f.catalog.get(first))).entries
  expect(entries.filter((e) => e.kind === 'pi.user').map((e) => e.text)).toEqual([
    'Hold a shell command',
    disposition,
  ])
  expect((await f.submissions(second)).map((s) => [s.type, s.status])).toEqual([
    ['input', 'unanswered'],
    ['continue', 'done'],
  ])
}, 90_000)

it('releases the only slot after failed verification and again after a corrupt restore', async () => {
  const f = await schedulerFixture(1)
  const failed = await f.submit('Empty the checked file')
  const afterVerify = await f.submit('Keep the original file')
  f.model.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'answer', content: '' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('Removed the content'),
    fauxAssistantMessage('Kept the content'),
    fauxAssistantMessage('Another task completed'),
  ])
  await f.until(
    'Verification failed and the next task completed',
    async () =>
      (await f.catalog.get(failed)).phase === 'attention' &&
      (await f.catalog.get(afterVerify)).phase === 'completed' &&
      !f.scheduler.active.size,
  )
  const failure = await f.catalog.get(failed)
  expect(failure.verification).toMatchObject({ command: 'test -s answer', exitCode: 1 })
  expect(failure.reason).toMatch(/verification exited 1/i)
  expect((await f.catalog.get(afterVerify)).verification?.exitCode).toBe(0)

  await writeFile(join(f.dir, 'archives', failure.checkpoint!.reference), 'corrupt fixture archive')
  const modelCalls = f.model.state.callCount
  expect((await f.post('/api/tasks/' + failed + '/resume')).status).toBe(202)
  const afterRestore = await f.submit('Finish after another task fails to restore')
  await f.until(
    'Restore failed and the next task completed',
    async () =>
      (await f.catalog.get(failed)).phase === 'attention' &&
      (await f.catalog.get(afterRestore)).phase === 'completed' &&
      !f.scheduler.active.size,
  )
  expect(await f.catalog.get(failed)).toMatchObject({
    generation: 2,
    reason: 'Archive digest mismatch',
    checkpoint: failure.checkpoint,
  })
  expect((await f.catalog.get(afterRestore)).verification?.exitCode).toBe(0)
  expect(f.model.state.callCount).toBe(modelCalls + 1)
}, 60_000)

it('preserves the accepted input when model credentials disappear before dispatch', async () => {
  const f = await schedulerFixture(1)
  const id = await f.submit('Use the chosen model')
  f.models.setProvider({
    ...f.model.provider,
    auth: { apiKey: { name: 'Fixture', resolve: async () => undefined } },
  })
  await f.until(
    'The unavailable model requires attention',
    async () => (await f.catalog.get(id)).phase === 'attention' && !f.scheduler.active.size,
  )
  expect((await f.catalog.get(id)).reason).toContain('Model unavailable: fixture/coding')
  expect(f.model.state.callCount).toBe(0)
  expect((await f.catalog.inputs(id)).map((input) => input.body)).toEqual(['Use the chosen model'])
  f.models.setProvider(f.model.provider)
  f.model.setResponses([fauxAssistantMessage('Finished with the restored credential')])
  await f.scheduler.tick()
  expect((await f.catalog.get(id)).phase).toBe('attention')
  expect((await f.post('/api/tasks/' + id + '/resume')).status).toBe(202)
  await f.until(
    'The restored credential serves the pending input',
    async () => (await f.catalog.get(id)).phase === 'completed' && !f.scheduler.active.size,
  )
  expect((await f.submissions(id)).map((s) => [s.type, s.status])).toEqual([['input', 'done']])
  expect(f.model.state.callCount).toBe(1)
}, 45_000)
