import type { Page } from 'playwright'
import { KdpAuthError, KdpChallengeError } from './kdpClient.js'

async function hasVisibleControl(page: Page, selector: string): Promise<boolean> {
  const controls = page.locator(selector)
  for (let i = 0; i < await controls.count(); i++) {
    if (await controls.nth(i).isVisible()) return true
  }
  return false
}

/** Inspect current document only: intermediate SSO responses are not failures. */
export async function pageAuthState(page: Page): Promise<'clear' | 'signin' | 'challenge'> {
  const url = new URL(page.url())
  if (/captcha|robotcheck|challenge|\/ap\/(?:mfa|cvf|verify)/i.test(url.pathname) ||
    await hasVisibleControl(page, '#captchacharacters, #auth-mfa-otpcode, input[name="otpCode"], form[action*="verify"], iframe[src*="captcha"]')) return 'challenge'
  if (/\/ap\/(?:signin|register)|\/signin/i.test(url.pathname) ||
    await hasVisibleControl(page, '#ap_password, #ap_email, form[name="signIn"]')) return 'signin'
  return 'clear'
}

/** How long a page must look signed in. The fixture tests shorten it: their pages never redirect. */
const CLEAR_MS = Number(process.env.KDP_AUTH_SETTLE_MS ?? 1500)

/** Allow client-side redirects/SSO to finish before declaring user input necessary. */
export async function settleAuth(page: Page, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let clearSince = 0
  while (true) {
    const state = await pageAuthState(page)
    if (state === 'clear') {
      clearSince ||= Date.now()
      if (Date.now() - clearSince >= Math.min(CLEAR_MS, timeoutMs)) return
    } else clearSince = 0
    if (Date.now() >= deadline) {
      if (state === 'challenge') throw new KdpChallengeError()
      if (state === 'signin') throw new KdpAuthError()
      return
    }
    await page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now())))
  }
}
