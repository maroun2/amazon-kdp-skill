import type { BrowserContext, BrowserContextOptions } from 'playwright'
import { launchKdpBrowser, type LaunchOptions } from './browserLaunch.js'
import { sessionExists, sessionFilePath, saveSession, withSessionOperation } from './session.js'
import { KdpAuthError } from './kdpClient.js'
import { settleAuth } from './authState.js'
import { assertNoBlockedClicks, installWriteGate, type GateOptions, type WriteAccess } from './writeGate.js'

/**
 * Every caller reads latest state under same lock and saves refreshes on success.
 * The write gate is installed before any page opens. Access is 'read' unless the
 * caller passes 'draft', so a new script cannot write by accident.
 */
export async function withSavedBrowser<T>(fn: (context: BrowserContext) => Promise<T>,
  launch: LaunchOptions = {}, options: BrowserContextOptions = {}, access: WriteAccess = 'read',
  gate: GateOptions = {}): Promise<T> {
  return withSessionOperation(async () => {
    if (!(await sessionExists())) throw new KdpAuthError()
    const browser = await launchKdpBrowser(launch)
    try {
      // Service workers would send requests that context.route() cannot see.
      const context = await browser.newContext({ ...options, storageState: sessionFilePath(), serviceWorkers: 'block' })
      await installWriteGate(context, access, gate)
      return await withRefreshedState(context, async (gated) => {
        const result = await fn(gated)
        assertNoBlockedClicks(gated)
        return result
      })
    } finally { await browser.close() }
  })
}

/** Separated from launching so cookie refresh and failed-auth preservation can be tested locally. */
export async function withRefreshedState<T>(context: BrowserContext, fn: (context: BrowserContext) => Promise<T>): Promise<T> {
  const result = await fn(context)
  for (const page of context.pages()) await settleAuth(page)
  await saveSession(context)
  return result
}
