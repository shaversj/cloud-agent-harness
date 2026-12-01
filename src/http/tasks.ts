import { Hono } from 'hono'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { shaPattern } from '../github/app.ts'
import type { Repository } from '../github/app.ts'
import { Conflict } from '../store/catalog.ts'
import type { BoardRecord, Catalog, Phase, Task } from '../store/catalog.ts'
import type { TranscriptEntry } from '../tasks/transcript.ts'
import { scrub } from '../tasks/verification.ts'
import { serveWeb } from '../web/tasks.ts'
import { authenticate, sameOriginWrite } from './auth.ts'
import type { AppEnv, User } from './auth.ts'
import { taskEvents } from './events.ts'

export type ModelChoice = { provider:string; modelId:string; name:string; isDefault:boolean }
export type TaskDetails = { entries:TranscriptEntry[]; before?:number; usage:unknown }
export type AppOptions = {
  catalog:Pick<Catalog,'create'|'findSubmission'|'get'|'list'|'control'|'enqueue'|'addWorkItem'|'workItems'|'dispatchWorkItem'>
  users:User[]
  repositories:Repository[]
  models:()=>Promise<ModelChoice[]>
  base:(repo:Repository)=>Promise<string>
  details:(task:Task,before?:number)=>Promise<TaskDetails>
  webhook:(req:Request)=>Promise<Response>
  ttlMs:number
  ciLimit:number
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const maxBody = 65_536

function invalid(message:string):never { throw new HTTPException(400,{message}) }

function instruction(value:unknown):string {
  if (typeof value !== 'string' || !value.trim() || value.length > 32_768 || value.includes('\0')) invalid('Provide text between 1 and 32768 characters')
  return value
}

function key(c:Context<AppEnv>) {
  const value = c.req.header('Idempotency-Key')
  if (!value || !/^[\w.-]{1,128}$/.test(value)) invalid('Provide a valid Idempotency-Key header')
  return value
}

async function jsonBody(c:Context<AppEnv>,fields:string[]):Promise<Record<string,unknown>> {
  const body = c.req.raw.body
  if (!body) return {}
  if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HTTPException(415,{message:'Use application/json'})
  }
  const reader = body.getReader()
  const chunks:Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const {done,value} = await reader.read()
      if (done) break
      size += value.length
      if (size > maxBody) {
        void reader.cancel().catch(()=>{})
        throw new HTTPException(413,{message:'Request too large'})
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  let parsed:unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))) }
  catch { invalid('Provide valid JSON') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some(field=>!fields.includes(field))) {
    invalid('Unexpected request fields')
  }
  return parsed as Record<string,unknown>
}

