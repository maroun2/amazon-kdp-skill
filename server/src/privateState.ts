import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

export class OperationBusyError extends Error {
  readonly code = 'operation_busy'
  constructor() { super('Another KDP operation owns session lock. Wait for it to finish.'); this.name = 'OperationBusyError' }
}

/**
 * Others who can write to the directory can replace any file in it, whatever the file's
 * own mode is. It is not repaired silently: what is in it may already be theirs.
 */
export async function requireOwnDir(dir: string): Promise<void> {
  let stat
  try { stat = await fs.stat(dir) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error(`${dir} is not a directory owned by this user.`)
  if ((stat.mode & 0o022) !== 0) throw new Error(`Other users can write to ${dir}. Look at what is in it, then run: chmod 700 ${dir}`)
}

export async function atomicPrivateJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await requireOwnDir(path.dirname(file))
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await fs.open(temp, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    await fs.rename(temp, file)
  } finally { await fs.unlink(temp).catch(() => {}) }
}

/** Open without following a link, and only a regular file of this user. Null when it does not exist. */
async function openOwn(file: string, flags: number): Promise<fs.FileHandle | null> {
  let handle: fs.FileHandle
  try {
    handle = await fs.open(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') throw new Error(`${file} is a symbolic link. Look at it, remove it and start again.`)
    if (code === 'EISDIR' || code === 'ENXIO') throw new Error(`${file} is not a regular file.`)
    throw e
  }
  const stat = await handle.stat()
  if (stat.isFile() && stat.uid === process.getuid?.()) return handle
  await handle.close()
  throw new Error(`${file} is not a regular file owned by this user.`)
}

/** `exposed` means other users could read or change the file. */
export async function readPrivateFile(file: string): Promise<{ text: string; exposed: boolean } | null> {
  await requireOwnDir(path.dirname(file))
  const handle = await openOwn(file, constants.O_RDONLY)
  if (!handle) return null
  try {
    return { text: await handle.readFile('utf8'), exposed: ((await handle.stat()).mode & 0o077) !== 0 }
  } finally { await handle.close() }
}

/**
 * Kernel lock, released by a crash too. The lock is taken on the file that was opened and
 * checked, not on its name, and belongs to this process as long as `handle` is open.
 */
export async function withPrivateLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await requireOwnDir(path.dirname(file))
  const handle = await openOwn(file, constants.O_WRONLY | constants.O_CREAT)
  if (!handle) throw new Error(`${file} could not be created.`)
  try {
    await handle.chmod(0o600)
    const flock = spawn(await resolveSystemCommand('flock'), ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd], timeout: 5000 })
    const code = await new Promise<number | null>((resolve, reject) => { flock.once('error', reject); flock.once('exit', resolve) })
    if (code === 75) throw new OperationBusyError()
    if (code !== 0) throw new Error(`Session lock helper failed (${code ?? 'timed out'}).`)
    // Another process opens the file by its name, so the name must still lead to the locked file.
    const [locked, named] = await Promise.all([handle.stat(), fs.lstat(file).catch(() => null)])
    if (named?.ino !== locked.ino || named.dev !== locked.dev) throw new Error(`${file} was replaced while it was being locked. Nothing was done.`)
    return await fn()
  } finally { await handle.close() }
}

/** systemd on NixOS may omit system profile from PATH; use existing binaries only. */
export async function resolveSystemCommand(name: 'flock' | 'ssh'): Promise<string> {
  const dirs = [...(process.env.PATH || '').split(path.delimiter), '/run/current-system/sw/bin', '/usr/bin', '/bin'].filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.resolve(dir, name)
    try { await fs.access(candidate, 1); return candidate } catch { /* next existing binary */ }
  }
  throw new Error(`Required runtime binary ${name} is missing. Install it before account operations.`)
}
