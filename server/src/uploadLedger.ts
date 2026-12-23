import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { SESSION_DIR } from './config.js'
import { atomicPrivateJson, withPrivateLock } from './privateState.js'

/**
 * Which file was last sent for each title. KDP shows only a file name, and two
 * versions of a book share one, so approvals and "already uploaded" checks
 * compare the content hash kept here. Files uploaded by hand on kdp.amazon.com
 * are not in it and count as unknown.
 */
export type FileIdentity = { file: string; sha256: string }
type Ledger = Record<string, FileIdentity & { at: string }>

const LEDGER_FILE = path.join(SESSION_DIR, 'uploaded-files.json')
const keyOf = (titleId: string, format: string, kind: string): string => `${titleId}:${format}:${kind}`

export async function identifyFile(filePath: string): Promise<FileIdentity> {
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return { file: path.basename(filePath), sha256: hash.digest('hex') }
}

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
