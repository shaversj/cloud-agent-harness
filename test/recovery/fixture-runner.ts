import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider, fauxToolCall, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { bundleLocal } from '../../src/local.ts'
import { Workspaces } from '../../src/runtime/recovery.ts'
import { Database } from '../../src/store/db.ts'
import { Catalog } from '../../src/store/catalog.ts'
import { Scheduler } from '../../src/tasks/scheduler.ts'

const [taskId,rootDir,phase]=process.argv.slice(2)
const db=await Database.open(process.env.DATABASE_URL!)
const catalog=new Catalog(db)
const faux=fauxProvider({provider:'fixture',models:[{id:'coding'}]})
const models=createModels()
models.setProvider(faux.provider)
const hang=async()=>{
  await writeFile(join(rootDir,'ready'),'ready')
  await new Promise<void>(()=>{})
  return fauxAssistantMessage('unused')
}
const write=fauxAssistantMessage(fauxToolCall('write',{path:'answer',content:'durable\n'}),{stopReason:'toolUse'})
if(phase==='admission'){
  catalog.delivered=async()=>{await hang()}
  faux.setResponses([hang])
}
if(phase==='tool-receipt') {
  const select=catalog.select.bind(catalog)
  catalog.select=async(id,generation,key,ref)=>{
    await select(id,generation,key,ref)
    if(/^\d+$/.test(key))await hang()
  }
  faux.setResponses([write,hang])
}
if(phase==='model')faux.setResponses([hang])
if(phase==='verified')faux.setResponses([write,hang])
if(phase==='shell')faux.setResponses([write,fauxAssistantMessage(fauxToolCall('bash',{command:'echo partial > answer; exec sleep 4'}),{stopReason:'toolUse'}),hang])
if(phase==='resume')faux.setResponses([write,fauxAssistantMessage('Finished')])
const workspaces=new Workspaces(catalog,rootDir,t=>bundleLocal(t.repository,t.base_sha))
const scheduler=new Scheduler({catalog,workspaces,models,scope:t=>t.id===taskId,concurrency:1,
  repository:()=>({slug:'fixture',installationId:0,baseBranch:'main',verify:'test "$(cat answer)" = durable',workflows:[]})})
for(let n=0;n<2500;n++){
  await scheduler.tick()
  const task=await catalog.get(taskId)
  if(['attention','completed'].includes(task.phase)&&!scheduler.active.size){console.info(task.phase);break}
  await sleep(25)
}
await db.close()
