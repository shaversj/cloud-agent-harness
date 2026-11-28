import { sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export type Repository = {
  slug: string
  baseBranch: string
  installationId: number
  verify: string
  workflows: string[]
}
export const shaPattern = /^[0-9a-f]{40}$/
export function validSlug(slug: string) {
  return (
    /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(slug) &&
    !slug.endsWith('/..') &&
    !slug.endsWith('/.')
  )
}
export class ApiError extends Error {
  readonly status: number
  constructor(status: number) {
    super('GitHub API returned HTTP ' + status)
    this.status = status
  }
}
export class GitHubApp {
  readonly id: string
  readonly keyPath: string
  constructor(id: string, keyPath: string) {
    this.id = id
    this.keyPath = keyPath
  }
  async token(repo: Repository) {
    const now = Math.floor(Date.now() / 1000)
    const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const head =
      encode({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      encode({ iat: now - 30, exp: now + 540, iss: this.id })
    const jwt =
      head +
      '.' +
      sign('RSA-SHA256', Buffer.from(head), await readFile(this.keyPath)).toString('base64url')
    const result = await this.api<{ token: string }>(
      jwt,
      '/app/installations/' + repo.installationId + '/access_tokens',
      'POST',
      { repositories: [repo.slug.split('/')[1]] },
    )
    return result.token
  }
  async api<T>(token: string, path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch('https://api.github.com' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'cloud-agent-harness',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new ApiError(response.status)
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T)
  }
  async head(repo: Repository, branch: string, token: string): Promise<string | null> {
    try {
      const ref = await this.api<{ object: { sha: string } }>(
        token,
        '/repos/' + repo.slug + '/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'),
      )
      if (!shaPattern.test(ref.object.sha)) throw new Error('Invalid GitHub ref response')
      return ref.object.sha
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null
      throw e
    }
  }
}
