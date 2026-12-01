import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { getOrThrow } from '@earendil-works/pi-durable/env'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { shaPattern } from '../github/app.ts'
import { MAX_BUNDLE } from '../github/publish.ts'
import type { Verification } from '../store/catalog.ts'

export function scrub(text: string) {
  return text
    .replace(/(Bearer|Basic) [\w+./=:-]+/gi, '$1 [redacted]')
    .replace(/(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(\b[\w]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[\w]*\s*[=:]\s*)[^\s,]+/gi, '$1[redacted]')
}

export function scrubPublicText(text: string) {
  return scrub(text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/("(?:[^"]*(?:password|token|secret|api[_-]?key)[^"]*)"\s*:\s*")[^"]*"/gi, '$1[redacted]"'))
}

export function publicCommitMessage(reply: string) {
  const fields = /(?:^|\n)PR title: ([^\n]{1,120})\nPR summary: ([^\n]{1,1500})$/u.exec(reply.trimEnd().replaceAll('\r\n', '\n'))
  if (!fields) return
  const title = fields[1].trim(), summary = fields[2].trim()
  const message = title + '\n\n' + summary
  if (title && summary && !/[\u0000-\u001f]/u.test(title + summary) && scrubPublicText(message) === message) return message
}

export async function shell(env: ExecutionEnv, command: string | readonly string[], timeout = 120) {
  let output = ''
  const result = getOrThrow(
    await env.exec(
      command,
      {
        cwd: env.cwd,
        timeout,
        onOutput: (text) => {
          output = (output + text).slice(-16384)
        },
      },
      ctx,
    ),
  )
  return { exitCode: result.exitCode, output: scrub(output.trim()) }
}
async function checked(env: ExecutionEnv, command: string | readonly string[]) {
  const result = await shell(env, command)
  if (result.exitCode !== 0)
    throw new Error('Workspace Git operation failed: ' + result.output.slice(-1024))
  return result.output
}
export async function importSeed(env: ExecutionEnv, bytes: Buffer, base: string) {
  if (!shaPattern.test(base)) throw new Error('Invalid base revision')
  const file = '/tmp/harness-seed-' + randomUUID() + '.bundle'
  getOrThrow(await env.writeFile(file, bytes, ctx))
  try {
    await checked(env, ['git', 'init', '--quiet', '.'])
    await checked(env, ['git', '-c', 'core.hooksPath=/dev/null', 'fetch', '--no-tags', file, 'HEAD'])
    await checked(env, ['git', '-c', 'core.hooksPath=/dev/null', 'checkout', '-B', 'task', base])
    if ((await checked(env, ['git', 'rev-parse', 'HEAD'])) !== base)
      throw new Error('Seed checkout does not match base')
  } finally {
    await shell(env, ['rm', '-f', '--', file])
  }
}

export async function verify(
  env: ExecutionEnv,
  command: string,
  base: string,
  commitMessage?: string,
): Promise<{ proof: Verification; empty: boolean }> {
  if (!shaPattern.test(base)) throw new Error('Invalid base revision')
  await checked(env, ['git', '-c', 'core.hooksPath=/dev/null', 'add', '-A'])
  const staged = await shell(env, ['git', 'diff', '--cached', '--quiet'])
  if (staged.exitCode === 1)
    await checked(env, [
      'git',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'user.name=Cloud Agent',
      '-c',
      'user.email=cloud-agent@localhost',
      'commit',
      '-qm',
      commitMessage ?? 'Apply requested change',
    ])
  else if (staged.exitCode !== 0) throw new Error('Cannot inspect staged changes')
  const commit = await checked(env, ['git', 'rev-parse', 'HEAD'])
  const tree = await checked(env, ['git', 'rev-parse', 'HEAD^{tree}'])
  if (![commit, tree].every((id) => shaPattern.test(id))) throw new Error('Unexpected Git object ID')
  const result = await shell(env, command)
  if (
    (await checked(env, ['git', 'rev-parse', 'HEAD'])) !== commit ||
    (await checked(env, ['git', 'status', '--porcelain', '--untracked-files=normal']))
  )
    throw new Error('Verification changed the tested checkout')
  const baseTree = await checked(env, ['git', 'rev-parse', base + '^{tree}'])
  return { proof: { command, ...result, commit, tree }, empty: baseTree === tree }
}

export async function exportBundle(env: ExecutionEnv) {
  const file = '/tmp/harness-publish-' + randomUUID() + '.bundle'
  try {
    await checked(env, ['git', 'bundle', 'create', file, 'HEAD'])
    const reader = getOrThrow(await env.openBinaryReader(file, { noFollow: true }, ctx))
    try {
      const info = getOrThrow(await reader.info(ctx))
      if (info.size <= 0 || info.size > MAX_BUNDLE) throw new Error('Git bundle exceeds size limit')
      const chunks: Buffer[] = []
      for (let pos = 0; pos < info.size; ) {
        const part = getOrThrow(await reader.read(pos, Math.min(256 * 1024, info.size - pos), ctx))
        if (!part.length) throw new Error('Truncated Git bundle')
        chunks.push(Buffer.from(part))
        pos += part.length
      }
      return Buffer.concat(chunks)
    } finally {
      await reader.close(ctx)
    }
  } finally {
    await shell(env, ['rm', '-f', '--', file])
  }
}
