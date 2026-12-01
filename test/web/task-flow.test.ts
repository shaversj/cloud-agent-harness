import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { chromium } from 'playwright-core'
import type { Browser, Page } from 'playwright-core'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { launchFixture } from './fixture.ts'

let f:Awaited<ReturnType<typeof launchFixture>>
let server:ReturnType<typeof serve>
let browser:Browser
let origin:string
beforeAll(async()=>{
  f = await launchFixture()
  server = serve({fetch:f.app.fetch,port:0,hostname:'127.0.0.1'})
  if (!server.listening) await once(server,'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No local fixture port')
  origin = 'http://127.0.0.1:'+address.port
  const path = [process.env.CHROME_BIN,chromium.executablePath(),'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'].find(p=>p && existsSync(p))
  if (!path) throw new Error('Install Chromium or set CHROME_BIN to run browser tests')
  browser = await chromium.launch({headless:true,executablePath:path})
})
afterAll(async()=>{
  await browser?.close()
  if (server) await new Promise<void>((resolve,reject)=>server.close(e=>e ? reject(e) : resolve()))
  await f?.db.close()
})

async function tabTo(page:Page,selector:string) {
  for (let n=0;n<35;n++) {
    if (await page.locator(selector).evaluate(e=>document.activeElement === e)) return
    await page.keyboard.press('Tab')
  }
  throw new Error('Could not reach '+selector+' with keyboard')
}

it.each([{width:1280,height:850},{width:390,height:844}])('submits, reopens, pages and steers using keyboard controls at $width px',async viewport=>{
  const context = await browser.newContext({viewport,httpCredentials:{username:f.user.name,password:f.user.password}})
  try {
    const page = await context.newPage()
    const errors:string[] = []
    page.on('pageerror',error=>errors.push(error.message))
    f.entries.splice(0,Infinity,{id:1,kind:'user',text:'First instruction'},
      {id:2,kind:'assistant',text:'Reading project files'},{id:3,kind:'tool · read',text:'<em>File contents</em>\nTOKEN=fixture-secret'})
    await page.goto(origin)
    await page.locator('#repository option').first().waitFor({state:'attached'})
    expect(await page.getByLabel('Model',{exact:true}).inputValue()).toBe('minimax/MiniMax-M3')
    await tabTo(page,'#prompt')
    await page.keyboard.type('Change the greeting '+viewport.width)
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await page.waitForURL('**/tasks/*')
    const detailUrl = page.url()
    const id = new URL(detailUrl).pathname.split('/')[2]
    await page.getByText('Live updates',{exact:true}).waitFor()
    expect(await page.getByText('<em>File contents</em>',{exact:false}).isVisible()).toBe(false)
    await page.locator('.tool-group > summary').click()
    await page.locator('.tool-step > summary').click()
    await page.getByText('<em>File contents</em>',{exact:false}).waitFor()
    expect(await page.locator('#entries em').count()).toBe(0)
    expect(await page.locator('#entries').innerText()).not.toContain('fixture-secret')
    expect(await page.locator('html').evaluate(e=>e.scrollWidth <= window.innerWidth)).toBe(true)
    expect(await f.catalog.claim(id)).toMatchObject({generation:1})
    await tabTo(page,'.back')
    await page.keyboard.press('Enter')
    await page.waitForURL(origin+'/')
    f.entries.splice(1,2,{id:11,kind:'assistant',text:'Compacted activity'},{id:12,kind:'tool · read',text:'Most recent result'})
    const link = page.getByRole('link',{name:new RegExp(id)})
    await link.waitFor()
    await tabTo(page,'a[href="/tasks/'+id+'"]')
    await page.keyboard.press('Enter')
    await page.waitForURL(detailUrl)
    await page.locator('.tool-group > summary').click()
    await page.locator('.tool-step > summary').click()
    await page.getByText('Most recent result',{exact:true}).waitFor()
    expect(await page.getByText('Reading project files',{exact:true}).count()).toBe(0)
    await page.getByText('Live updates',{exact:true}).waitFor()
    await tabTo(page,'#older')
    await page.keyboard.press('Enter')
    await page.getByText('First instruction',{exact:true}).waitFor()
    expect(await page.locator('#entries .user-turn').count()).toBe(1)
    await tabTo(page,'#message')
    await page.keyboard.type('Keep the test deterministic')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await page.getByText('Instruction queued.',{exact:true}).waitFor()
    expect((await f.catalog.inputs(id)).map(x=>x.body)).toContain('Keep the test deterministic')

    await f.catalog.startOperation(id,1,'save','checkpoint',{})
    await f.catalog.select(id,1,'save',{kind:'native',reference:'private-handle',digest:'fixture-checkpoint'})
    await f.catalog.startOperation(id,1,'edit-file','edit',{})
    await f.catalog.change(id,1,['preparing'],'attention','Last write result unavailable','edit-file')
    await page.getByText('Last write result unavailable',{exact:true}).waitFor()
    await page.locator('#run-details > summary').click()
    expect(await page.locator('#facts').innerText()).toContain('fixture-checkpoint')
    const stale = await context.newPage()
    await stale.goto(detailUrl)
    await stale.getByLabel('What happened to the pending operation?').fill('Second observation')
    let release:()=>void = ()=>{}
    const hold = new Promise<void>(resolve=>{release=resolve})
    let signal:()=>void = ()=>{}
    const intercepted = new Promise<void>(resolve=>{signal=resolve})
    await stale.route('**/resume',async route=>{signal();await hold;await route.continue()})
    await stale.getByRole('button',{name:'Resume task'}).click()
    await intercepted
    try {
      await tabTo(page,'#disposition')
      await page.keyboard.type('Confirmed the saved file content')
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await page.getByText('Resume requested.',{exact:true}).waitFor()
    } finally { release() }
    await stale.getByText(/Showing current task state/).waitFor()
    expect(await stale.locator('#phase').innerText()).toBe('Queued')
    expect((await f.catalog.inputs(id)).map(x=>x.body)).not.toContain('Second observation')
    await page.getByRole('button',{name:'Cancel task'}).click()
    await page.getByText('Cancellation requested.',{exact:true}).waitFor()
    expect((await f.catalog.get(id)).phase).toBe('cancelling')
    expect(errors).toEqual([])
  } finally { await context.close() }
},45_000)

