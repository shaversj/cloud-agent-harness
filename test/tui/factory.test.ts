import { once } from 'node:events'
import { serve } from '@hono/node-server'
import type { Terminal } from '@earendil-works/pi-tui'
import { expect, it, vi } from 'vitest'
import { runFactoryTerminal, serviceOrigin } from '../../src/tui.ts'
import { launchFixture } from '../web/fixture.ts'

it('only sends credentials to a service origin over TLS or loopback', () => {
  expect(serviceOrigin('https://agent.example/')).toBe('https://agent.example')
  expect(serviceOrigin('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
  for (const url of ['http://agent.example','https://u:p@agent.example','https://agent.example/path'])
    expect(()=>serviceOrigin(url)).toThrow()
})

it('uses a Pi terminal to add work, dispatch it and steer the same persisted task', async () => {
  const f = await launchFixture()
  const server = serve({fetch:f.app.fetch,port:0,hostname:'127.0.0.1'})
  if (!server.listening) await once(server,'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a local fixture port')
  let send = (_: string) => {}
  let output = ''
  const noop = () => {}
  const terminal: Terminal = {
    columns:100, rows:35, kittyProtocolActive:false, start: handler => {send = handler}, stop:noop,
    write: text => {output += text}, drainInput:async()=>{}, moveBy:noop, hideCursor:noop, showCursor:noop,
    clearLine:noop, clearFromCursor:noop, clearScreen:noop, setTitle:noop, setProgress:noop, setProgramStatus:noop,
  }
  const visible = async (label: string) => {
    await vi.waitFor(()=>expect(output).toContain(label),{timeout:4000})
    output = ''
  }
  f.entries.push({id:1,kind:'user',text:'First recorded instruction'}, {id:2,kind:'tool',text:'Edited the checkout'}, {id:3,kind:'assistant',text:'Updated greeting and test'})
  const done = runFactoryTerminal(terminal, 'http://127.0.0.1:'+address.port, f.user.name)
  try {
    await visible('Password')
    for (const ch of f.user.password) send(ch)
    expect(output).not.toContain(f.user.password)
    send('\r')
    await visible('New work item')
    send('\r')
    await visible('Choose a repository')
    send('\r')
    await visible('Title (up to 160')
    for (const ch of 'Terminal factory task') send(ch)
    send('\r')
    await visible('Instruction shared')
    for (const ch of 'Change the greeting') send(ch)
    send('\r')
    await visible('Added to backlog')
    send('\x1b[B'); send('\x1b[B'); send('\r')
    await visible('Claim and run')
    send('\r')
    await visible('Send follow-up')
    send('\r')
    await visible('Message for this conversation')
    for (const ch of 'Include a test') send(ch)
    send('\r')
    await visible('Instruction queued.')
    send('\x1b[B'); send('\x1b[B'); send('\r')
    await visible('E earlier activity')
    send('e')
    await visible('First recorded instruction')
    const [task] = await f.catalog.list(f.user.name)
    expect((await f.catalog.inputs(task.id)).map(e=>e.body)).toEqual(['Change the greeting','Include a test'])
  } finally {
    send('\x03')
    await done
    await new Promise<void>((resolve,reject)=>server.close(e=>e ? reject(e) : resolve()))
    await f.db.close()
  }
},20000)
