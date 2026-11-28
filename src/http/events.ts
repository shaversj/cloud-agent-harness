import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { AppEnv } from './auth.ts'

export function taskEvents(c:Context<AppEnv>, initial:unknown, refresh:()=>Promise<unknown>) {
  c.header('X-Accel-Buffering','no')
  return streamSSE(c, async stream => {
    const controller = new AbortController()
    const abort = () => { controller.abort(); stream.abort() }
    c.req.raw.signal.addEventListener('abort', abort, {once:true})
    stream.onAbort(() => controller.abort())
    if (c.req.raw.signal.aborted) abort()
    let previous:string|undefined
    let heartbeat = 0
    let snapshot = initial
    try {
      while (!controller.signal.aborted) {
        const data = JSON.stringify(snapshot)
        const event = data !== previous ? 'snapshot' : Date.now() - heartbeat >= 15_000 ? 'heartbeat' : null
        if (event) {
          // An abandoned reader must release its pending write even without a TCP close.
          const timeout = setTimeout(abort, 10_000)
          try {
            await stream.writeSSE({event, data:event === 'snapshot' ? data : '{}'})
          } finally {
            clearTimeout(timeout)
          }
          previous = data
          heartbeat = Date.now()
        }
        await delay(2_000, undefined, {signal:controller.signal})
        snapshot = await refresh()
      }
    } catch {
      // Cancellation ends only this viewer. A read failure closes the stream so
      // EventSource reconnects through the normal authorization and snapshot path.
    } finally {
      c.req.raw.signal.removeEventListener('abort', abort)
      controller.abort()
    }
  })
}
