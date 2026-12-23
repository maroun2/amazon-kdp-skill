/** Once-ledger: a non-idempotent click (launch, publish, submit, draft create) is claimed before it
 * happens and can never be claimed again. A crash after the claim leaves it claimed on purpose:
 * read the account state back instead of clicking again. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { SESSION_DIR } from '../../server/src/config.js'
import { atomicPrivateJson, OperationBusyError, withPrivateLock } from '../../server/src/privateState.js'

export type OnceEntry = { at: string; command: string }
export const onceFile = () => path.join(process.env.KDP_ONCE_DIR ?? SESSION_DIR, 'once.json')

export async function readOnce(): Promise<Record<string, OnceEntry>> {
  try {
    const v = JSON.parse(await fs.readFile(onceFile(), 'utf8'))
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Once-ledger is invalid; refusing.')
    return v
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
}

export class AlreadyDoneError extends Error {
  readonly code = 'already_done'
  constructor(key: string, entry: OnceEntry) {
    super(`"${key}" was already clicked at ${entry.at} by ${entry.command}. Never click twice: read the state back. Ledger: ${onceFile()}`)
    this.name = 'AlreadyDoneError'
  }
}

export async function claimOnce(key: string, command: string): Promise<void> {
  const claim = () => withPrivateLock(onceFile() + '.lock', async () => {
    const all = await readOnce()
    if (all[key]) throw new AlreadyDoneError(key, all[key])
    all[key] = { at: new Date().toISOString(), command }
    await atomicPrivateJson(onceFile(), all)
  })
  // The approval is spent by now, so a lock held for a moment must not end the run.
  for (let attempt = 0; ; attempt++) {
    try { return await claim() }
    catch (e) { if (!(e instanceof OperationBusyError) || attempt >= 100) throw e }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Dry runs report a claimed key up front so the agent knows --confirm would be refused. */
export async function onceStatus(key: string): Promise<OnceEntry | null> {
  return (await readOnce())[key] ?? null
}
