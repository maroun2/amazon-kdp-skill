/** Small page helpers shared by the Amazon commands. */
import type { Page } from 'playwright'
import { kdpGoto } from '../../server/src/kdpHttp.js'
import { leavePage } from '../../server/src/writeGate.js'
import { assertSignedIn, CmdError } from './command.js'

export const bodyText = async (page: Page): Promise<string> =>
  (await page.evaluate('document.body.innerText').catch(() => '')) as string

/** Throttled navigation that fails as auth_required on a sign-in page. */
export async function open(page: Page, url: string): Promise<void> {
  await leavePage(page, () => kdpGoto(page, url, { waitUntil: 'domcontentloaded', timeout: 120_000 }))
  await assertSignedIn(page)
}

/** Poll page text until `ready` matches; returns the text. Throws on sign-in. */
export async function waitText(page: Page, ready: RegExp, timeoutMs = 60_000, what = 'page'): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let t = ''
  while (Date.now() < deadline) {
    await page.waitForTimeout(1500)
    await assertSignedIn(page)
    t = await bodyText(page)
    if (ready.test(t)) return t
  }
  throw new CmdError('page_not_ready', `${what} did not finish loading within ${Math.round(timeoutMs / 1000)} s.`)
}

/** First text input that follows a visible label with this exact text. */
export const inputAfter = (page: Page, label: string) => page.locator(
  `xpath=(//*[normalize-space(text())=${xpathString(label)}]/following::input[not(@type="hidden") and not(@type="radio") and not(@type="checkbox")])[1]`)

export function xpathString(s: string): string {
  if (!s.includes('"')) return `"${s}"`
  if (!s.includes("'")) return `'${s}'`
  return 'concat(' + s.split('"').map(p => `"${p}"`).join(', \'"\', ') + ')'
}

/** Click the visible text label (Ads radios are custom widgets whose inputs are hidden). */
export async function clickLabel(page: Page, text: string): Promise<boolean> {
  const bb = await page.getByText(text, { exact: true }).first().boundingBox().catch(() => null)
  if (!bb) return false
  await page.mouse.click(bb.x + 8, bb.y + bb.height / 2)
  return true
}

export async function visibleAlerts(page: Page): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll('.a-alert-error, .a-alert-warning, .a-alert-inline-error, [role=alert]'))
    .filter(e => (e as HTMLElement).offsetParent).map(e => (e as HTMLElement).innerText.trim().replace(/\s+/g, ' ').slice(0, 400)).filter(Boolean)) as Promise<string[]>
}

/** Text between two markers of a page text (first occurrence). */
export function section(text: string, from: string, to: string, max = 2500): string {
  const a = text.indexOf(from)
  if (a < 0) return ''
  const b = text.indexOf(to, a + from.length)
  return text.slice(a, b < 0 ? a + max : b).slice(0, max)
}
