import { hasDisplay, launchKdpBrowser, NoDisplayError } from './browserLaunch.js'
import { saveSession, withSessionOperation, sessionExists, sessionFilePath } from './session.js'
import { KdpAuthError, KdpChallengeError, KdpProbeError, KdpUnverifiedError } from './kdpClient.js'
import { authenticatedDashboard, verifyServicePage, type AmazonService } from './serviceSession.js'
import type { Browser, Page } from 'playwright'
import { pageAuthState } from './authState.js'

let loginInProgress = false
let loginError: string | null = null
export function getLoginState() { return { loginInProgress, loginError } }

/** User alone handles credentials, CAPTCHA and MFA. Failed verification never saves. */
export async function interactiveLogin(service: AmazonService = 'reports', hooks: {
  inputNeeded?: (page: Page) => Promise<void>
  connected?: () => Promise<void>
} = {}): Promise<void> {
  if (!hasDisplay()) throw new NoDisplayError()
  let browser: Browser | undefined
  try {
    await withSessionOperation(async () => {
      browser = await launchKdpBrowser({headless:false})
      const context = await browser.newContext(await sessionExists() ? {storageState:sessionFilePath()} : {})
      const page = await context.newPage()
      try { await verifyServicePage(page, service) }
      catch (error) {
        if (!(error instanceof KdpAuthError || error instanceof KdpChallengeError || error instanceof KdpUnverifiedError)) throw error
        await hooks.inputNeeded?.(page)
      }
      const deadline = Date.now() + 10 * 60 * 1000
      while (Date.now() < deadline) {
        // The person may be mid-way through signing in: a failed check only means "look again".
        const signedIn = await pageAuthState(page) === 'clear' &&
          await authenticatedDashboard(page, service).catch(error => { if (error instanceof KdpProbeError) return false; throw error })
        if (signedIn) {
          await saveSession(context)
          return
        }
        await page.waitForTimeout(1500)
      }
      throw new Error('Sign-in timed out. Existing session preserved.')
    })
    // Desktop lifetime must not keep the shared cookie-operation lock.
    await hooks.connected?.()
  } finally { await browser?.close() }
}

export async function startInteractiveLogin(): Promise<void> {
  if (loginInProgress) throw new Error('Login already in progress.')
  if (!hasDisplay()) { loginError = new NoDisplayError().message; throw new NoDisplayError() }
  loginInProgress = true
  loginError = null
  void interactiveLogin().catch(error => {
    loginError = error instanceof Error ? error.message : 'Unexpected Amazon login error.'
  }).finally(() => { loginInProgress = false })
}
