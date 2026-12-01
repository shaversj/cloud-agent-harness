import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ApiError, GitHubApp, shaPattern } from './app.ts'
import type { Repository } from './app.ts'
import type { Task, Verification } from '../store/catalog.ts'

const run = promisify(execFile)
export const MAX_BUNDLE = 64 * 1024 * 1024
async function git(dir: string, args: string[], token?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https:file',
  }
  if (token) {
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraHeader'
    env.GIT_CONFIG_VALUE_0 =
      'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64')
  }
  try {
    const result = await run(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'protocol.ext.allow=never',
        '-c',
        'http.followRedirects=false',
        '-c',
        'fetch.fsckObjects=true',
        '-C',
        dir,
        ...args,
      ],
      { env, maxBuffer: 4 * 1024 * 1024, timeout: 90000 },
    )
    return result.stdout.trim()
  } catch (error) {
    throw new Error(
      'Git ' + args[0] + ' failed (exit ' + String((error as NodeJS.ErrnoException).code) + ')',
    )
  }
}
export async function withValidatedBundle<T>(
  bytes: Buffer,
  proof: { base: string; commit: string; tree: string },
  action: (dir: string) => Promise<T>,
) {
  if (
    !bytes.length ||
    bytes.length > MAX_BUNDLE ||
    ![proof.base, proof.commit, proof.tree].every((s) => shaPattern.test(s))
  )
    throw new Error('Invalid bundle handoff')
  const dir = await mkdtemp(join(tmpdir(), 'cloud-git-publish-'))
  try {
    await git(dir, ['init', '--bare', '--quiet'])
    const bundle = join(dir, 'incoming.bundle')
    await writeFile(bundle, bytes, { mode: 0o600 })
    await git(dir, ['bundle', 'verify', bundle])
    const heads = (await git(dir, ['bundle', 'list-heads', bundle, 'HEAD'])).split(/\s+/)
    if (heads.length !== 2 || heads[0] !== proof.commit || heads[1] !== 'HEAD')
      throw new Error('Bundle head differs from tested commit')
    await git(dir, ['fetch', '--no-tags', '--no-write-fetch-head', bundle, 'HEAD:refs/heads/verified'])
    if ((await git(dir, ['rev-parse', 'refs/heads/verified^{tree}'])) !== proof.tree)
      throw new Error('Bundle tree differs from tested tree')
    await git(dir, ['merge-base', '--is-ancestor', proof.base, proof.commit])
    return await action(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
export async function seedBundle(repo: Repository, base: string, token: string): Promise<Buffer> {
  if (!shaPattern.test(base)) throw new Error('Invalid repository base')
  const dir = await mkdtemp(join(tmpdir(), 'cloud-git-seed-'))
  try {
    await git(dir, ['init', '--bare', '--quiet'])
    await git(
      dir,
      ['fetch', '--no-tags', 'https://github.com/' + repo.slug + '.git', base + ':refs/heads/base'],
      token,
    )
    await git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/base'])
    const bundle = join(dir, 'seed.bundle')
    await git(dir, ['bundle', 'create', bundle, 'HEAD'])
    const bytes = await readFile(bundle)
    if (bytes.length > MAX_BUNDLE) throw new Error('Seed bundle exceeds transfer limit')
    return bytes
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export type Pull = {
  number: number
  html_url: string
  title?: string
  body?: string | null
  state: 'open' | 'closed'
  head: { ref: string; sha: string; repo: { full_name: string } | null }
  base: { ref: string; repo: { full_name: string } }
}
export class UncertainPublication extends Error {}

async function describeChange(dir: string, base: string, commit: string) {
  // Large commit messages needn't block publication. The verified diff still describes the scope.
  const size = Number(await git(dir, ['cat-file', '-s', commit]))
  const message = size <= 64 * 1024 ? await git(dir, ['log', '-1', '--format=%s%n%n%b', commit]) : ''
  const [subject, paragraph] = message.split(/\n\s*\n/)
  const title = subject === 'Apply requested change' ? '' : subject.slice(0, 120)
  if (title && paragraph && !/^[\w-]+-by:/i.test(paragraph))
    return { title, summary: paragraph.slice(0, 1500).replaceAll('&', '&amp;').replaceAll('<', '&lt;') }

  const stat = await git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--stat=90,60,8', base, commit])
  if (!stat) return { title: title || 'Restore the base revision', summary: 'The tested tree matches the task base.' }
  const statLines = stat.split('\n')
  const firstPath = statLines[0].split(/\s+\|\s+/)[0].trim()
  return {
    title: title || 'Update ' + firstPath + (statLines.length > 2 ? ' and related files' : ''),
    summary: 'Changed files compared with the task base\n\n    ' + stat.replaceAll('\n', '\n    '),
  }
}

const verificationStart = '<!-- factory:verification -->'
const verificationEnd = '<!-- /factory:verification -->'

function pullBody(existing: string, summary: string, proof: Verification) {
  const verification = [
    verificationStart, '## Verification', '',
    '    ' + proof.command.replaceAll('\n', '\n    '), '',
    'Exit code ' + proof.exitCode + ' for commit `' + proof.commit + '`.', verificationEnd,
  ].join('\n')
  const start = existing.indexOf(verificationStart)
  const end = existing.indexOf(verificationEnd, start + verificationStart.length)
  if (start >= 0 && end >= 0)
    return existing.slice(0, start) + verification + existing.slice(end + verificationEnd.length)
  // Old Factory bodies contained only the verification receipt. Keep any reviewer-written prose.
  const legacy = /^Verification command\n\n(?:    [^\n]*\n)+\nExit code \d+ for commit [0-9a-f]{40}\.$/.test(existing.trim())
  const introduction = existing.trim() && !legacy ? existing : '## Summary\n\n' + summary
  return introduction + '\n\n' + verification
}

export async function matchingPull(app: GitHubApp, repo: Repository, task: Task, token: string) {
  const query = new URLSearchParams({
    state: 'all',
    head: repo.slug.split('/')[0] + ':' + task.branch,
    base: repo.baseBranch,
    per_page: '100',
  })
  const matches = await app.api<Pull[]>(token, '/repos/' + repo.slug + '/pulls?' + query)
  const valid = matches.filter(
    (pr) =>
      pr.head.repo?.full_name.toLowerCase() === repo.slug.toLowerCase() &&
      pr.base.repo.full_name.toLowerCase() === repo.slug.toLowerCase() &&
      pr.head.ref === task.branch &&
      pr.base.ref === repo.baseBranch,
  )
  if (valid.length > 1 || (task.pr_number && valid[0]?.number !== task.pr_number))
    throw new Error('Pull request binding changed')
  return valid[0] ?? null
}

export async function publish(
  app: GitHubApp,
  repo: Repository,
  task: Task,
  proof: Verification,
  bytes: Buffer,
  checkActive: () => Promise<void>,
) {
  const token = await app.token(repo)
  const origin = '/repos/' + repo.slug
  const base = repo.baseBranch
  const existing = await matchingPull(app, repo, task, token)
  if (existing?.state === 'closed') return existing
  const description = await withValidatedBundle(
    bytes,
    { base: task.base_sha, commit: proof.commit, tree: proof.tree },
    async (dir) => {
      const description = await describeChange(dir, task.base_sha, proof.commit)
      const head = await app.head(repo, task.branch, token)
      if (head === proof.commit) return description
      if (head !== task.published_sha) throw new Error('Task branch changed on GitHub')
      if (head) await git(dir, ['merge-base', '--is-ancestor', head, proof.commit])
      await checkActive()
      if (existing && (await matchingPull(app, repo, task, token))?.state !== 'open')
        throw new UncertainPublication('Pull request state changed during publication')
      try {
        await git(
          dir,
          [
            'push',
            '--force-with-lease=refs/heads/' + task.branch + ':' + (head ?? ''),
            'https://github.com/' + repo.slug + '.git',
            proof.commit + ':refs/heads/' + task.branch,
          ],
          token,
        )
      } catch (cause) {
        throw new UncertainPublication('Push outcome requires GitHub reconciliation', { cause })
      }
      return description
    },
  )
  await checkActive()
  const observed = await matchingPull(app, repo, task, token)
  if (observed?.state === 'closed') return observed
  if ((await app.head(repo, task.branch, token)) !== proof.commit)
    throw new Error('Published branch no longer matches the tested revision')
  await checkActive()
  const body = pullBody(observed?.body ?? '', description.summary, proof)
  try {
    if (observed) {
      const updateTitle = observed.title === 'Agent change for ' + repo.slug
      if (observed.body === body && !updateTitle) return observed
      return await app.api<Pull>(token, origin + '/pulls/' + observed.number, 'PATCH', {
        body, ...(updateTitle ? { title: description.title } : {}),
      })
    }
    return await app.api<Pull>(token, origin + '/pulls', 'POST', {
      head: task.branch,
      base,
      title: description.title,
      body,
    })
  } catch (cause) {
    if (cause instanceof ApiError && cause.status < 500 && ![409, 422, 429].includes(cause.status))
      throw cause
    throw new UncertainPublication('Pull request write requires GitHub reconciliation', { cause })
  }
}
