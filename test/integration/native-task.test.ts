import { execFileSync } from 'node:child_process'
import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider, fauxToolCall, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { expect, it } from 'vitest'
import { bundleLocal } from '../../src/local.ts'
import { Feedback } from '../../src/github/feedback.ts'
import { withValidatedBundle } from '../../src/github/publish.ts'
import { OpenSandboxWorkspace } from '../../src/workspaces/opensandbox.ts'
import { Workspaces } from '../../src/runtime/recovery.ts'
import { Database } from '../../src/store/db.ts'
import { Catalog } from '../../src/store/catalog.ts'
import { Scheduler } from '../../src/tasks/scheduler.ts'

for(const mode of ['local','native'] as const) {
  it.skipIf(mode==='native' && !process.env.OPEN_SANDBOX_URL)('runs two isolated '+mode+' tasks, publishes tested bundles, releases slots and resumes the same PR',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'harness-lifecycle-'))
    const source=join(dir,'source')
    await mkdir(source)
    const git=(...args:string[])=>execFileSync('git',['-C',source,'-c','user.name=Test','-c','user.email=test@example.invalid',...args],{encoding:'utf8'}).trim()
    git('init','-q','-b','main');await writeFile(join(source,'answer'),'original');git('add','.');git('commit','-qm','base')
    const base=git('rev-parse','HEAD')
    const bytes=await bundleLocal(source,base)
    const db=await Database.open(process.env.DATABASE_URL!)
    const catalog=new Catalog(db)
    const owner=randomUUID(), repo={slug:'fixture/'+owner,verify:'test -s answer',installationId:randomInt(100,2**46),baseBranch:'main',workflows:['.github/workflows/verify.yml']}
    const remote=mode==='native'?new OpenSandboxWorkspace({url:process.env.OPEN_SANDBOX_URL!,apiKey:process.env.OPEN_SANDBOX_API_KEY!,image:process.env.OPEN_SANDBOX_IMAGE!,privateEndpointHost:process.env.OPEN_SANDBOX_ENDPOINT_HOST},catalog):undefined
    const spaces=new Workspaces(catalog,dir,async()=>bytes,remote)
    const models=createModels()
    const provider=fauxProvider({provider:'fixture',models:[{id:'coding'}]})
    models.setProvider(provider.provider)
    const scripted=async (messages:{messages?:readonly unknown[]})=>{
      const transcript=messages.messages??[]
      const user=transcript.filter(m=>(m as {role?:string}).role==='user').at(-1)
      const content=JSON.stringify(user)
      const value=content.includes('failed-acceptance-test')?'ci-fixed':content.includes('SECOND')?'second':content.includes('ALPHA')?'alpha':'beta'
      const latest=transcript.at(-1) as {role?:string}
      return latest?.role==='toolResult'?fauxAssistantMessage('Finished'):fauxAssistantMessage(fauxToolCall('write',{path:'answer',content:value}),{stopReason:'toolUse'})
    }
    provider.setResponses(Array.from({length:24},()=>scripted))
    const receipts=new Map<string,string[]>()
    const prs=new Map<number,{branch:string;head:string;closed:boolean}>()
    const repository={id:12345,full_name:repo.slug}
    const reviewer={id:42,login:'reviewer',type:'User'}
    let failedPR: number | undefined
    function workflowRun() {
      const pr=prs.get(failedPR!)!
      return {id:72,run_attempt:1,status:'completed',conclusion:'failure',event:'pull_request',workflow_id:20,path:repo.workflows[0],
        head_sha:pr.head,head_branch:pr.branch,repository,head_repository:repository,
        pull_requests:[{number:failedPR,head:{ref:pr.branch,sha:pr.head,repo:repository},base:{ref:repo.baseBranch,repo:repository}}]}
    }
    const github={
      async token(){return 'fixture'},
      async api<T>(_token:string,path:string):Promise<T>{
        const route=path.slice(('/repos/'+repo.slug).length)
        if(route==='/collaborators/reviewer/permission')return {permission:'write',user:reviewer} as T
        if(route==='/actions/runs/72')return workflowRun() as T
        if(route==='/actions/runs/72/attempts/1/jobs?per_page=10')return {jobs:[{name:'failed-acceptance-test',conclusion:'failure'}]} as T
        const number=Number(route.match(/^\/pulls\/(\d+)$/)?.[1])
        const pr=prs.get(number)
        if(!pr)throw new Error('Unexpected GitHub read '+route)
        return {number,state:pr.closed?'closed':'open',merged:pr.closed,merge_commit_sha:null,user:{id:71},
          head:{ref:pr.branch,sha:pr.head,repo:repository},base:{ref:repo.baseBranch,repo:repository}} as T
      }
    }
    const secret='fixture-signing-key'
    const feedback=new Feedback(catalog,github,[repo],secret)
    async function deliver(event:string,fields:object) {
      const body=JSON.stringify({repository,installation:{id:repo.installationId},...fields})
      const signature='sha256='+createHmac('sha256',secret).update(body).digest('hex')
      const response=await feedback.receive(new Request('http://fixture.invalid/github',{method:'POST',body,
        headers:{'X-GitHub-Delivery':randomUUID(),'X-GitHub-Event':event,'X-Hub-Signature-256':signature}}))
      expect(response.status).toBe(202)
    }
    const scheduler=new Scheduler({catalog,models,workspaces:spaces,repository:()=>repo,scope:t=>t.owner_name===owner,concurrency:2,
      publish:async(task,proof,buffer,active)=>{
        await active()
        const content=await withValidatedBundle(buffer,{...proof,base},async dir=>execFileSync('git',['-C',dir,'show',proof.commit+':answer'],{encoding:'utf8'}))
        const revisions=receipts.get(task.id)??[]
        revisions.push(content);receipts.set(task.id,revisions)
        const number=task.pr_number??receipts.size
        prs.set(number,{branch:task.branch,head:proof.commit,closed:false})
        return {state:'open',number,html_url:'https://github.com/'+repo.slug+'/pull/'+number,head:{ref:task.branch,sha:proof.commit,repo:{full_name:repo.slug}},base:{ref:'main',repo:{full_name:repo.slug}}}
      }})
    try {
      const settings={owner,base,model:'fixture/coding',ttlMs:180000,ciLimit:2}
      const cardId=await catalog.addWorkItem('planner-'+owner,randomUUID(),repo.slug,'Update the answer','ALPHA')
      await catalog.dispatchWorkItem(cardId,settings)
      const [card]=await catalog.workItems([repo.slug],cardId)
      if(!card.task_id)throw new Error('Expected a dispatched factory task')
      const direct=await catalog.create({...settings,repo:repo.slug,key:randomUUID(),prompt:'BETA'})
      const ids=[{id:card.task_id},direct]
      const wait=async(id:string,phase:string)=>{
        for(let n=0;n<5000;n++){
          await scheduler.tick()
          const t=await catalog.get(id)
          if(t.phase==='attention')throw new Error(t.reason??'task needs attention')
          if(t.phase===phase&&!scheduler.active.has(id)&&!t.workspace)return t
          await sleep(25)
        }
        throw new Error('Task did not reach '+phase)
      }
      await scheduler.tick()
      expect(scheduler.active.size).toBe(2)
      const first=await wait(ids[0].id,'waiting')
      await wait(ids[1].id,'waiting')
      expect(receipts.get(first.id)).toEqual(['alpha'])
      expect(receipts.get(ids[1].id)).toEqual(['beta'])
      expect(first.checkpoint?.kind).toBe(mode)
      const [review]=await catalog.workItems([repo.slug],cardId)
      expect(review).toMatchObject({task_id:first.id,phase:'waiting',exit_code:0,pr_url:first.pr_url,published_sha:first.verification?.commit})
      const comment={action:'created',issue:{number:first.pr_number,pull_request:{}},sender:reviewer,
        comment:{id:63,user:reviewer,body:'SECOND change requested'}}
      await deliver('issue_comment',comment)
      await deliver('issue_comment',comment)
      await feedback.tick()
      const updated=await wait(first.id,'waiting')
      expect(updated.pr_number).toBe(first.pr_number)
      expect(receipts.get(first.id)).toEqual(['alpha','second'])
      failedPR=updated.pr_number!
      const failure={action:'completed',workflow_run:workflowRun()}
      await deliver('workflow_run',failure)
      await deliver('workflow_run',failure)
      await feedback.tick()
      const repaired=await wait(first.id,'waiting')
      expect(repaired.pr_number).toBe(first.pr_number)
      expect(repaired.ci_remaining).toBe(1)
      expect(receipts.get(first.id)).toEqual(['alpha','second','ci-fixed'])
      expect((await scheduler.details(repaired)).entries.filter(e=>e.kind==='pi.user')).toHaveLength(3)
      for(const t of ids){
        const current=await catalog.get(t.id)
        prs.get(current.pr_number!)!.closed=true
        await deliver('pull_request',{action:'closed',number:current.pr_number})
        await feedback.tick()
        await wait(t.id,'completed')
      }
      expect((await catalog.workItems([repo.slug],cardId))[0].phase).toBe('completed')
      if(remote){
        const deadline=Date.now()+25000
        let outstanding=0
        do {
          await scheduler.tick()
          const result=await db.transaction(c=>c.query('SELECT reference FROM app.retired_snapshots WHERE task_id=ANY($1::uuid[])',[ids.map(t=>t.id)]))
          outstanding=result.rowCount??0
          if(!outstanding)break
          await sleep(250)
        } while(Date.now()<deadline)
        expect(outstanding).toBe(0)
      }
    } finally {await scheduler.stop();await db.close();await rm(dir,{recursive:true,force:true})}
  },240000)
}