function clean(value:string,limit:number) {
  const redacted = scrub(value.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,'[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/("(?:[^"]*(?:password|token|secret|api[_-]?key)[^"]*)"\s*:\s*")[^"]*"/gi,'$1[redacted]"'))
  return redacted.length > limit ? redacted.slice(0,limit) + '\n[truncated]' : redacted
}

function summary(t:Task) {
  const check = t.verification
  // Workspace IDs, paths, provider handles, catalog bookkeeping and secrets
  // must stay server-side, including when SELECT * returns additional columns.
  return {
    id:t.id, repository:t.repository, model:t.model, phase:t.phase, generation:t.generation,
    baseSha:t.base_sha, branch:t.branch, deadline:t.deadline, ciRemaining:t.ci_remaining,
    reason:t.reason ? clean(t.reason,2048) : null, operationId:t.reason_operation,
    checkpoint:t.checkpoint ? {kind:t.checkpoint.kind, digest:t.checkpoint.digest} : null,
    verification:check ? {command:clean(check.command,512), exitCode:check.exitCode, output:clean(check.output,4096), commit:check.commit, tree:check.tree} : null,
    prUrl:t.pr_number && t.pr_url === 'https://github.com/'+t.repository+'/pull/'+t.pr_number ? t.pr_url : null,
    publishedSha:t.published_sha
  }
}

const stages: Record<Phase, string> = {
  queued: 'Queued', preparing: 'In progress', running: 'In progress', publishing: 'In progress',
  cancelling: 'In progress', waiting: 'In review', attention: 'Needs attention',
  completed: 'Done', cancelled: 'Cancelled',
}

function factoryItem(row: BoardRecord, user: User) {
  const pr = 'https://github.com/' + row.repository + '/pull/' + row.pr_number
  return {
    id: row.id, repository: row.repository, title: clean(row.title, 160), instruction: clean(row.instruction, 32768),
    createdBy: row.created_by, assignee: row.owner_name, phase: row.phase,
    stage: row.phase ? stages[row.phase] : 'Backlog',
    taskId: row.owner_name === user.name ? row.task_id : null, verificationExitCode: row.exit_code,
    prUrl: row.pr_number && row.pr_url === pr ? pr : null, publishedSha: row.published_sha,
  }
}
export type FactoryItem = ReturnType<typeof factoryItem>

function safeUsage(raw:unknown) {
  if (!Array.isArray(raw)) return []
  return raw.slice(0,32).flatMap((item:unknown) => {
    if (!item || typeof item !== 'object' || !('model' in item) || typeof item.model !== 'string') return []
    const fields = item as Record<string,unknown>
    const number = (field:string) => typeof fields[field] === 'number' && Number.isFinite(fields[field]) ? fields[field] : null
    return [{model:clean(item.model,128), input:number('input'), output:number('output'), cacheRead:number('cacheRead'),
      cacheWrite:number('cacheWrite'), totalTokens:number('totalTokens'), costUsd:number('costUsd')}]
  })
}

export function createApp(options:AppOptions) {
  const app = new Hono<AppEnv>()
  const {catalog} = options
  app.use('*', async (c,next) => {
    c.header('Cache-Control','no-store')
    c.header('X-Content-Type-Options','nosniff')
    c.header('Referrer-Policy','no-referrer')
    c.header('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
    await next()
  })
  app.post('/hooks/github', c=>options.webhook(c.req.raw))
  app.use('*', authenticate(options.users))
  app.use('/api/*', sameOriginWrite)
  serveWeb(app)

  async function authorized(c:Context<AppEnv>) {
    const id = c.req.param('id')
    if (!id || !uuid.test(id)) invalid('Invalid task ID')
    const task = await catalog.get(id)
    const user = c.get('user')
    if (!task || task.owner_name !== user.name || !user.repositories.includes(task.repository)
      || !options.repositories.some(repo=>repo.slug === task.repository)) throw new HTTPException(404,{message:'Task not found'})
    return task
  }

  async function snapshot(task:Task,before?:number) {
    const details = await options.details(task,before)
    const entries = details.entries.filter(entry=>Number.isSafeInteger(entry.id)).sort((a,b)=>a.id-b.id)
    const page = entries.slice(-50)
    return {
      task: {...summary(task), title: task.work_title ? clean(task.work_title,160) : null},
      entries: page.map(({id,kind,text,toolCalls,toolResult}) => {
        const entry: TranscriptEntry = {id, kind:clean(kind,128), text:clean(text,4096)}
        if (toolCalls?.length) {
          entry.toolCalls = toolCalls.slice(0,128).map(call => ({id:clean(call.id,256),name:clean(call.name,128)}))
        }
        if (toolResult) {
          entry.toolResult = {id:clean(toolResult.id,256), name:clean(toolResult.name,128), failed:toolResult.failed}
        }
        return entry
      }),
      before: page.length < entries.length ? page[0].id : details.before,
      usage: safeUsage(details.usage),
    }
  }

  function boardRepos(user: User) {
    return options.repositories.filter(r => user.repositories.includes(r.slug))
  }

  async function boardRecord(id: string, user: User) {
    if (!uuid.test(id)) invalid('Invalid work item ID')
    const [item] = await catalog.workItems(boardRepos(user).map(r => r.slug), id)
    if (!item) throw new HTTPException(404, {message: 'Work item not found'})
    return item
  }

  app.get('/api/factory/items', async c => {
    const user = c.get('user')
    const rows = await catalog.workItems(boardRepos(user).map(r => r.slug))
    return c.json({items: rows.map(row => factoryItem(row, user))})
  })
  app.post('/api/factory/items', async c => {
    const user = c.get('user')
    const requestKey = key(c)
    const body = await jsonBody(c, ['title','instruction','repository'])
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 160 || /[\x00-\x1f\x7f]/.test(body.title))
      invalid('Provide a single-line title of 1 to 160 characters')
    const repo = boardRepos(user).find(r => r.slug === body.repository)
    if (!repo) throw new HTTPException(403, {message: 'Repository unavailable'})
    const id = await catalog.addWorkItem(user.name, requestKey, repo.slug, body.title.trim(), instruction(body.instruction))
    return c.json({item: factoryItem(await boardRecord(id, user), user)}, 201)
  })
  app.post('/api/factory/items/:id/dispatch', async c => {
    const user = c.get('user')
    const item = await boardRecord(c.req.param('id'), user)
    await jsonBody(c, [])
    if (!item.task_id) {
      const repo = boardRepos(user).find(r => r.slug === item.repository)!
      const model = (await options.models()).find(m => m.isDefault)
      if (!model) throw new HTTPException(503, {message: 'Default model unavailable'})
      const base = await options.base(repo)
      if (!shaPattern.test(base)) throw new HTTPException(502, {message: 'Could not resolve the repository base'})
      await catalog.dispatchWorkItem(item.id, {
        owner: user.name, model: model.provider + '/' + model.modelId, base, ttlMs: options.ttlMs, ciLimit: options.ciLimit,
      })
    }
    return c.json({item: factoryItem(await boardRecord(item.id, user), user)}, 202)
  })

  app.get('/api/repositories', c=>c.json({repositories:options.repositories.filter(r=>c.get('user').repositories.includes(r.slug))
    .map(({slug,baseBranch})=>({slug,baseBranch}))}))
  app.get('/api/models',async c=>c.json({models:(await options.models()).map(({provider,modelId,name,isDefault})=>({provider,modelId,name,isDefault}))}))
  app.get('/api/tasks',async c=>{
    const user = c.get('user')
    const active = new Set(options.repositories.map(r=>r.slug))
    const tasks = (await catalog.list(user.name)).filter(t=>t.owner_name === user.name && active.has(t.repository) && user.repositories.includes(t.repository))
    return c.json({tasks:tasks.map(summary)})
  })
  app.post('/api/tasks',async c=>{
    const requestKey = key(c)
    const data = await jsonBody(c,['repository','instruction','model'])
    const prompt = instruction(data.instruction)
    const repo = options.repositories.find(r=>r.slug === data.repository && c.get('user').repositories.includes(r.slug))
    if (!repo) throw new HTTPException(403,{message:'Repository unavailable'})
    const model = data.model === undefined ? 'minimax/MiniMax-M3' : data.model
    if (typeof model !== 'string' || !model || model.length > 512) invalid('Invalid model')
    const owner = c.get('user').name
    let task = await catalog.findSubmission(owner,requestKey,repo.slug,model,prompt)
    if (!task) {
      const choices = await options.models()
      if (!choices.some(m=>m.provider+'/'+m.modelId === model)) invalid('Model unavailable')
      const base = await options.base(repo)
      if (!shaPattern.test(base)) throw new HTTPException(502,{message:'Could not resolve the repository base'})
      task = await catalog.create({owner,key:requestKey,repo:repo.slug,base,model,prompt,ttlMs:options.ttlMs,ciLimit:options.ciLimit})
    }
    const url = '/api/tasks/'+task.id
    c.header('Location',url)
    return c.json({task:summary(task),url},202)
  })
  app.get('/api/tasks/:id',async c=>{
    const task = await authorized(c)
    const value = c.req.query('before')
    if (value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value)<1)) invalid('Invalid before cursor')
    return c.json(await snapshot(task,value === undefined ? undefined : Number(value)))
  })
  app.get('/api/tasks/:id/events',async c=>{
    const refresh = async () => snapshot(await authorized(c))
    return taskEvents(c,await refresh(),refresh)
  })
  app.post('/api/tasks/:id/messages',async c=>{
    const task = await authorized(c)
    const requestKey = key(c)
    const data = await jsonBody(c,['instruction'])
    const accepted = await catalog.enqueue(task.id,'web:'+requestKey,instruction(data.instruction),'message')
    return c.json({taskId:task.id,accepted},202)
  })
  app.post('/api/tasks/:id/cancel',async c=>{
    const task = await authorized(c)
    await jsonBody(c,[])
    await catalog.control(task.id,'cancel')
    return c.json({taskId:task.id,action:'cancel'},202)
  })
  app.post('/api/tasks/:id/resume',async c=>{
    const task = await authorized(c)
    const data = await jsonBody(c,['operationId','disposition'])
    let resolution
    if (data.operationId !== undefined || data.disposition !== undefined) {
      if (typeof data.operationId !== 'string' || !data.operationId || data.operationId.length > 512) invalid('Provide the operation ID')
      resolution = {operationId:data.operationId,disposition:instruction(data.disposition)}
    }
    await catalog.control(task.id,'resume',resolution)
    return c.json({taskId:task.id,action:'resume'},202)
  })

  app.onError((error,c)=>{
    if (error instanceof Conflict) return c.json({error:clean(error.message,256)},409)
    if (error instanceof HTTPException) return c.json({error:error.message},error.status)
    return c.json({error:'Request could not be completed'},500)
  })
  return app
}
