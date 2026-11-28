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
    await page.getByText('Most recent result',{exact:true}).waitFor()
    expect(await page.getByText('Reading project files',{exact:true}).count()).toBe(0)
    await page.getByText('Live updates',{exact:true}).waitFor()
    await tabTo(page,'#older')
    await page.keyboard.press('Enter')
    await page.getByText('First instruction',{exact:true}).waitFor()
    expect(await page.locator('#entries li').count()).toBe(3)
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
    expect(await stale.locator('#phase').innerText()).toBe('queued')
    expect((await f.catalog.inputs(id)).map(x=>x.body)).not.toContain('Second observation')
    await page.getByRole('button',{name:'Cancel task'}).click()
    await page.getByText('Cancellation requested.',{exact:true}).waitFor()
    expect((await f.catalog.get(id)).phase).toBe('cancelling')
    expect(errors).toEqual([])
  } finally { await context.close() }
},45_000)
