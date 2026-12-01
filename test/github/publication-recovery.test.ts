import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { expect, it } from 'vitest'
import { GitHubApp } from '../../src/github/app.ts'
import { publish, UncertainPublication, withValidatedBundle } from '../../src/github/publish.ts'
import type { Pull } from '../../src/github/publish.ts'
import type { Task } from '../../src/store/catalog.ts'
import { schedulerFixture } from '../control/scheduler-fixture.ts'

it.each([true, false])('recovers a created PR and preserves reviewer edits (descriptive commit=%s)',async(descriptive)=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-github-retry-'))
  const git=(...args:string[])=>execFileSync('git',['-C',dir,'-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{encoding:'utf8'}).trim()
  try{
    git('init','-q','-b','main');await writeFile(join(dir,'value'),'base');git('add','.');git('commit','-qm','base')
    const base=git('rev-parse','HEAD')
    await writeFile(join(dir,'value'),'tested')
    const subject = descriptive ? 'Keep the tested value' : 'Apply requested change'
    git('commit','-qam',subject, ...(descriptive ? ['-m','Preserve the value during conversion.'] : []))
    const commit=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}')
    git('bundle','create',join(dir,'export'),'HEAD')
    const bytes=await readFile(join(dir,'export'))
    const repo={slug:'fixture/test',baseBranch:'main',installationId:1,verify:'test',workflows:[]}
    const task={base_sha:base,branch:'agent/fixture',published_sha:null,pr_number:null} as Task
    const proof={commit,tree,command:'test',exitCode:0,output:'pass'}
    const pr:Pull={number:22,html_url:'https://github.com/fixture/test/pull/22',state:'open',head:{ref:task.branch,sha:commit,repo:{full_name:repo.slug}},base:{repo:{full_name:repo.slug},ref:repo.baseBranch}}
    let creates=0,patches=0,remoteHead=commit
    class FixtureApp extends GitHubApp{
      override async token(){return 'fixture'}
      override async head(){return remoteHead}
      override async api<T>(_token:string,_path:string,method='GET',payload?: {title?: string; body?: string}):Promise<T>{
        if(method==='GET')return (creates?[pr]:[]) as T
        if (payload?.body !== undefined) pr.body = payload.body
        if (payload?.title !== undefined) pr.title = payload.title
        if(method==='POST'){creates++;throw new TypeError('lost reply')}
        patches++
        return pr as T
      }
    }
    const app=new FixtureApp('1','unused')
    await expect(publish(app,repo,task,proof,bytes,async()=>{})).rejects.toBeInstanceOf(UncertainPublication)
    expect(pr.title).toBe(descriptive ? subject : 'Update value')
    expect(pr.body).toContain(descriptive ? 'Preserve the value during conversion.' : 'value |')
    expect(pr.body).toContain('## Verification')
    expect(pr.body).toContain(commit)
    expect((await publish(app,repo,task,proof,bytes,async()=>{})).number).toBe(22)
    expect(creates).toBe(1)
    expect(patches).toBe(0)
    pr.title='Reviewer title'
    pr.body='Reviewer introduction\n\n' + pr.body!.slice(pr.body!.indexOf('<!-- factory:verification -->')).replace(commit,base) + '\n\nReviewer checklist'
    await publish(app,repo,task,proof,bytes,async()=>{})
    expect(pr.title).toBe('Reviewer title')
    expect(pr.body).toMatch(/^Reviewer introduction[\s\S]+Reviewer checklist$/)
    expect(pr.body?.match(/## Verification/g)).toHaveLength(1)
    expect(pr.body).toContain(commit)
    expect(pr.body).not.toContain(base)
    pr.title='Agent change for ' + repo.slug
    pr.body='Verification command\n\n    test\n\nExit code 0 for commit ' + base + '.'
    await publish(app,repo,task,proof,bytes,async()=>{})
    expect(pr.body).toContain('## Summary')
    expect(pr.body).not.toContain(base)
    expect(pr.title).toBe(descriptive ? subject : 'Update value')
    remoteHead='b'.repeat(40)
    await expect(publish(app,repo,task,proof,bytes,async()=>{})).rejects.toThrow(/branch changed/)
    pr.state='closed'
    expect((await publish(app,repo,task,proof,bytes,async()=>{})).state).toBe('closed')
  }finally{await rm(dir,{recursive:true,force:true})}
})

it('commits only the public PR fields from the settled coding reply', async () => {
  const f = await schedulerFixture(1)
  const id = await f.submit('An internal task instruction')
  let message: string | undefined
  f.scheduler.services.publish = async (task, proof, bundle) => {
    message = await withValidatedBundle(bundle, {base:task.base_sha,commit:proof.commit,tree:proof.tree},
      async dir => execFileSync('git', ['-C',dir,'log','-1','--format=%B',proof.commit], {encoding:'utf8'}).trim())
    const repo = {full_name: task.repository}
    return {number: 1, html_url: 'https://github.com/fixture/repo/pull/1', state: 'open',
      head: {ref: task.branch, sha: proof.commit, repo}, base: {ref:'main',repo}}
  }
  f.model.setResponses([
    fauxAssistantMessage(fauxToolCall('write', {path:'answer',content:'updated'}), {stopReason:'toolUse'}),
    fauxAssistantMessage('Private handoff notes\n\nPR title: Update the answer\nPR summary: Keep the answer consistent for readers.'),
  ])
  await f.until('Published the described change', async () => (await f.catalog.get(id)).phase === 'waiting')
  expect(message).toBe('Update the answer\n\nKeep the answer consistent for readers.')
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