it('keeps paged history and fills a skipped live window while an earlier page is loading', async () => {
  const context = await browser.newContext({httpCredentials:{username:f.user.name,password:f.user.password}})
  const release = Promise.withResolvers<void>()
  const details = f.options.details
  try {
    const page = await context.newPage()
    const task = await f.catalog.create({owner:f.user.name,key:crypto.randomUUID(),repo:'example/repo',base:'1'.repeat(40),
      model:'minimax/MiniMax-M3',prompt:'Read history',ttlMs:60_000,ciLimit:2})
    const entry = (id:number) => ({id,kind:'assistant',text:'Activity '+id})
    f.entries.splice(0,Infinity,...[1,2,3,4].map(entry))
    await page.goto(origin+'/tasks/'+task.id)
    await page.getByText('Live updates',{exact:true}).waitFor()
    const intercepted = Promise.withResolvers<void>()
    await page.route(/[?]before=3$/, async route => {
      intercepted.resolve()
      await release.promise
      await route.continue()
    })
    await page.getByRole('button',{name:'Load earlier activity'}).click()
    await intercepted.promise
    f.entries.push(...[5,6,7,8].map(entry))
    await page.getByText('Activity 8',{exact:true}).waitFor({timeout:8_000})
    release.resolve()
    await page.getByText('Activity 1',{exact:true}).waitFor({timeout:4_000})
    expect(await page.locator('#entries .reply p').allTextContents()).toEqual([1,2,3,4,5,6,7,8].map(n=>entry(n).text))
    let disconnect = true
    f.options.details = async (current,before) => {
      if (disconnect && current.id === task.id) {
        disconnect = false
        throw new Error('End the SSE connection')
      }
      return details(current,before)
    }
    await page.getByText('Reconnecting…',{exact:true}).waitFor({timeout:8_000})
    await page.getByText('Activity 1',{exact:true}).waitFor({state:'detached',timeout:8_000})
    expect(await page.locator('#entries .reply p').allTextContents()).toEqual(['Activity 7','Activity 8'])
  } finally { release.resolve(); f.options.details=details; await context.close() }
},20_000)

it('keeps a follow-up draft typed while the previous instruction is submitting', async () => {
  const context = await browser.newContext({httpCredentials:{username:f.user.name,password:f.user.password}})
  const release = Promise.withResolvers<void>()
  try {
    const task = await f.catalog.create({owner:f.user.name,key:crypto.randomUUID(),repo:'example/repo',base:'1'.repeat(40),
      model:'minimax/MiniMax-M3',prompt:'Steer task',ttlMs:60_000,ciLimit:2})
    const page = await context.newPage()
    await page.goto(origin+'/tasks/'+task.id)
    const draft = page.getByLabel('Follow-up instruction')
    await draft.fill('Check the result')
    const intercepted = Promise.withResolvers<void>()
    await page.route('**/messages', async route => {
      intercepted.resolve()
      await release.promise
      await route.continue()
    })
    await page.getByRole('button',{name:'Send instruction'}).click()
    await intercepted.promise
    await draft.fill('Also inspect the logs')
    release.resolve()
    await page.getByText('Instruction queued.',{exact:true}).waitFor()
    expect(await draft.inputValue()).toBe('Also inspect the logs')
    expect((await f.catalog.inputs(task.id)).map(message=>message.body)).toEqual(['Steer task','Check the result'])
  } finally { release.resolve(); await context.close() }
},15_000)

