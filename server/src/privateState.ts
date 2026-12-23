import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

export class OperationBusyError extends Error {
  readonly code = 'operation_busy'
  constructor() { super('Another KDP operation owns session lock. Wait for it to finish.'); this.name = 'OperationBusyError' }
}

export async function atomicPrivateJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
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
  const handle = await openOwn(file, constants.O_RDONLY)
  if (!handle) return null
  try {
    return { text: await handle.readFile('utf8'), exposed: ((await handle.stat()).mode & 0o077) !== 0 }
  } finally { await handle.close() }
}

/** Kernel lock releases on crash. Child owns lock until parent closes stdin. */
export async function withPrivateLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const handle = await openOwn(file, constants.O_WRONLY | constants.O_CREAT)
  await handle?.chmod(0o600)
  await handle?.close()
  const gate = spawn(await resolveSystemCommand('flock'), ['-n', '-E', '75', file, process.execPath, '-e',
    'process.stdout.write("locked\\n");process.stdin.resume();process.stdin.on("end",()=>process.exit(0))'],
    { stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Session lock helper timed out.')), 5000)
      gate.once('error', error => { clearTimeout(timer); reject(error) })
      gate.once('exit', code => { clearTimeout(timer); reject(code === 75 ? new OperationBusyError() : new Error(`Session lock helper exited (${code}).`)) })
      gate.stdout.once('data', () => { clearTimeout(timer); resolve() })
    })
    return await fn()
  } finally {
    if (gate.exitCode === null && gate.signalCode === null) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { gate.kill('SIGTERM'); resolve() }, 1000)
        gate.once('exit', () => { clearTimeout(timer); resolve() })
        gate.stdin.end()
      })
    }
  }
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
