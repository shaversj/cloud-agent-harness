import { randomUUID } from 'node:crypto'
import type { AppOptions, TaskDetails } from '../../src/http/tasks.ts'
import { createApp } from '../../src/http/tasks.ts'
import { Catalog } from '../../src/store/catalog.ts'
import { Database } from '../../src/store/db.ts'

export async function launchFixture() {
  const db = await Database.open(process.env.DATABASE_URL!)
  const catalog = new Catalog(db)
  const user = {name:'developer-'+randomUUID(),password:randomUUID(),repositories:['example/repo']}
  const peer = {name:'reviewer-'+randomUUID(),password:randomUUID(),repositories:['example/repo']}
  const repo = {slug:'example/repo',baseBranch:'main',installationId:2,verify:'npm test',workflows:[]}
  const entries:TaskDetails['entries'] = []
  const options:AppOptions = {
    catalog, users:[user,peer], repositories:[repo,{...repo,slug:'example/private'}], ttlMs:60_000, ciLimit:2,
    models:async()=>[{provider:'fixture',modelId:'other',name:'Other model',isDefault:false},
      {provider:'minimax',modelId:'MiniMax-M3',name:'MiniMax M3',isDefault:true}],
    base:async()=>'1'.repeat(40),
    details:async(_task,before)=>{
      const all = entries.filter(e=>before === undefined || e.id < before)
      const page = all.slice(-2)
      return {entries:page, before:all.length>2 ? page[0].id : undefined,
        usage:[{model:'minimax/MiniMax-M3',totalTokens:123,costUsd:0.0123}]}
    },
    webhook:async(req)=>new Response(await req.arrayBuffer(),{status:202})
  }
  const app = createApp(options)
  const headers = (who = user) => ({
    Authorization:'Basic '+Buffer.from(who.name+':'+who.password).toString('base64'),
    'Content-Type':'application/json','X-Requested-With':'cloud-agent-harness'
  })
  return {db,catalog,user,peer,options,entries,app,headers}
}
