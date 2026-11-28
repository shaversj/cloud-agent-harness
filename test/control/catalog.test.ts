import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Catalog } from '../../src/store/catalog.ts'
import { Database } from '../../src/store/db.ts'

let db: Database
let catalog: Catalog
beforeAll(async () => { db = await Database.open(process.env.DATABASE_URL!); catalog = new Catalog(db) })
afterAll(async () => { await db?.close() })
it('idempotently accepts a task and fences conflicting inputs and checkpoint owners', async () => {
  const data = { owner:'fixture', key:randomUUID(), repo:'local', base:'0'.repeat(40), model:'minimax/MiniMax-M3', prompt:'Change greeting', ttlMs:60000, ciLimit:2 }
  const first = await catalog.create(data)
  expect((await catalog.create(data)).id).toBe(first.id)
  await expect(catalog.create({...data,prompt:'other'})).rejects.toThrow(/conflict/i)
  const claimed = await catalog.claim(first.id)
  expect(claimed?.generation).toBe(1)
  expect(await catalog.claim(first.id)).toBeUndefined()
  const ref = {kind:'local' as const,reference:'abcd',digest:'abcd'}
  await catalog.startOperation(first.id,1,'stable-op','edit',{})
  await expect(catalog.select(first.id,0,'stable-op',ref)).rejects.toThrow()
  await catalog.select(first.id,1,'stable-op',ref)
  expect((await catalog.get(first.id))?.checkpoint).toEqual(ref)
  expect(await catalog.pending(first.id)).toHaveLength(0)
})
