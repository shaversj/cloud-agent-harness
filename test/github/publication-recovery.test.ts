import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { expect, it } from 'vitest'
import { GitHubApp } from '../../src/github/app.ts'
import { publish, UncertainPublication } from '../../src/github/publish.ts'
import type { Pull } from '../../src/github/publish.ts'
import type { Task } from '../../src/store/catalog.ts'
import { schedulerFixture } from '../control/scheduler-fixture.ts'

it('adopts an already-pushed commit and one previously created PR after both replies were lost',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-github-retry-'))
  const git=(...args:string[])=>execFileSync('git',['-C',dir,'-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{encoding:'utf8'}).trim()
  try{
    git('init','-q','-b','main');await writeFile(join(dir,'value'),'base');git('add','.');git('commit','-qm','base')
    const base=git('rev-parse','HEAD')
    await writeFile(join(dir,'value'),'tested');git('commit','-qam','verified')
    const commit=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}')
    git('bundle','create',join(dir,'export'),'HEAD')
    const bytes=await readFile(join(dir,'export'))
    const repo={slug:'fixture/test',baseBranch:'main',installationId:1,verify:'test',workflows:[]}
    const task={base_sha:base,branch:'agent/fixture',published_sha:null,pr_number:null} as Task
    const proof={commit,tree,command:'test',exitCode:0,output:'pass'}
    const pr:Pull={number:22,html_url:'https://github.com/fixture/test/pull/22',state:'open',head:{ref:task.branch,sha:commit,repo:{full_name:repo.slug}},base:{repo:{full_name:repo.slug},ref:repo.baseBranch}}
    let creates=0,remoteHead=commit
    class FixtureApp extends GitHubApp{
      override async token(){return 'fixture'}
      override async head(){return remoteHead}
      override async api<T>(_token:string,_path:string,method='GET'):Promise<T>{
        if(method==='GET')return (creates?[pr]:[]) as T
        if(method==='POST'){creates++;throw new TypeError('lost reply')}
        return pr as T
      }
    }
    const app=new FixtureApp('1','unused')
    await expect(publish(app,repo,task,proof,bytes,async()=>{})).rejects.toBeInstanceOf(UncertainPublication)
    expect((await publish(app,repo,task,proof,bytes,async()=>{})).number).toBe(22)
    expect(creates).toBe(1)
    remoteHead='b'.repeat(40)
    await expect(publish(app,repo,task,proof,bytes,async()=>{})).rejects.toThrow(/branch changed/)
    pr.state='closed'
    expect((await publish(app,repo,task,proof,bytes,async()=>{})).state).toBe('closed')
  }finally{await rm(dir,{recursive:true,force:true})}
})

it.each([false, true])('records only a confirmed revision when a PR closes mid-publication (pushed=%s)', async pushed => {
  const f = await schedulerFixture(1)
  const id = await f.submit('Change the answer')
  const task = await f.catalog.get(id)
  await f.db.transaction(c => c.query('UPDATE app.tasks SET pr_number=22,published_sha=base_sha WHERE id=$1', [id]))
  let tested: string | undefined
  f.scheduler.services.publish = async (current, proof) => {
    tested = proof.commit
    const repo = {full_name: current.repository}
    return {number: 22, html_url: 'https://github.com/fixture/repo/pull/22', state: 'closed',
      head: {ref: current.branch, sha: pushed ? proof.commit : task.base_sha, repo}, base: {ref: 'main', repo}}
  }
  f.model.setResponses([
    fauxAssistantMessage(fauxToolCall('write', {path: 'answer', content: 'changed'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('Changed the answer'),
  ])
  await f.until('Closed pull request settled', async () => (await f.catalog.get(id)).phase === 'completed' && !f.scheduler.active.size)
  expect(tested).toBeTruthy()
  expect(tested).not.toBe(task.base_sha)
  expect((await f.catalog.get(id)).published_sha).toBe(pushed ? tested : task.base_sha)
  expect(await f.catalog.pending(id)).toEqual([])
})