it('creates a backlog item from the board and opens its claimed task',async()=>{
  const page = await browser.newPage({viewport:{width:390,height:844},httpCredentials:{username:f.user.name,password:f.user.password}})
  try {
    await page.goto(origin)
    await page.getByRole('link',{name:'Factory',exact:true}).click()
    await page.getByRole('button',{name:'New work item'}).click()
    const title = 'Browser factory ' + f.user.name
    await page.getByRole('textbox',{name:'Title',exact:true}).fill(title)
    await page.getByRole('textbox',{name:'Instruction',exact:true}).fill('Update the browser fixture')
    await page.getByRole('button',{name:'Add to backlog'}).click()
    const card = page.locator('.work-card').filter({hasText:title})
    await card.locator('summary').click()
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
    await card.getByRole('button',{name:'Claim and run'}).click()
    await card.getByRole('link',{name:'Open task'}).click()
    await page.waitForURL('**/tasks/*')
    const id = new URL(page.url()).pathname.split('/')[2]
    expect((await f.catalog.inputs(id))[0].body).toBe('Update the browser fixture')
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  } finally { await page.close() }
})

it('pairs concurrent tool results by ID after paging and keeps the reply outside collapsed activity', async () => {
  const page = await browser.newPage({httpCredentials:{username:f.user.name,password:f.user.password}})
  try {
    const task = await f.catalog.create({owner:f.user.name,key:crypto.randomUUID(),repo:'example/repo',base:'1'.repeat(40),
      model:'minimax/MiniMax-M3',prompt:'Inspect files',ttlMs:60_000,ciLimit:2})
    f.entries.splice(0,Infinity,
      {id:1,kind:'pi.assistant',text:'Checking two files',toolCalls:[{id:'a',name:'read'},{id:'b',name:'read'}]},
      {id:2,kind:'pi.tool-result',text:'Missing file B',toolResult:{id:'b',name:'read',failed:true}},
      {id:3,kind:'pi.tool-result',text:'Content of A',toolResult:{id:'a',name:'read',failed:false}},
      {id:4,kind:'pi.assistant',text:'The **first** file exists.'},
    )
    await page.goto(origin+'/tasks/'+task.id)
    await page.locator('.reply strong').getByText('first',{exact:true}).waitFor()
    await page.getByText('Live updates',{exact:true}).waitFor()
    await page.getByRole('button',{name:'Load earlier activity'}).click()
    await page.getByRole('button',{name:'Load earlier activity'}).waitFor({state:'hidden'})
    expect(await page.locator('.tool-group[open]').count()).toBe(0)
    await page.locator('.tool-group > summary').click()
    const steps = page.locator('.tool-step')
    expect(await steps.count()).toBe(2)
    await steps.nth(0).locator('summary').click()
    expect(await steps.nth(0).innerText()).toContain('Content of A')
    await steps.nth(1).locator('summary').click()
    expect(await steps.nth(1).innerText()).toContain('Failed')
    expect(await steps.nth(1).innerText()).toContain('Missing file B')
  } finally { await page.close() }
})

it('restores a failed follow-up draft and retries it with the original idempotency key', async () => {
  const page = await browser.newPage({httpCredentials:{username:f.user.name,password:f.user.password}})
  try {
    const task = await f.catalog.create({owner:f.user.name,key:crypto.randomUUID(),repo:'example/repo',base:'1'.repeat(40),
      model:'minimax/MiniMax-M3',prompt:'Retry fixture',ttlMs:60_000,ciLimit:2})
    const keys: string[] = []
    await page.route('**/messages', async route => {
      keys.push(route.request().headers()['idempotency-key'])
      if (keys.length === 1) {
        await route.fulfill({status:503,json:{error:'Try again'}})
      } else await route.continue()
    })
    await page.goto(origin+'/tasks/'+task.id)
    const draft = page.getByLabel('Follow-up instruction')
    await draft.fill('Check the edge case')
    const send = page.getByRole('button',{name:'Send instruction'})
    await send.click()
    await page.getByText('Try again',{exact:true}).waitFor()
    expect(await draft.inputValue()).toBe('Check the edge case')
    await send.click()
    await page.getByText('Instruction queued.',{exact:true}).waitFor()
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBeTruthy()
    expect(keys[0]).toBe(keys[1])
    expect((await f.catalog.inputs(task.id)).map(input=>input.body)).toEqual(['Retry fixture','Check the edge case'])
  } finally { await page.close() }
})
