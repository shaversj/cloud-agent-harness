import { createPrivateKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { validSlug } from './github/app.ts'
import type { Repository } from './github/app.ts'
import type { User } from './http/auth.ts'

function value(key: string) {
  const s = process.env[key]
  if (!s?.trim()) throw new Error('Set ' + key)
  return s
}
function integer(key: string, fallback: number, min: number, max: number) {
  const n = Number(process.env[key] ?? fallback)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid ' + key)
  return n
}
export async function configuration() {
  const doc = JSON.parse(await readFile(value('HARNESS_CONFIG'), 'utf8'))
  if (
    !Array.isArray(doc.repositories) ||
    !Array.isArray(doc.users) ||
    !doc.repositories.length ||
    !doc.users.length
  )
    throw new Error('Configure users and repositories')
  const repos: Repository[] = doc.repositories.map((r: Repository) => {
    if (
      !r ||
      typeof r.slug !== 'string' ||
      !validSlug(r.slug) ||
      typeof r.baseBranch !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/.test(r.baseBranch) ||
      !Number.isSafeInteger(r.installationId) ||
      r.installationId <= 0 ||
      typeof r.verify !== 'string' ||
      !r.verify.trim() ||
      !Array.isArray(r.workflows) ||
      !r.workflows.every((x) => typeof x === 'string')
    )
      throw new Error('Invalid repository configuration')
    return r
  })
  const users: User[] = doc.users.map(
    (u: { name: string; passwordEnv: string; repositories: string[] }) => {
      if (
        !u ||
        !/^[A-Za-z0-9_-]+$/.test(u.name) ||
        u.name === 'local' ||
        !/^HARNESS_USER_[A-Z0-9_]+_PASSWORD$/.test(u.passwordEnv) ||
        !Array.isArray(u.repositories) ||
        u.repositories.some((s) => !repos.some((r) => r.slug === s))
      )
        throw new Error('Invalid user configuration')
      return { name: u.name, password: value(u.passwordEnv), repositories: u.repositories }
    },
  )
  if (
    new Set(users.map((u) => u.name)).size !== users.length ||
    new Set(repos.map((r) => r.slug.toLowerCase())).size !== repos.length
  )
    throw new Error('Duplicate config entries')
  const hosts = doc.dependencyHosts ?? []
  if (!Array.isArray(hosts) || !hosts.every((x) => typeof x === 'string'))
    throw new Error('Invalid dependencyHosts configuration')
  const appId = value('GITHUB_APP_ID'),
    keyPath = value('GITHUB_APP_KEY_FILE')
  if (!/^[1-9][0-9]*$/.test(appId)) throw new Error('Invalid GitHub App ID')
  if (createPrivateKey(await readFile(keyPath)).asymmetricKeyType !== 'rsa')
    throw new Error('GitHub App requires an RSA signing key')
  return {
    users,
    repos,
    dependencyHosts: hosts as string[],
    database: value('DATABASE_URL'),
    data: resolve(process.env.HARNESS_DATA_DIR ?? '.data'),
    port: integer('PORT', 3000, 1, 65535),
    concurrency: integer('HARNESS_CONCURRENCY', 2, 1, 32),
    ttlMs: integer('HARNESS_TASK_TTL_SECONDS', 3600, 10, 86400) * 1000,
    ciLimit: integer('HARNESS_CI_LIMIT', 2, 0, 100),
    appId,
    keyPath,
    webhook: value('GITHUB_WEBHOOK_SECRET'),
    remote: {
      url: value('OPENSANDBOX_URL'),
      apiKey: value('OPENSANDBOX_API_KEY'),
      image: value('WORKSPACE_IMAGE'),
      privateEndpointHost: value('OPENSANDBOX_PRIVATE_ENDPOINT_HOST'),
    },
  }
}
