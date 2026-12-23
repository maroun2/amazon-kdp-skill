import crypto from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { withPrivateLock } from './privateState.js'

export const MIN_TOKEN_LENGTH = 32

/**
 * The token file every local client reads. Only this user can read it, which is
 * what keeps another account on the machine out: loopback itself does not.
 */
export async function loadOrCreateApiToken(file: string): Promise<{ token: string; created: boolean }> {
  return withPrivateLock(`${file}.lock`, async () => {
    const existing = await readPrivateToken(file)
    if (existing) return { token: existing, created: false }
    const token = crypto.randomBytes(32).toString('base64url')
    const temp = `${file}.${crypto.randomUUID()}.tmp`
    try {
      await fs.writeFile(temp, `${token}\n`, { flag: 'wx', mode: 0o600 })
      await fs.rename(temp, file)
    } finally { await fs.unlink(temp).catch(() => {}) }
    return { token, created: true }
  })
}

/** Null when there is no token worth trusting: missing, readable by others, or malformed. */
async function readPrivateToken(file: string): Promise<string | null> {
  let handle
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') throw new Error(`${path.basename(file)} is a symbolic link. Remove it and start again.`)
    throw e
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.uid !== process.getuid?.()) {
      throw new Error(`${file} is not a regular file owned by this user. Remove it and start again.`)
    }
    // Others could have read it, so it is no longer a secret: replace it.
    if ((stat.mode & 0o077) !== 0) return null
    const token = (await handle.readFile('utf8')).trim()
    return token.length >= MIN_TOKEN_LENGTH ? token : null
  } finally { await handle.close() }
}
