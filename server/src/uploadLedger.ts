import crypto from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { SESSION_DIR } from './config.js'
import type { BrowserContext } from 'playwright'
import { atomicPrivateJson, withPrivateLock } from './privateState.js'

/**
 * Which file was last sent for each title. KDP shows only a file name, and two
 * versions of a book share one. So files are uploaded under a name that ends in
 * the start of their hash (book-1a2b3c4d5e6f.pdf), and this ledger keeps the full
 * hash. A file uploaded by hand on kdp.amazon.com is not in it and counts as unknown.
 */
export type FileIdentity = { file: string; sha256: string }
type Ledger = Record<string, FileIdentity & { at: string }>

const LEDGER_FILE = path.join(SESSION_DIR, 'uploaded-files.json')
const keyOf = (titleId: string, format: string, kind: string): string => `${titleId}:${format}:${kind}`

/** Content hash, and the name the file gets on KDP. */
export async function identifyFile(filePath: string): Promise<FileIdentity> {
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  const sha256 = hash.digest('hex')
  const { name, ext } = path.parse(filePath)
  return { file: `${name.replace(/\s+/g, ' ').slice(0, 80)}-${sha256.slice(0, 12)}${ext}`, sha256 }
}

/**
 * A private copy under that name. The browser reads it while uploading, so a file
 * replaced meanwhile cannot get through: what was hashed is what is sent. A file that
 * already has the name that KDP shows now gets a new one, or the name would not tell whether
 * this upload arrived.
 */
export async function stageFile(filePath: string, shownNow = ''): Promise<{ path: string; identity: FileIdentity; remove: () => Promise<void> }> {
  await fs.mkdir(SESSION_DIR, { recursive: true, mode: 0o700 })
  // Copies of a run that crashed.
  for (const name of await fs.readdir(SESSION_DIR)) {
    if (!/^upload-\w{6}$/.test(name)) continue
    const old = path.join(SESSION_DIR, name)
    if ((await fs.lstat(old)).mtimeMs < Date.now() - 24 * 60 * 60 * 1000) await fs.rm(old, { recursive: true, force: true })
  }
  const dir = await fs.mkdtemp(path.join(SESSION_DIR, 'upload-'))
  const remove = () => fs.rm(dir, { recursive: true, force: true })
  try {
    const copy = path.join(dir, path.basename(filePath))
    await fs.copyFile(filePath, copy, constants.COPYFILE_FICLONE)
    await fs.chmod(copy, 0o600)
    const identity = await identifyFile(copy)
    if (plainFileName(shownNow) === identity.file) identity.file = identity.file.replace(/(\.[^.]*)?$/, `-r${crypto.randomBytes(3).toString('hex')}$1`)
    const staged = path.join(dir, identity.file)
    await fs.rename(copy, staged)
    return { path: staged, identity, remove }
  } catch (e) { await remove(); throw e }
}

/** The name without the mark of a file that was sent again. */
export const plainFileName = (file: string): string => file.replace(/-r[0-9a-f]{6}(?=\.[^.]*$)/, '')

const sentInThisRun = new WeakMap<BrowserContext, Map<string, FileIdentity>>()
export function noteUploadOfRun(context: BrowserContext, titleId: string, format: string, kind: string, file: FileIdentity): void {
  sentInThisRun.set(context, (sentInThisRun.get(context) ?? new Map()).set(keyOf(titleId, format, kind), file))
}
/** What this very run uploaded. The ledger cannot say whether a file was replaced since an earlier run. */
export const uploadOfRun = (context: BrowserContext, titleId: string, format: string, kind: string): FileIdentity | null =>
  sentInThisRun.get(context)?.get(keyOf(titleId, format, kind)) ?? null

async function read(): Promise<Ledger> {
  try {
    return JSON.parse(await fs.readFile(LEDGER_FILE, 'utf8')) as Ledger
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
}

export async function recordUploadedFile(titleId: string, format: string, kind: string, file: FileIdentity): Promise<void> {
  await withPrivateLock(`${LEDGER_FILE}.lock`, async () => {
    const ledger = await read()
    ledger[keyOf(titleId, format, kind)] = { ...file, at: new Date().toISOString() }
    await atomicPrivateJson(LEDGER_FILE, ledger)
  })
}

export async function lastUploadedFile(titleId: string, format: string, kind: string): Promise<FileIdentity | null> {
  const entry = (await read())[keyOf(titleId, format, kind)]
  return entry ? { file: entry.file, sha256: entry.sha256 } : null
}
