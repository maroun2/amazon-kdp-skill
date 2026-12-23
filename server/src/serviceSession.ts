import type { Page, Response } from 'playwright'
import { KDP_API, KDP_ROYALTIES_PAGE } from './config.js'
import { kdpFetchJson, kdpGoto } from './kdpHttp.js'
import { KdpAuthError, KdpClientError, KdpProbeError, sessionStatusForFailure } from './kdpClient.js'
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

const PROBE_TIMEOUT_MS = 5000
const SIGN_IN = /\/ap\/(?:signin|register)|\/signin/i

/** A check that hangs is a failed check, whatever part of it hangs. */
async function within<T>(ms: number, service: AmazonService, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new KdpProbeError(service, `no result within ${Math.ceil(ms / 1000)} s`)), ms)
  })
  return Promise.race([work, limit]).finally(() => clearTimeout(timer))
}

/**
 * Ads account switcher API: names a signed-in advertiser's entity ids. Returns at least one.
 * Proof of sign-out (401, or a redirect to the sign-in page) throws KdpAuthError. Anything
 * else, also an answer without an account, throws KdpProbeError: it does not say who is signed in.
 */
export async function adsAccountEntities(page: Page, timeoutMs = PROBE_TIMEOUT_MS): Promise<string[]> {
  if (new URL(page.url()).hostname !== 'advertising.amazon.com') throw new KdpProbeError('ads', 'the open page is not Amazon Ads')
  type Answer = {status:number; body:string; error?:string}
  let redirectedTo = ''
  const onResponse = (r: Response) => {
    if (r.url().includes('/trim/accountswitcher-init')) redirectedTo = r.headers().location ?? ''
  }
  page.on('response', onResponse)
  const answer = await within(timeoutMs + 1000, 'ads', page.evaluate(async (limit): Promise<Answer> => {
    try {
      const path = encodeURIComponent(location.pathname)
      const r = await fetch(`/trim/accountswitcher-init?pageUrl=${path}&timestamp=${Date.now()}`, {credentials:'include', redirect:'manual', headers:{accept:'application/json'}, signal:AbortSignal.timeout(limit)})
      return {status:r.status, body:r.ok ? await r.text() : ''}
    } catch (e) { return {status:0, body:'', error:e instanceof Error && e.name === 'TimeoutError' ? `no answer within ${limit} ms` : 'request failed'} }
  }, timeoutMs).catch((): Answer => ({status:0, body:'', error:'the page navigated or closed'})))
    .finally(() => page.off('response', onResponse))
  if (answer.status === 401 || (redirectedTo && SIGN_IN.test(new URL(redirectedTo, page.url()).pathname))) throw new KdpAuthError()
  if (answer.error || answer.status !== 200) {
    throw new KdpProbeError('ads', answer.error ?? (redirectedTo ? 'Amazon redirected the account list' : `Amazon answered ${answer.status}`))
  }
  let list: unknown
  try { list = JSON.parse(answer.body)?.accounts } catch { /* reported below */ }
  if (!Array.isArray(list)) throw new KdpProbeError('ads', 'unreadable account list')
  const ids = new Set<string>()
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      if (k === 'entityId' && typeof x === 'string' && /^ENTITY[A-Z0-9]+$/.test(x)) ids.add(x)
      else walk(x)
    }
  }
  walk(list)
  if (ids.size === 0) throw new KdpProbeError('ads', 'Amazon listed no advertiser account')
  return [...ids]
}

/**
 * True only with proof of the signed-in account; public Ads shell and campaign URL are not enough.
 * False when the page is not the service's dashboard. Throws KdpAuthError on proof of sign-out,
 * KdpProbeError when neither is proven.
 */
export async function authenticatedDashboard(page: Page, service: AmazonService, probeTimeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const url = new URL(page.url())
  if (service === 'ads') {
    if (url.hostname !== 'advertising.amazon.com' || !/^\/(?:campaign-manager\/|cm\/)/.test(url.pathname)) return false
    // Strongest evidence: the signed-in account API lists real advertiser entities.
    try { return (await adsAccountEntities(page, probeTimeoutMs)).length > 0 }
    catch (error) {
      if (await within(probeTimeoutMs + 1000, service, adsPageShowsAccount(page))) return true
      throw error
    }
  }
  if (url.hostname !== 'kdpreports.amazon.com' || !url.pathname.startsWith('/reports/')) return false
  if (!(await page.content()).includes('csrftoken":{"token":"')) return false
  const account = await kdpFetchJson<{customerAccountInfoModel?: object}>(page, KDP_API.accountInfo)
  if (!account?.customerAccountInfoModel) throw new KdpClientError('Reports account response unreadable. Existing session preserved.')
  return true
}

async function adsPageShowsAccount(page: Page): Promise<boolean> {
  const url = new URL(page.url())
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

/**
 * Open the service and prove the sign-in. Only proof of sign-out (KdpAuthError, KdpChallengeError)
 * may ask the person to step in; everything else ends as KdpProbeError, in limited time.
 */
export async function verifyServicePage(page: Page, service: AmazonService, timeoutMs = 20_000, loadTimeoutMs = 60_000): Promise<void> {
  await within(loadTimeoutMs, service, kdpGoto(page, serviceUrl(service), {waitUntil:'domcontentloaded', timeout:loadTimeoutMs}))
  let last: KdpAuthError | KdpProbeError = new KdpProbeError(service, 'no signed-in account on the page')
  const check = async () => {
    const deadline = Date.now() + timeoutMs
    do {
      await settleAuth(page, Math.max(1000, Math.min(15_000, deadline - Date.now())))
      try {
        if (await authenticatedDashboard(page, service, Math.max(1000, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now())))) return true
      } catch (error) {
        if (!(error instanceof KdpProbeError || error instanceof KdpAuthError)) throw error
        last = error
      }
      await page.waitForTimeout(500)
    } while (Date.now() < deadline)
    return false
  }
  if (!await within(timeoutMs + 5000, service, check())) throw last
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
