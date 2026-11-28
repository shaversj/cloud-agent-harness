import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { expect, it } from 'vitest'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { Catalog } from '../../src/store/catalog.ts'
import { Database } from '../../src/store/db.ts'
import { readTaskStorage } from '../../src/store/pi-postgres.ts'
import { LocalCheckpoints } from '../../src/workspaces/checkpoint.ts'

it.each(['model','admission','tool-receipt','verified','shell'])('recovers after SIGKILL during %s and original checkout loss',async mode=>{
  const dir=await mkdtemp(join(tmpdir(),'cloud-crash-'))
  const fixture=join(dir,'source')
  await mkdir(fixture)
  const git=(...args:string[])=>execFileSync('git',['-C',fixture,'-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{encoding:'utf8'}).trim()
  git('init','-q','-b','main')
  await writeFile(join(fixture,'answer'),'original')
  git('add','.');git('commit','-qm','base')
  const db=await Database.open(process.env.DATABASE_URL!)
  const task=await new Catalog(db).create({repo:fixture,key:randomUUID(),owner:'local',model:'fixture/coding',base:git('rev-parse','HEAD'),prompt:'Change answer to durable.',ttlMs:120000,ciLimit:0})
  await db.close()
  const observer=new pg.Client({connectionString:process.env.DATABASE_URL})
  await observer.connect()
  const child=(phase:string)=>{
    const proc=spawn(process.execPath,[fileURLToPath(new URL('./fixture-runner.ts',import.meta.url)),task.id,dir,phase],{stdio:['ignore','pipe','pipe']})
    let output=''
    proc.stdout.on('data',s=>output+=s)
    proc.stderr.on('data',s=>output+=s)
    const done=new Promise<void>((resolve,reject)=>proc.once('exit',(code,signal)=>code===0||signal==='SIGKILL'?resolve():reject(new Error(output))))
    void done.catch(()=>{})
    return {proc,done,get output(){return output}}
  }
  const running=child(mode)
  try {
    let matched=false
    for(let n=0;n<550;n++) {
      if(running.proc.exitCode!==null)throw new Error('Child exited before injection: '+running.output)
      if(mode==='shell') {
        const op=await observer.query("SELECT workspace FROM app.tasks WHERE id=$1 AND EXISTS(SELECT 1 FROM app.operations WHERE task_id=$1 AND kind='bash' AND NOT settled)",[task.id])
        const path=op.rows[0]?.workspace?.id
        if(path && (await readFile(join(path,'answer'),'utf8').catch(()=>''))==='partial\n'){matched=true;break}
      } else if(await access(join(dir,'ready')).then(()=>true,()=>false)){matched=true;break}
      await sleep(20)
    }
    expect(matched).toBe(true)
    running.proc.kill('SIGKILL');await running.done
    const old=(await observer.query('SELECT workspace,checkpoint FROM app.tasks WHERE id=$1',[task.id])).rows[0]
    await rm(old.workspace.id,{recursive:true,force:true})
    if(['tool-receipt','verified','shell'].includes(mode)){
      const dest=join(dir,'proof')
      await new LocalCheckpoints(join(dir,'archives')).restore(old.checkpoint.reference,dest)
      expect(await readFile(join(dest,'answer'),'utf8')).toBe('durable\n')
    }
    const resumed=child('resume')
    await resumed.done
    const next=(await observer.query('SELECT phase,reason_operation,verification FROM app.tasks WHERE id=$1',[task.id])).rows[0]
    if(mode==='shell'){expect(next.phase).toBe('attention');expect(next.reason_operation).toBeTruthy()}
    else {expect(next.phase,resumed.output).toBe('completed');expect(next.verification.exitCode).toBe(0)}
    const after=await Database.open(process.env.DATABASE_URL!)
    try {
      const store=await readTaskStorage(after,task.id)
      const inputs=(await store.scanSubmissions({conversationId:ROOT_CONVERSATION_ID},100,undefined,ctx)).items.filter(item=>item.type==='input')
      expect(inputs).toHaveLength(1)
    } finally {await after.close()}
  } finally {if(running.proc.exitCode===null)running.proc.kill('SIGKILL');await observer.end();await rm(dir,{recursive:true,force:true})}
},45000)
