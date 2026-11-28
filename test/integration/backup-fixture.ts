import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { getOrThrow } from '@earendil-works/pi-durable/env'
import { configuration } from '../../src/config.ts'
import { configuredModels, DEFAULT_MODEL } from '../../src/runtime/session.ts'
import { Catalog } from '../../src/store/catalog.ts'
import { Database } from '../../src/store/db.ts'
import { PostgresStorage } from '../../src/store/pi-postgres.ts'
import { LocalCheckpoints } from '../../src/workspaces/checkpoint.ts'
import { OpenSandboxWorkspace } from '../../src/workspaces/opensandbox.ts'

const config = await configuration()
const identity = (taskId: string) => ({ taskId, generation: 1, attempt: randomUUID() })
const bytes = Buffer.from([0, 255, 127, 1, 2])
const requestId = 'restore-probe'

async function isolation() {
  const sessions = new Map<string, string | null>()
  const provider = new OpenSandboxWorkspace(config.remote, {
    async readSession(id) { return sessions.get(id) ?? null },
    async recordSession(id, value) { sessions.set(id, value) }
  })
  const source = await provider.provision(identity(randomUUID()))
  try {
    const handle = await provider.connect(source)
    try {
      for (const [host, port] of [['lifecycle', 8080], ['app', 3000], ['postgres', 5432]] as const) {
        const { address } = await lookup(host, {family: 4})
        await new Promise<void>((resolve,reject) => {
          const socket = createConnection({host:address,port})
          socket.setTimeout(3000,()=>socket.destroy(new Error('Control-side positive probe timed out')))
          socket.once('error',reject)
          socket.once('connect',()=>{ socket.destroy(); resolve() })
        })
        const check = await handle.env.exec(['python3', '-Ic',
          'import socket,sys; s=socket.socket(); s.settimeout(2); sys.exit(1 if s.connect_ex((sys.argv[1],int(sys.argv[2]))) == 0 else 0)',
          address, String(port)], {}, ctx)
        assert.equal(getOrThrow(check).exitCode, 0, 'Workload reached ' + host)
      }
      const check = getOrThrow(await handle.env.exec(['python3', '-Ic', [
        'import os',
        'keys = {"DATABASE_URL","PGPASSWORD","GITHUB_APP_ID","MINIMAX_API_KEY","OPENSANDBOX_SERVER_API_KEY","OPENSANDBOX_API_KEY","HARNESS_USER_OPERATOR_PASSWORD"}',
        'assert os.getuid() == 1000 and not keys.intersection(os.environ)',
        'assert not any(os.path.exists(p) for p in ("/run/secrets/github-app.pem", "/var/lib/harness", "/var/run/docker.sock"))'
      ].join('\n')], {}, ctx))
      assert.equal(check.exitCode, 0, 'Private credentials or control paths reached the workload')
    } finally { await handle.close() }
  } finally { await provider.destroy(source) }
}

async function exercise(mode: 'seed' | 'restore') {
  const db = await Database.open(config.database)
  const catalog = new Catalog(db)
  const provider = new OpenSandboxWorkspace(config.remote, catalog)
  const archives = new LocalCheckpoints(join(config.data, 'archives'))
  const scratch = await mkdtemp(join(tmpdir(), 'maintenance-'))
  try {
    if (mode === 'seed') {
      const task = await catalog.create({owner:'operator',key:randomUUID(),repo:'example/repository',model:'minimax/MiniMax-M3',
        base:'1'.repeat(40),prompt:'Maintenance fixture',ttlMs:3_600_000,ciLimit:2})
      const claimed = await catalog.claim(task.id)
      assert.ok(claimed)
      const source = await provider.provision(identity(task.id))
      try {
        const attached = await provider.connect(source)
        try {
          getOrThrow(await attached.env.writeFile('dirty.bin', bytes, ctx))
          const digest = await provider.digest(attached.env)
          const operation = randomUUID()
          await catalog.startOperation(task.id,claimed.generation,operation,'write',{})
          const captured = await provider.capture(source,operation,digest,identity(task.id))
          await catalog.select(task.id,claimed.generation,operation,{kind:'native',reference:captured.snapshotId,digest})
          console.log(JSON.stringify({task:task.id,snapshot:captured.snapshotId,digest,captureMs:captured.captureMs,verifyMs:captured.verifyMs}))
        } finally { await attached.close() }
      } finally { await provider.destroy(source) }
      await catalog.change(task.id,claimed.generation,['preparing'],'waiting')
      const storage = await PostgresStorage.open(db,task.id)
      const harness = await Harness.open(storage,{models:configuredModels(),registry:createRegistry()},ctx)
      try {
        const root = await harness.root(ctx,{agent:{model:DEFAULT_MODEL}})
        await root.submit({type:'write',requestId,entry:{kind:'maintenance.fixture',data:{recorded:true}}},ctx)
      } finally { await harness.close(ctx); await storage.close(ctx) }

      const local = await catalog.create({owner:'local',key:randomUUID(),repo:'fixture',model:'minimax/MiniMax-M3',
        base:'1'.repeat(40),prompt:'Archive fixture',ttlMs:3_600_000,ciLimit:0})
      const localClaim = await catalog.claim(local.id)
      assert.ok(localClaim)
      await writeFile(join(scratch,'dirty.bin'),bytes)
      const reference = await archives.capture(scratch)
      await catalog.startOperation(local.id,localClaim.generation,'archive','write',{})
      await catalog.select(local.id,localClaim.generation,'archive',{kind:'local',reference,digest:reference})
      await catalog.change(local.id,localClaim.generation,['preparing'],'waiting')
    } else {
      const [task] = await catalog.list('operator')
      assert.equal(task.phase,'waiting')
      assert.equal(task.checkpoint?.kind,'native')
      const { reference, digest } = task.checkpoint!
      const metadata = await provider.api.getSnapshot(reference)
      assert.equal(metadata.status.state,'Ready')
      const restored = await provider.restore(identity(task.id),reference,digest)
      try {
        assert.deepEqual(Buffer.from(getOrThrow(await restored.env.readBinaryFile('dirty.bin',ctx))),bytes)
      } finally { try { await restored.close() } finally { await provider.destroy(restored.sandboxId) } }

      const storage = await PostgresStorage.open(db,task.id)
      const harness = await Harness.open(storage,{models:configuredModels(),registry:createRegistry(),readOnly:true},ctx)
      try {
        const root = await harness.conversation(ROOT_CONVERSATION_ID,ctx)
        assert.ok(root)
        assert.deepEqual((await root.entries({},50,undefined,ctx)).items.find(e=>e.kind==='maintenance.fixture')?.data,{recorded:true})
        const submission = await storage.submissionByRequest(root.id,requestId,ctx)
        assert.ok(submission)
        console.log(JSON.stringify({restoredTask:task.id,conversation:root.id,submission:submission.id,snapshot:reference,digest}))
      } finally { await harness.close(ctx); await storage.close(ctx) }

      const [local] = await catalog.list('local')
      assert.equal(local.checkpoint?.kind,'local')
      const checkout = join(scratch,'restored')
      await archives.restore(local.checkpoint!.reference,checkout)
      assert.deepEqual(await readFile(join(checkout,'dirty.bin')),bytes)
    }
  } finally { await db.close() }
}

switch (process.argv[2]) {
  case 'probe': await isolation(); break
  case 'seed': case 'restore': await exercise(process.argv[2]); break
  default: throw new Error('Expected probe, seed or restore')
}
