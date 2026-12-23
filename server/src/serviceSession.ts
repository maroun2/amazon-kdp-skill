import type { Page } from 'playwright'
import { KDP_API, KDP_ROYALTIES_PAGE } from './config.js'
import { kdpFetchJson, kdpGoto } from './kdpHttp.js'
import { KdpAuthError, KdpClientError, KdpProbeError, KdpUnverifiedError, sessionStatusForFailure } from './kdpClient.js'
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

/** Ads account switcher API: answers only for a signed-in advertiser and lists that
 * advertiser's entity ids. An empty list is a real answer: Amazon replied and named no
 * advertiser. No answer (timeout, network, 429, 5xx, broken JSON) throws KdpProbeError. */
export async function adsAccountEntities(page: Page, timeoutMs = PROBE_TIMEOUT_MS): Promise<string[]> {
  if (new URL(page.url()).hostname !== 'advertising.amazon.com') return []
  type Answer = {status:number; redirected:boolean; json:boolean; body:string; error?:string}
  let timer: NodeJS.Timeout | undefined
  // The fetch has its own limit. The second one covers a page too stuck to run it.
  const answer = await Promise.race<Answer>([
    page.evaluate(async (limit): Promise<Answer> => {
      const none = {status:0, redirected:false, json:false, body:''}
      try {
        const path = encodeURIComponent(location.pathname)
        const r = await fetch(`/trim/accountswitcher-init?pageUrl=${path}&timestamp=${Date.now()}`, {credentials:'include', redirect:'manual', headers:{accept:'application/json'}, signal:AbortSignal.timeout(limit)})
        const json = /json/.test(r.headers.get('content-type') ?? '')
        return {status:r.status, redirected:r.type === 'opaqueredirect', json, body:r.ok && json ? await r.text() : ''}
      } catch (e) { return {...none, error:e instanceof Error && e.name === 'TimeoutError' ? `no answer within ${limit} ms` : 'request failed'} }
    }, timeoutMs).catch((): Answer => ({status:0, redirected:false, json:false, body:'', error:'the page navigated or closed'})),
    new Promise<Answer>(resolve => { timer = setTimeout(() => resolve({status:0, redirected:false, json:false, body:'', error:`page did not respond within ${timeoutMs + 1000} ms`}), timeoutMs + 1000) }),
  ]).finally(() => clearTimeout(timer))
  if (answer.error) throw new KdpProbeError('ads', answer.error)
  if (answer.status === 429 || answer.status >= 500) throw new KdpProbeError('ads', `Amazon answered ${answer.status}`)
  // A redirect, a refusal or an HTML page is what a signed-out session gets.
  if (answer.redirected || !answer.json || !answer.body) return []
  const ids = new Set<string>()
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      if (k === 'entityId' && typeof x === 'string' && /^ENTITY[A-Z0-9]+$/.test(x)) ids.add(x)
      else walk(x)
    }
  }
  try { walk(JSON.parse(answer.body)) } catch { throw new KdpProbeError('ads', 'unreadable account list') }
  return [...ids]
}

/** Positive account controls required; public Ads shell and campaign URL are insufficient.
 * Throws KdpProbeError when the account API gave no answer and the page proves nothing either. */
export async function authenticatedDashboard(page: Page, service: AmazonService, probeTimeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const url = new URL(page.url())
  if (service === 'ads') {
    if (url.hostname !== 'advertising.amazon.com' || !/^\/(?:campaign-manager\/|cm\/)/.test(url.pathname)) return false
    // Strongest evidence: the signed-in account API lists real advertiser entities.
    let probeError: KdpProbeError | undefined
    try { if ((await adsAccountEntities(page, probeTimeoutMs)).length > 0) return true }
    catch (error) { if (!(error instanceof KdpProbeError)) throw error; probeError = error }
    if (await adsPageShowsAccount(page)) return true
    if (probeError) throw probeError
    return false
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

export async function verifyServicePage(page: Page, service: AmazonService, timeoutMs = 20_000): Promise<void> {
  await kdpGoto(page, serviceUrl(service), {waitUntil:'domcontentloaded', timeout:120_000})
  const deadline = Date.now() + timeoutMs
  let probeError: KdpProbeError | undefined
  do {
    await settleAuth(page)
    probeError = undefined
    try {
      const left = Math.max(1000, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()))
      if (await authenticatedDashboard(page, service, left)) return
    } catch (error) {
      if (!(error instanceof KdpProbeError)) throw error
      probeError = error
    }
    await page.waitForTimeout(500)
  } while (Date.now() < deadline)
  // Only an actual answer without an account may ask the person to step in.
  throw probeError ?? new KdpUnverifiedError(service)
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
