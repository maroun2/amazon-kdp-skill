import type { Page } from 'playwright'
import { KDP_API, KDP_ROYALTIES_PAGE } from './config.js'
import { kdpFetchJson, kdpGoto } from './kdpHttp.js'
import { KdpAuthError, KdpClientError, sessionStatusForFailure } from './kdpClient.js'
import { settleAuth } from './authState.js'
import { withSavedBrowser } from './savedBrowser.js'
import { sessionExists } from './session.js'

export type AmazonService = 'reports' | 'ads'
export function parseService(value = 'reports'): AmazonService {
  if (value !== 'reports' && value !== 'ads') throw new Error('Service must be reports or ads.')
  return value
}
export function serviceFromArgs(args: string[]): AmazonService {
  const index = args.indexOf('--service')
  if (index >= 0) {
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error('--service requires reports or ads.')
    return parseService(args[index + 1])
  }
  const named = args.find(arg => arg.startsWith('--service='))
  if (named === '--service=') throw new Error('--service requires reports or ads.')
  return parseService(named?.slice('--service='.length))
}
export const serviceUrl = (service: AmazonService) => service === 'ads'
  ? 'https://advertising.amazon.com/cm/campaigns' : KDP_ROYALTIES_PAGE

/** Positive account controls required; public Ads shell and campaign URL are insufficient. */
export async function authenticatedDashboard(page: Page, service: AmazonService): Promise<boolean> {
  const url = new URL(page.url())
  if (service === 'ads') {
    if (url.hostname !== 'advertising.amazon.com' || !/^\/(?:campaign-manager\/|cm\/)/.test(url.pathname)) return false
    const account = page.locator('[data-testid="account-switcher"], [data-test-id="account-switcher"], #aac-account-switcher, [data-testid="entity-selector"], button[aria-label*="Switch account"], button[aria-label*="Select account"]')
    let namedAccount = false
    for (let i = 0; i < await account.count(); i++) {
      const control = account.nth(i)
      if (!await control.isVisible()) continue
      const name = (await control.innerText()).trim()
      if (!name || /^(?:select|switch|choose)(?: an?)? account$/i.test(name)) continue
      namedAccount = true
      const entity = url.searchParams.get('entityId') ?? await control.getAttribute('data-entity-id') ?? ''
      if (/^ENTITY[A-Z0-9]+$/i.test(entity)) return true
    }
    // Multi-country dashboard has no entityId. Its populated account metrics
    // establish access; navigation shell alone must never trigger success.
    namedAccount ||= await page.getByText('Sponsored ads - Author', {exact:true}).first().isVisible()
    if (!namedAccount) return false
    const text = await page.locator('body').innerText()
    return /(?:^|\n)Impressions\s*\n\s*\d[\d,]*(?:\n|$)/.test(text) &&
      /(?:^|\n)Clicks\s*\n\s*\d[\d,]*(?:\n|$)/.test(text)
  }
  if (url.hostname !== 'kdpreports.amazon.com' || !url.pathname.startsWith('/reports/')) return false
  if (!(await page.content()).includes('csrftoken":{"token":"')) return false
  const account = await kdpFetchJson<{customerAccountInfoModel?: object}>(page, KDP_API.accountInfo)
  if (!account?.customerAccountInfoModel) throw new KdpClientError('Reports account response unreadable. Existing session preserved.')
  return true
}

export async function verifyServicePage(page: Page, service: AmazonService, timeoutMs = 20_000): Promise<void> {
  await kdpGoto(page, serviceUrl(service), {waitUntil:'domcontentloaded', timeout:120_000})
  const deadline = Date.now() + timeoutMs
  do {
    await settleAuth(page)
    if (await authenticatedDashboard(page, service)) return
    await page.waitForTimeout(500)
  } while (Date.now() < deadline)
  throw new KdpClientError(`${service} dashboard lacks authenticated account evidence. Existing session preserved.`)
}

export async function checkServiceSession(service: AmazonService) {
  if (!await sessionExists()) return sessionStatusForFailure(new KdpAuthError())
  try {
    return await withSavedBrowser(async context => {
      await verifyServicePage(await context.newPage(), service)
      return {connected:true as const}
    }, {headless:true})
  } catch (error) { return sessionStatusForFailure(error) }
}
