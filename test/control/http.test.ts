import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { launchFixture } from '../web/fixture.ts'

let f:Awaited<ReturnType<typeof launchFixture>>
beforeAll(async()=>{ f = await launchFixture() })
afterAll(async()=>{ await f?.db.close() })
const prompt = {repository:'example/repo', instruction:'Update the greeting'}
const post = (path:string,data:unknown,headers:Record<string,string> = {}) => f.app.request(path,{
  method:'POST',headers:{...f.headers(),'Idempotency-Key':randomUUID(),...headers},body:JSON.stringify(data)
})

it('challenges anonymous requests, scopes discovery and accepts only same-origin API writes',async()=>{
  for (const path of ['/','/api/models','/api/repositories','/api/tasks']) {
    const response = await f.app.request(path)
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('Basic')
  }
  expect((await (await f.app.request('/api/repositories',{headers:f.headers()})).json()).repositories).toEqual([{slug:'example/repo',baseBranch:'main'}])
  expect((await post('/api/tasks',prompt,{'X-Requested-With':''})).status).toBe(403)
  expect((await post('/api/tasks',prompt,{Origin:'https://somewhere.invalid'})).status).toBe(403)
  expect((await post('/api/tasks',{...prompt,repository:'example/private'})).status).toBe(403)
  expect((await post('/api/tasks',{...prompt,workspace:'local'})).status).toBe(400)
  expect((await post('/api/tasks',{...prompt,model:'unsupported'})).status).toBe(400)
  expect((await post('/api/tasks',prompt,{'Idempotency-Key':''})).status).toBe(400)
  expect((await post('/api/tasks',{...prompt,instruction:'x'.repeat(65536)})).status).toBe(413)
  const raw = new Uint8Array([0,32,122,255])
  const hook = await f.app.request('/hooks/github',{method:'POST',body:raw})
  expect(hook.status).toBe(202)
  expect(new Uint8Array(await hook.arrayBuffer())).toEqual(raw)
})

it('persists one submission and one message across identical retries, and rejects changed payloads',async()=>{
  const request = {'Idempotency-Key':randomUUID()}
  const first = await post('/api/tasks',prompt,request)
  expect(first.status).toBe(202)
  const {task,url} = await first.json()
  expect(first.headers.get('Location')).toBe(url)
  expect(task.model).toBe('minimax/MiniMax-M3')
  const {models,base} = f.options
  try {
    f.options.models = async()=>{throw new Error('Model catalog offline')}
    f.options.base = async()=>{throw new Error('GitHub offline')}
    const duplicate = await post('/api/tasks',prompt,request)
    expect(duplicate.status).toBe(202)
    expect((await duplicate.json()).task.id).toBe(task.id)
  } finally { f.options.models=models; f.options.base=base }
  expect((await post('/api/tasks',{...prompt,instruction:'Different'},request)).status).toBe(409)
  const input = {instruction:'Add a regression test'}
  expect((await (await post(url+'/messages',input,request)).json()).accepted).toBe(true)
  expect((await (await post(url+'/messages',input,request)).json()).accepted).toBe(false)
  expect((await post(url+'/messages',{instruction:'Other'},request)).status).toBe(409)
  expect((await f.catalog.inputs(task.id)).map(row=>row.body)).toEqual([prompt.instruction,input.instruction])
  expect((await f.app.request(url+'?before=-2',{headers:f.headers()})).status).toBe(400)
  expect((await f.app.request('/api/tasks/invalid',{headers:f.headers()})).status).toBe(400)
})

it('denies other owners and revoked repositories on reads, controls and SSE; streams only the public snapshot',async()=>{
  const {task,url} = await (await post('/api/tasks',prompt)).json()
  f.entries.push({id:1,kind:'tool',text:'Basic dXNlcjpwYXNz\n'+'x'.repeat(9000)})
  const signal = new AbortController()
  const events = await f.app.request(url+'/events',{headers:f.headers(),signal:signal.signal})
  const reader = events.body!.getReader()
  try {
    const chunk = new TextDecoder().decode((await reader.read()).value)
    expect(chunk).toContain('event: snapshot')
    expect(chunk).toContain('[redacted]')
    expect(chunk).toContain('[truncated]')
    for (const privateValue of ['dXNlcjpwYXNz','owner_name','request_hash','"workspace"','"request_key"']) expect(chunk).not.toContain(privateValue)
  } finally { signal.abort(); await reader.cancel() }
  expect((await f.catalog.get(task.id)).phase).toBe('queued')
  expect((await (await f.app.request('/api/tasks',{headers:f.headers(f.peer)})).json()).tasks).toHaveLength(0)
  const userRepos = f.user.repositories
  try {
    f.user.repositories = []
    for (const identity of [f.peer,f.user]) {
      for (const path of [url,url+'/events']) expect((await f.app.request(path,{headers:f.headers(identity)})).status).toBe(404)
      for (const action of ['cancel','resume','messages']) expect((await post(url+'/'+action,{},f.headers(identity))).status).toBe(404)
    }
  } finally { f.user.repositories = userRepos }
})
