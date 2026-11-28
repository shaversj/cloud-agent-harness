import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

type Entry = { path: string; mode: number } & (
  | { kind: 'directory' }
  | { kind: 'file'; data: string }
  | { kind: 'link'; target: string }
)

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const credentials = new Set(['.env', '.npmrc', '.netrc', '.ssh', '.git-credentials'])
function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
async function syncDirectory(path: string) {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function ensureIdle(root: string) {
  // The checkout is private to this task. lsof also finds detached children that retain a file or cwd here.
  try {
    const { stdout } = await promisify(execFile)('lsof', ['-nP', '-t', '+D', root, root], {
      timeout: 15000,
      maxBuffer: 128 * 1024,
    })
    if (stdout.trim()) throw new Error('Local checkpoint paused: a process still has the checkout open')
  } catch (error) {
    const fault = error as { code?: number | string; stdout?: string; stderr?: string }
    if (fault.stdout?.trim())
      throw new Error('Local checkpoint paused: a process still has the checkout open')
    if (fault.code === 1 && !fault.stderr?.trim()) return
    throw error
  }
}
export class LocalCheckpoints {
  readonly directory: string
  readonly byteLimit: number

  constructor(directory: string, byteLimit = 64 * 1024 * 1024) {
    this.directory = resolve(directory)
    this.byteLimit = byteLimit
  }

  async #collect(root: string) {
    const entries: Entry[] = []
    let total = 0
    const visit = async (parent: string) => {
      for (const name of (await readdir(join(root, parent))).sort()) {
        const path = join(parent, name)
        const absolute = join(root, path)
        const info = await lstat(absolute)
        if (
          credentials.has(name) ||
          path === '.git/objects/info/alternates' ||
          (path === '.git' && !info.isDirectory())
        ) {
          throw new Error('Cannot checkpoint credential or external Git path: ' + path)
        }
        const mode = info.mode & 0o777
        total += Buffer.byteLength(path) + 64
        if (info.isFile()) total += info.size
        if (total > this.byteLimit) throw new Error('Local checkpoint exceeds the byte limit')
        if (info.isDirectory()) {
          entries.push({ path, mode, kind: 'directory' })
          await visit(path)
        } else if (info.isSymbolicLink()) {
          const target = await readlink(absolute)
          if (isAbsolute(target) || !inside(root, resolve(dirname(absolute), target)))
            throw new Error('External symlink: ' + path)
          entries.push({ path, mode, kind: 'link', target })
        } else if (info.isFile()) {
          const handle = await open(absolute, 'r')
          try {
            const opened = await handle.stat()
            if (opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size)
              throw new Error('File changed during capture: ' + path)
            const data = await handle.readFile()
            const after = await handle.stat()
            if (after.ctimeMs !== opened.ctimeMs || data.length !== opened.size)
              throw new Error('File changed during capture: ' + path)
            entries.push({ path, mode, kind: 'file', data: data.toString('base64') })
          } finally {
            await handle.close()
          }
        } else throw new Error('Unsupported checkpoint entry: ' + path)
      }
    }
    await visit('')
    return Buffer.from(JSON.stringify(entries))
  }

  async capture(checkout: string): Promise<string> {
    const root = resolve(checkout)
    if (inside(root, this.directory)) throw new Error('Archive storage must be outside the checkout')
    await ensureIdle(root)
    const bytes = await this.#collect(root)
    const digest = hash(bytes)
    if (hash(await this.#collect(root)) !== digest)
      throw new Error('Workspace changed during checkpoint')
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const dest = join(this.directory, digest)
    const temp = join(this.directory, randomUUID())
    const file = await open(temp, 'wx', 0o600)
    try {
      try {
        await file.writeFile(bytes)
        await file.sync()
      } finally {
        await file.close()
      }
      try {
        await link(temp, dest)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      if (hash(await readFile(dest)) !== digest) throw new Error('Archive digest mismatch')
      await syncDirectory(this.directory)
    } finally {
      await rm(temp, { force: true })
    }
    return digest
  }

  async restore(ref: string, destination: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error('Invalid archive digest')
    const archive = join(this.directory, ref)
    if ((await lstat(archive)).size > this.byteLimit * 3) throw new Error('Archive exceeds size limit')
    const bytes = await readFile(archive)
    if (hash(bytes) !== ref) throw new Error('Archive digest mismatch')
    if (
      await lstat(destination).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e
      })
    )
      throw new Error('Restore destination already exists')
    const temp = await mkdtemp(join(dirname(destination), '.' + basename(destination) + '-'))
    try {
      const entries: Entry[] = JSON.parse(bytes.toString())
      const directories = new Map<string, number>([['', 0o700]])
      const seen = new Set<string>()
      for (const entry of entries) {
        const parent = dirname(entry.path)
        if (
          !entry.path ||
          resolve(temp, entry.path) !== join(temp, entry.path) ||
          entry.path.split('/').some((part) => !part || part === '.' || part === '..') ||
          !directories.has(parent === '.' ? '' : parent) ||
          seen.has(entry.path)
        )
          throw new Error('Unsafe archive path')
        seen.add(entry.path)
        const path = join(temp, entry.path)
        if (entry.kind === 'directory') {
          await mkdir(path)
          directories.set(entry.path, entry.mode)
        } else if (
          entry.kind === 'link' &&
          !isAbsolute(entry.target) &&
          inside(temp, resolve(dirname(path), entry.target))
        )
          await symlink(entry.target, path)
        else if (entry.kind === 'file') {
          const handle = await open(path, 'wx', 0o600)
          try {
            await handle.writeFile(Buffer.from(entry.data, 'base64'))
            await handle.chmod(entry.mode & 0o777)
          } finally {
            await handle.close()
          }
        } else throw new Error('Invalid checkpoint entry')
      }
      for (const [path, mode] of [...directories].reverse()) await chmod(join(temp, path), mode & 0o777)
      if (hash(await this.#collect(temp)) !== ref) throw new Error('Restored workspace digest mismatch')
      await rename(temp, destination)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
}
