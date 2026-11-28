import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { Catalog, Checkpoint, Operation, Task } from '../store/catalog.ts'
import { importSeed } from '../tasks/verification.ts'
import { LocalCheckpoints } from '../workspaces/checkpoint.ts'
import { localWorkspace } from '../workspaces/local.ts'
import type {
  OpenSandboxWorkspace,
  SandboxIdentity,
  VerificationState,
} from '../workspaces/opensandbox.ts'

export interface Attached {
  env: ExecutionEnv
  save(operation: string): Promise<void>
  close(): Promise<void>
}
export class Workspaces {
  readonly catalog: Catalog
  readonly data: string
  readonly archives: LocalCheckpoints
  readonly remote?: OpenSandboxWorkspace
  readonly seed: (task: Task) => Promise<Buffer>
  constructor(
    catalog: Catalog,
    data: string,
    seed: (task: Task) => Promise<Buffer>,
    remote?: OpenSandboxWorkspace,
  ) {
    this.catalog = catalog
    this.data = resolve(data)
    this.archives = new LocalCheckpoints(join(this.data, 'archives'))
    this.remote = remote
    this.seed = seed
  }
  async fence(task: Task) {
    if (!task.workspace) return
    if (task.workspace.kind === 'native') {
      if (!this.remote) throw new Error('Remote provider unavailable for cleanup')
      await this.remote.destroy(task.workspace.id)
    } else {
      const path = resolve(task.workspace.id)
      if (
        dirname(path) !== join(this.data, 'workspaces') ||
        !path.startsWith(join(this.data, 'workspaces', task.id + '-'))
      )
        throw new Error('Unexpected local workspace path')
      await rm(path, { recursive: true, force: true })
    }
    await this.catalog.setWorkspace(task.id, task.generation, null)
  }
  private async discardProvision(task: Task, op: Operation, remote: OpenSandboxWorkspace) {
    if (op.data.dispatch === 'prepared') return
    if (typeof op.data.deletingId === 'string') return remote.destroy(op.data.deletingId)
    const found = await remote.reconcileProvision(op.data.identity as SandboxIdentity, task.checkpoint?.reference, 'cleanup')
    if (found) {
      // Persist the provider ID first so a lost deletion reply can be checked by ID.
      await this.catalog.annotate(task.id, op.generation, op.operation_id, { deletingId: found.id })
      return remote.destroy(found.id)
    }
    if (!['cancelling', 'cancelled', 'completed'].includes(task.phase))
      throw new Error('Provider has no confirmed record for the provision attempt')
    // This attempt could only start a sleeping container. An exec session requires a settled provision.
    if (typeof op.data.reconcileUntil === 'number' && Date.now() >= op.data.reconcileUntil) return
    if (typeof op.data.reconcileUntil !== 'number') {
      await this.catalog.annotate(task.id, op.generation, op.operation_id, {
        reconcileUntil: remote.provisionCleanupDeadline(true),
      })
    }
    throw new Error('Waiting for an uncertain sandbox creation to expire')
  }
  async reconcile(task: Task, op: Operation) {
    if (op.kind === 'provision' && this.remote) {
      await this.discardProvision(task, op, this.remote)
      await this.catalog.finish(task.id, op.operation_id)
      return
    }
    if (op.data.expectedDigest && this.remote && task.workspace?.kind === 'native') {
      const result = await this.remote.capture(
        task.workspace.id,
        op.operation_id,
        String(op.data.expectedDigest),
        op.data.verification as SandboxIdentity,
        false,
        {
          state: op.data.verificationState as VerificationState | undefined,
          save: (state) =>
            this.catalog.annotate(task.id, task.generation, op.operation_id, {
              verificationState: state,
            }),
        },
      )
      await this.catalog.select(task.id, task.generation, op.operation_id, {
        kind: 'native',
        reference: result.snapshotId,
        digest: result.digest,
      })
      return
    }
    const canRestartFromSelectedCheckpoint = ['initial', 'write', 'edit'].includes(op.kind)
    if (canRestartFromSelectedCheckpoint) {
      await this.catalog.finish(task.id, op.operation_id)
      return
    }
    throw new Error('Interrupted ' + op.kind + ' requires reconciliation before another writable turn')
  }

  async prepare(task: Task): Promise<Attached> {
    const select = (operation: string, ref: Checkpoint) =>
      this.catalog.select(task.id, task.generation, operation, ref)
    let attached: Attached
    if (this.remote) {
      const remote = this.remote
      if (task.checkpoint && task.checkpoint.kind !== 'native')
        throw new Error('Remote task has incompatible checkpoint')
      const attempt = randomUUID()
      const identity = { taskId: task.id, generation: task.generation, attempt }
      await this.catalog.startOperation(task.id, task.generation, attempt, 'provision', { identity, dispatch: 'prepared' })
      await this.catalog.annotate(task.id, task.generation, attempt, {
        dispatch: 'sent', reconcileUntil: remote.provisionCleanupDeadline(),
      })
      const id = await remote.provision(identity, task.checkpoint?.reference)
      await this.catalog.setWorkspace(task.id, task.generation, {
        kind: 'native',
        id,
        sourceSnapshot: task.checkpoint?.reference,
      })
      await this.catalog.finish(task.id, attempt)
      const handle = await remote.connect(id)
      attached = {
        env: handle.env,
        close: handle.close,
        save: async (operation) => {
          const expectedDigest = await remote.digest(handle.env)
          const verification = { ...identity, attempt: randomUUID() }
          await this.catalog.annotate(task.id, task.generation, operation, {
            expectedDigest,
            verification,
            sourceSandboxId: id,
          })
          const result = await remote.capture(id, operation, expectedDigest, verification, true, {
            save: (state) =>
              this.catalog.annotate(task.id, task.generation, operation, { verificationState: state }),
          })
          await select(operation, {
            kind: 'native',
            reference: result.snapshotId,
            digest: result.digest,
          })
        },
      }
      if (task.checkpoint && (await remote.digest(handle.env)) !== task.checkpoint.digest) {
        await handle.close()
        throw new Error('Restored native snapshot digest differs from selected checkpoint')
      }
    } else {
      if (task.checkpoint && task.checkpoint.kind !== 'local')
        throw new Error('Local task has incompatible checkpoint')
      const parent = join(this.data, 'workspaces')
      await mkdir(parent, { recursive: true, mode: 0o700 })
      const path = join(parent, task.id + '-' + randomUUID())
      await this.catalog.setWorkspace(task.id, task.generation, { kind: 'local', id: path })
      if (task.checkpoint) await this.archives.restore(task.checkpoint.reference, path)
      else await mkdir(path, { mode: 0o700 })
      const env = await localWorkspace(path)
      attached = {
        env,
        close: () => env.cleanup(ctx),
        save: async (operation) => {
          const ref = await this.archives.capture(path)
          await select(operation, { kind: 'local', reference: ref, digest: ref })
        },
      }
    }
    if (!task.checkpoint) {
      const initial = randomUUID()
      try {
        await this.catalog.startOperation(task.id, task.generation, initial, 'initial', {})
        await importSeed(attached.env, await this.seed(task), task.base_sha)
        await attached.save(initial)
      } catch (e) {
        await attached.close()
        throw e
      }
    }
    return attached
  }
}
