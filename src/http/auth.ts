import { createHash, timingSafeEqual } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'

export type User = { name:string; password:string; repositories:string[] }
export type AppEnv = { Variables:{ user:User } }

export function authenticate(users:User[]):MiddlewareHandler<AppEnv> {
  const digest = (value:string) => createHash('sha256').update(value).digest()
  const credentials = users.map(user => ({ user, hash:digest(user.name + ':' + user.password) }))
  return async (c,next) => {
    const match = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(c.req.header('Authorization') ?? '')
    const presented = digest(match ? Buffer.from(match[1], 'base64').toString('utf8') : '')
    const identity = credentials.find(item => timingSafeEqual(item.hash, presented))
    if (!match || !identity) {
      c.header('WWW-Authenticate', 'Basic realm="Cloud Agent", charset="UTF-8"')
      return c.json({error:'Authentication required'}, 401)
    }
    c.set('user', identity.user)
    await next()
  }
}

export const sameOriginWrite:MiddlewareHandler<AppEnv> = async (c,next) => {
  if (['GET','HEAD','OPTIONS'].includes(c.req.method)) return next()
  const origin = c.req.header('Origin')
  const target = new URL(c.req.url)
  // TLS may terminate at a proxy. Preserve the Host header there and never trust
  // client-supplied forwarding headers to identify the application's origin.
  const origins = [target.origin, 'https://' + target.host]
  const site = c.req.header('Sec-Fetch-Site')
  if (c.req.header('X-Requested-With') !== 'cloud-agent-harness'
    || (origin !== undefined && !origins.includes(origin))
    || (site !== undefined && site !== 'same-origin' && site !== 'none')) {
    return c.json({error:'Same-origin API request required'}, 403)
  }
  await next()
}
