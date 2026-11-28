import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GitHubApp, validSlug } from '../../src/github/app.ts'
import { publish, seedBundle } from '../../src/github/publish.ts'
import type { Task } from '../../src/store/catalog.ts'

it.skipIf(process.env.RUN_LIVE_GITHUB!=='1')('publishes one reviewable fixture commit to the explicitly selected GitHub integration repository',async()=>{
  const slug=process.env.GITHUB_TEST_REPOSITORY??''
  const id=Number(process.env.GITHUB_TEST_INSTALLATION_ID)
  if(!validSlug(slug)||!Number.isSafeInteger(id)||id<=0||!process.env.GITHUB_APP_KEY_FILE||!process.env.GITHUB_APP_ID)throw new Error('Set an explicitly authorized repository, installation ID and GitHub App credentials')
  const repo={slug,installationId:id,baseBranch:process.env.GITHUB_TEST_BASE??'main',verify:'git diff --check',workflows:[]}
  const app=new GitHubApp(process.env.GITHUB_APP_ID,process.env.GITHUB_APP_KEY_FILE)
  const base=await app.head(repo,repo.baseBranch,await app.token(repo))
  if(!base)throw new Error('Test repository needs an existing base branch')
  const dir=await mkdtemp(join(tmpdir(),'harness-live-pr-'))
  const run=randomUUID()
  try {
    await writeFile(join(dir,'origin.bundle'),await seedBundle(repo,base,await app.token(repo)))
    const treeDir=join(dir,'checkout')
    execFileSync('git',['-c','core.hooksPath=/dev/null','clone','-q','--',join(dir,'origin.bundle'),treeDir])
    const git=(...args:string[])=>execFileSync('git',['-C',treeDir,'-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false','-c','user.name=Cloud Agent','-c','user.email=test@example.invalid',...args],{encoding:'utf8'}).trim()
    await writeFile(join(treeDir,'harness-smoke-'+run+'.txt'),'GitHub App smoke test\n')
    git('add','--','harness-smoke-'+run+'.txt');git('diff','--cached','--check');git('commit','-qm','Verify harness publication')
    const commit=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}')
    git('bundle','create',join(dir,'result.bundle'),'HEAD')
    const proof={commit,tree,command:'git diff --cached --check',exitCode:0,output:''}
    const task={base_sha:base,branch:'agent/smoke-'+run,published_sha:null,pr_number:null} as Task
    const bytes=await readFile(join(dir,'result.bundle'))
    const pr=await publish(app,repo,task,proof,bytes,async()=>{})
    expect((await publish(app,repo,{...task,pr_number:pr.number,published_sha:commit},proof,bytes,async()=>{})).number).toBe(pr.number)
    console.info('Live integration PR',pr.html_url)
  } finally {await rm(dir,{recursive:true,force:true})}
},150000)
