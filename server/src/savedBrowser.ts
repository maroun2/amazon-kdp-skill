import type { BrowserContext, BrowserContextOptions } from 'playwright'
import { launchKdpBrowser, type LaunchOptions } from './browserLaunch.js'
import { sessionExists, sessionFilePath, saveSession, withSessionOperation } from './session.js'
import { KdpAuthError } from './kdpClient.js'
import { settleAuth } from './authState.js'

/** Every caller reads latest state under same lock and saves refreshes on success. */
export async function withSavedBrowser<T>(fn: (context: BrowserContext) => Promise<T>,
  launch: LaunchOptions = {}, options: BrowserContextOptions = {}): Promise<T> {
  return withSessionOperation(async () => {
    if (!(await sessionExists())) throw new KdpAuthError()
    const browser = await launchKdpBrowser(launch)
    try {
      const context = await browser.newContext({ ...options, storageState: sessionFilePath() })
      return await withRefreshedState(context, fn)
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
