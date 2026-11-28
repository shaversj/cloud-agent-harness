import { execFileSync, spawn } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { LocalCheckpoints } from '../../src/workspaces/checkpoint.ts'

const scratch: string[] = []
afterEach(async () => { for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-agent-checkpoint-'))
  scratch.push(dir)
  const checkout = join(dir, 'checkout')
  await mkdir(checkout)
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args])
  git(checkout, 'init', '--quiet')
  await writeFile(join(checkout, '.gitignore'), 'input.ignore\n')
  await writeFile(join(checkout, 'removed'), 'original')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '--quiet', '-m', 'unpublished')
  return { dir, checkout, git, store: new LocalCheckpoints(join(dir, 'archives')) }
}
it('restores an unpublished commit, index, dirty binary and ignored inputs without the source checkout', async () => {
  const { dir, checkout, git, store } = await fixture()
  const head = git(checkout, 'rev-parse', 'HEAD')
  const staged = Buffer.from([0, 255, 99])
  await writeFile(join(checkout, 'binary'), staged)
  git(checkout, 'add', 'binary')
  await writeFile(join(checkout, 'binary'), Buffer.from([1, 2, 128]))
  await writeFile(join(checkout, 'input.ignore'), 'needed')
  await writeFile(join(checkout, 'script'), 'untracked')
  await chmod(join(checkout, 'script'), 0o755)
  await symlink('script', join(checkout, 'link'))
  await unlink(join(checkout, 'removed'))
  const ref = await store.capture(checkout)
  await rm(checkout, { recursive: true })
  const restored = join(dir, 'restored')
  await store.restore(ref, restored)
  expect(git(restored, 'rev-parse', 'HEAD')).toEqual(head)
  expect(git(restored, 'show', ':binary')).toEqual(staged)
  expect(await readFile(join(restored, 'binary'))).toEqual(Buffer.from([1, 2, 128]))
  expect(await readFile(join(restored, 'input.ignore'), 'utf8')).toBe('needed')
  expect((await lstat(join(restored, 'script'))).mode & 0o111).toBe(0o111)
  expect(await readlink(join(restored, 'link'))).toBe('script')
  await expect(lstat(join(restored, 'removed'))).rejects.toMatchObject({code: 'ENOENT'})
})
it('rejects corrupt archives, existing restore destinations and oversized captures', async () => {
  const { dir, checkout, store } = await fixture()
  const ref = await store.capture(checkout)
  await expect(store.restore(ref, checkout)).rejects.toThrow()
  await expect(new LocalCheckpoints(join(dir, 'archives'), 5).capture(checkout)).rejects.toThrow(/limit/)
  await writeFile(join(dir, 'archives', ref), 'truncated')
  await expect(store.restore(ref, join(dir, 'other'))).rejects.toThrow(/digest/)
  await expect(lstat(join(dir, 'other'))).rejects.toMatchObject({code: 'ENOENT'})
})
it('rejects external symlinks and names credential exclusions before acknowledging edits', async () => {
  const { checkout, store } = await fixture()
  await symlink('../outside', join(checkout, 'outside'))
  await expect(store.capture(checkout)).rejects.toThrow(/symlink/)
  await unlink(join(checkout, 'outside'))
  await writeFile(join(checkout, '.env'), 'dummy fixture')
  await expect(store.capture(checkout)).rejects.toThrow(/\.env/)
})

it('holds the previous archive while a detached process still has the checkout open',async()=>{
  const {dir,checkout,store}=await fixture()
  const original=await store.capture(checkout)
  const child=spawn(process.execPath,['-e','process.stdout.write("ready");setInterval(()=>{},1000)'],{cwd:checkout,detached:true,stdio:['ignore','pipe','ignore']})
  const done=once(child,'exit')
  try {
    await once(child.stdout,'data')
    await expect(store.capture(checkout)).rejects.toThrow(/process still has/)
    await store.restore(original,join(dir,'verified'))
  } finally {child.kill();await done}
})
