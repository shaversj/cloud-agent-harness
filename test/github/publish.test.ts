import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { withValidatedBundle } from '../../src/github/publish.ts'
import { publicCommitMessage } from '../../src/tasks/verification.ts'

it('omits private replies and credentials when selecting a public commit message', () => {
  expect(publicCommitMessage('Private notes for the operator.')).toBeUndefined()
  expect(publicCommitMessage('PR title: Configure service\nPR summary: Use API_KEY=fixture-private-value')).toBeUndefined()
  expect(publicCommitMessage('PR title: Add setup\nPR summary: Document setup\nOperator notes follow.')).toBeUndefined()
})

it('imports only the expected commit and tree and rejects an inconsistent handoff',async()=>{
  const root=await mkdtemp(join(tmpdir(),'harness-bundle-'))
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Test','-c','user.email=test@example.invalid',...args],{encoding:'utf8'}).trim()
  try {
    git('init','-q','-b','fixture')
    await writeFile(join(root,'example'),'ok')
    git('add','example')
    git('commit','-qm','base')
    const base=git('rev-parse','HEAD')
    await writeFile(join(root,'example'),'tested')
    git('commit','-qam','task')
    const commit=git('rev-parse','HEAD'), tree=git('rev-parse','HEAD^{tree}')
    git('bundle','create',join(root,'output.bundle'),'HEAD')
    const bytes=await readFile(join(root,'output.bundle'))
    const proof={base,commit,tree}
    expect(await withValidatedBundle(bytes,proof,async dir=>execFileSync('git',['-C',dir,'cat-file','-p',commit+':example'],{encoding:'utf8'}))).toBe('tested')
    await expect(withValidatedBundle(bytes,{...proof,tree:'0'.repeat(40)},async()=>{})).rejects.toThrow()
    await expect(withValidatedBundle(bytes.subarray(0,40),proof,async()=>{})).rejects.toThrow()
  } finally { await rm(root,{recursive:true,force:true}) }
})
