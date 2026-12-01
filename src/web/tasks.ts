import { readFile } from 'node:fs/promises'
import type { Hono } from 'hono'
import type { AppEnv } from '../http/auth.ts'

export function serveWeb(app:Hono<AppEnv>) {
  const root = new URL('./',import.meta.url)
  const page = () => readFile(new URL('index.html',root),'utf8')
  app.get('/',async c=>c.html(await page()))
  app.get('/factory',async c=>c.html(await page()))
  app.get('/tasks/:id',async c=>c.html(await page()))
  app.get('/assets/conversation.js', async c => c.body(
    await readFile(new URL('../../dist/web/conversation.js', root)), 200, {'Content-Type':'text/javascript; charset=utf-8'},
  ))
  app.get('/app.js',async c=>c.body(await readFile(new URL('app.js',root),'utf8'),200,{'Content-Type':'text/javascript; charset=utf-8'}))
  app.get('/app.css',async c=>c.body(await readFile(new URL('app.css',root),'utf8'),200,{'Content-Type':'text/css; charset=utf-8'}))
}
