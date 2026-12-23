import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { readPrivateFile, withPrivateLock } from './privateState.js'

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
  const found = await readPrivateFile(file)
  // When others could have read it, it is no longer a secret: replace it.
  if (!found || found.exposed) return null
  const token = found.text.trim()
  return token.length >= MIN_TOKEN_LENGTH ? token : null
}
