import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { expect, it, vi } from 'vitest'
import * as journal from '../../src/store/pi-postgres.ts'
import { schedulerFixture } from './scheduler-fixture.ts'

it('shares an idle transcript across viewers and refreshes it after a durable turn', async () => {
  const f = await schedulerFixture(1)
  const id = await f.submit('Answer the question')
  const task = await f.catalog.get(id)
  const reads = vi.spyOn(journal, 'readTaskStorage')
  try {
    const empty = await Promise.all([f.scheduler.details(task), f.scheduler.details(task)])
    expect(empty[0].entries).toEqual([])
    expect(empty[1]).toEqual(empty[0])
    expect(reads).toHaveBeenCalledTimes(1)

    f.model.setResponses([
      fauxAssistantMessage(fauxToolCall('read', { path: 'answer' }, { id: 'read-answer' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('A durable answer'),
    ])
    await f.until('Turn finished', async () => (await f.catalog.get(id)).phase === 'completed' && !f.scheduler.active.size)
    const done = await f.catalog.get(id)
    const views = await Promise.all([f.scheduler.details(done), f.scheduler.details(done)])
    expect(views[0].entries.map(entry => entry.text)).toContain('A durable answer')
    expect(views[0].entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCalls: [{ id: 'read-answer', name: 'read' }] }),
      expect.objectContaining({ toolResult: { id: 'read-answer', name: 'read', failed: false }, text: expect.stringContaining('original') }),
    ]))
    expect(views[1]).toEqual(views[0])
    expect(await f.scheduler.details(done)).toEqual(views[0])
    expect(reads).toHaveBeenCalledTimes(2)
  } finally {
    reads.mockRestore()
  }
})
