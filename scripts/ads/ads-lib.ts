/**
 * Amazon Ads (Sponsored Products) helpers: URLs, spec validation, page readers and the
 * create-form filler shared by ads:sp-auto-draft and ads:sp-auto-launch.
 *
 * Lessons encoded here (from a live launch and a bid change):
 * - A saved draft does not restore the ad format (it re-renders "Custom text") and keeps no
 *   rules ("Rules are not supported by drafts"): both are set again in the launch session.
 * - Suggested bids and recommendations are never applied; every value comes from the spec and is
 *   read back from the form.
 * - The campaign Settings tab shows placement adjustments as 0; the Bid adjustments tab holds
 *   the real values, so placements are read there.
 * - Campaign-manager list views keep filters per user; campaigns are opened by direct URL.
 */
import type { Page } from 'playwright'
import { adsAccountEntities } from '../../server/src/serviceSession.js'
import { CmdError, MONEY_RE, obj, specError, str, ASIN_RE } from '../lib/command.js'
import { bodyText, clickLabel, inputAfter, open, waitText, xpathString } from '../lib/page.js'

export const ADS = 'https://advertising.amazon.com'
export const ID_RE = /^A[0-9A-Z]{10,30}$/
export const ENTITY_RE = /^ENTITY[0-9A-Z]{6,30}$/
export const GROUPS = ['Close match', 'Loose match', 'Substitutes', 'Complements'] as const
export type GroupName = typeof GROUPS[number]
export const GROUP_KEYS: Record<string, GroupName> = { closeMatch: 'Close match', looseMatch: 'Loose match', substitutes: 'Substitutes', complements: 'Complements' }
export const PLACEMENTS = { topOfSearch: 'Top of search (first page)', restOfSearch: 'Rest of search', productPages: 'Product pages' } as const

/** Billing, payment or agreement prompts are never accepted by automation. */
export const BILLING_PROMPT = /add a payment method|payment information|billing information|enter your billing|accept the (advertising )?agreement|terms and conditions to continue/i

export const q = (entityId: string) => `?entityId=${encodeURIComponent(entityId)}`
export const campaignUrl = (e: string, c: string, tab = '') => `${ADS}/cm/sp/campaigns/${c}${tab ? '/' + tab : ''}${q(e)}`
export const adGroupUrl = (e: string, c: string, g: string, tab = '') => `${ADS}/cm/sp/campaigns/${c}/ad-groups/${g}${tab ? '/' + tab : ''}${q(e)}`

/** entityId from the spec, else the only advertiser entity the signed-in account has. */
export async function resolveEntity(page: Page, entityId: string): Promise<string> {
  if (entityId) return entityId
  await open(page, `${ADS}/cm/campaigns`)
  await page.waitForTimeout(5000)
  const ids = await adsAccountEntities(page)
  if (ids.length !== 1) throw new CmdError('entity_ambiguous', `Account has ${ids.length} advertiser entities; put "entityId" in the spec.`, ids)
  return ids[0]
}

// ---------- spec ----------
export type SpAutoSpec = {
  entityId: string
  asin: string
  campaignName: string
  adGroupName: string
  dailyBudget: string
  defaultBid: string
  placements: { topOfSearch: number; restOfSearch: number; productPages: number }
  draftId: string
}

const moneyIn = (v: unknown, key: string, min: number, max: number) => {
  const s = typeof v === 'number' ? String(v) : v
  if (typeof s !== 'string' || !MONEY_RE.test(s) || Number(s) < min || Number(s) > max) throw specError(`"${key}" must be a price between ${min} and ${max}, like "0.40".`)
  return Number(s).toFixed(2)
}
const pct = (v: unknown, key: string) => {
  if (v === undefined) return 0
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 900) throw specError(`"${key}" must be a whole percent 0-900.`)
  return v as number
}

export function validateSpAuto(raw: unknown, needDraft = false): SpAutoSpec {
  const o = obj(raw)
  if (o.biddingStrategy !== undefined && o.biddingStrategy !== 'down_only') throw specError('Only "biddingStrategy": "down_only" (Dynamic bids - down only) is supported.')
  if (o.adFormat !== undefined && o.adFormat !== 'standard') throw specError('Only "adFormat": "standard" (no custom text) is supported.')
  if (o.targeting !== undefined && o.targeting !== 'automatic') throw specError('Only automatic targeting is supported.')
  const p = o.placements === undefined ? {} : obj(o.placements, 'placements')
  for (const k of Object.keys(p)) if (!(k in PLACEMENTS)) throw specError(`Unknown placement "${k}"; use topOfSearch, restOfSearch, productPages.`)
  const name = str(o, 'campaignName')
  if (name.length > 128) throw specError('"campaignName" is longer than 128 characters.')
  const draftId = str(o, 'draftId', ID_RE, true)
  if (needDraft && !draftId) throw specError('"draftId" is required.')
  return {
    entityId: str(o, 'entityId', ENTITY_RE, true),
    asin: str(o, 'asin', ASIN_RE),
    campaignName: name,
    adGroupName: str(o, 'adGroupName', undefined, true) || name,
    dailyBudget: moneyIn(o.dailyBudget, 'dailyBudget', 1, 1000),
    defaultBid: moneyIn(o.defaultBid, 'defaultBid', 0.02, 10),
    placements: { topOfSearch: pct(p.topOfSearch, 'placements.topOfSearch'), restOfSearch: pct(p.restOfSearch, 'placements.restOfSearch'), productPages: pct(p.productPages, 'placements.productPages') },
    draftId,
  }
}

export type BidsSpec = {
  entityId: string
  campaignId: string
  adGroupId: string
  defaultBid: string
  groups: Partial<Record<GroupName, string>>
  expectCurrent: { defaultBid?: string; groups: Partial<Record<GroupName, string>> }
}
export function validateBids(raw: unknown): BidsSpec {
  const o = obj(raw)
  const all = o.allBids === undefined ? '' : moneyIn(o.allBids, 'allBids', 0.02, 10)
  const groups: Partial<Record<GroupName, string>> = {}
  const g = o.targetingGroups === undefined ? {} : obj(o.targetingGroups, 'targetingGroups')
  for (const [k, v] of Object.entries(g)) {
    if (!GROUP_KEYS[k]) throw specError(`Unknown targeting group "${k}"; use closeMatch, looseMatch, substitutes, complements.`)
    groups[GROUP_KEYS[k]] = moneyIn(v, `targetingGroups.${k}`, 0.02, 10)
  }
  if (all) for (const n of GROUPS) groups[n] ??= all
  const defaultBid = o.defaultBid !== undefined ? moneyIn(o.defaultBid, 'defaultBid', 0.02, 10) : all
  if (!defaultBid && !Object.keys(groups).length) throw specError('Nothing to change: give "allBids", "defaultBid" or "targetingGroups".')
  const e = o.expectCurrent === undefined ? {} : obj(o.expectCurrent, 'expectCurrent')
  const eg: Partial<Record<GroupName, string>> = {}
  const eAll = e.allBids === undefined ? '' : moneyIn(e.allBids, 'expectCurrent.allBids', 0.02, 10)
  for (const [k, v] of Object.entries(e.targetingGroups === undefined ? {} : obj(e.targetingGroups, 'expectCurrent.targetingGroups'))) {
    if (!GROUP_KEYS[k]) throw specError(`Unknown targeting group "${k}" in expectCurrent.`)
    eg[GROUP_KEYS[k]] = moneyIn(v, `expectCurrent.targetingGroups.${k}`, 0.02, 10)
  }
  if (eAll) for (const n of GROUPS) eg[n] ??= eAll
  return {
    entityId: str(o, 'entityId', ENTITY_RE, true),
    campaignId: str(o, 'campaignId', ID_RE),
    adGroupId: str(o, 'adGroupId', ID_RE, true),
    defaultBid, groups,
    expectCurrent: { defaultBid: e.defaultBid !== undefined ? moneyIn(e.defaultBid, 'expectCurrent.defaultBid', 0.02, 10) : (eAll || undefined), groups: eg },
  }
}

// ---------- pure text parsers (fixture-tested) ----------
export const toMoney = (s: string | null | undefined) => {
  const m = (s ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/)
  return m ? Number(m[1]).toFixed(2) : null
}

/** "Impressions\n1\nClicks\n0..." -> first value after each known metric label. */
export function parseMetrics(text: string): Record<string, string> {
  const labels = ['Impressions', 'Clicks', 'CTR', 'Spend', 'Cost', 'CPC', 'Orders', 'Purchases', 'Sales', 'ACOS', 'ROAS', 'Units sold', 'Kindle Edition Normalized Pages (KENP) read']
  const out: Record<string, string> = {}
  for (const l of labels) {
    const m = text.match(new RegExp(`(?:^|\\n)${l.replace(/[()]/g, '\\$&')}\\s*\\n\\s*([-–$€£]?[\\d.,]+%?|-|–)(?:\\n|$)`))
    if (m) out[l] = m[1]
  }
  return out
}

export function parseCampaignHeader(text: string) {
  const status = text.match(/(?:^|\n)(?:Status\s*\n\s*)?(Delivering|Paused|Out of budget|Ended|Scheduled|Archived|Incomplete|Not delivering|Pending review|Rejected|Payment failure)(?:\n|$)/)?.[1] ?? null
  const budget = text.match(/\$\s?([\d,]+\.\d\d)\s*[-–]\s*Daily/i)?.[1] ?? text.match(/Daily budget\s*\n\s*\$?\s?([\d,]+\.\d\d)/i)?.[1] ?? null
  const strategy = text.match(/Dynamic bid(?:s|ding)\s*[-(]\s*(down only|up and down)\)?|Fixed bids/i)?.[0] ?? null
  const schedule = text.match(/([A-Z][a-z]{2} \d{1,2}, \d{4})\s*[-–]\s*(No end date|[A-Z][a-z]{2} \d{1,2}, \d{4})/)
  const dateRange = text.match(/(?:Date range|Last \d+ days|Year to date)[^\n]*\n?[^\n]*?([A-Z][a-z]{2} \d{1,2}(?:, \d{4})?\s*[-–]\s*[A-Z][a-z]{2} \d{1,2}, \d{4})/)?.[1] ?? null
  const targeting = /Automatic targeting/i.test(text) ? 'automatic' : /Manual targeting/i.test(text) ? 'manual' : null
  return { status, dailyBudget: budget ? toMoney(budget) : null, biddingStrategy: strategy, targeting,
    schedule: schedule ? { start: schedule[1], end: schedule[2] } : null, reportingRange: dateRange, metrics: parseMetrics(text) }
}

/** Placement percentages from the Bid adjustments tab text (labels followed by "10%" or "+10%"). */
export function parsePlacementsText(text: string): Partial<Record<keyof typeof PLACEMENTS, number>> {
  const out: Partial<Record<keyof typeof PLACEMENTS, number>> = {}
  for (const [k, label] of Object.entries(PLACEMENTS) as [keyof typeof PLACEMENTS, string][]) {
    const i = text.indexOf(label.replace(' (first page)', ''))
    if (i < 0) continue
    const m = text.slice(i, i + 220).match(/\+?(\d{1,3})\s*%/)
    if (m) out[k] = Number(m[1])
  }
  return out
}

export const STATES = /(Delivering|Paused|Enabled|Archived|Pending review|Ineligible|Not delivering|Rejected|Approved|Out of budget)/

// ---------- DOM readers ----------
/** Targeting rows found by group name; bid read from that row's bid button, never by row index. */
export async function readTargetingRows(page: Page): Promise<Array<{ group: string; bid: string | null; state: string | null; rowText: string }>> {
  return page.evaluate(({ groups }) => {
    const leaves = Array.from(document.querySelectorAll('body *')).filter(e => e.children.length === 0 && groups.includes((e.textContent || '').trim()))
    const out: Array<{ group: string; bid: string | null; state: string | null; rowText: string }> = []
    const seen = new Set<string>()
    for (const leaf of leaves) {
      const group = (leaf.textContent || '').trim()
      if (seen.has(group)) continue
      let row: HTMLElement | null = leaf as HTMLElement
      for (let k = 0; k < 14 && row; k++) {
        row = row.parentElement
        if (!row) break
        const t = row.innerText || ''
        const otherGroups = groups.filter(g => g !== group && t.includes(g))
        if (otherGroups.length) { row = null; break }
        if (/\$\d+\.\d\d/.test(t) && (row.getAttribute('role') === 'row' || row.querySelector('button') || /cell|row/i.test(row.className))) break
      }
      if (!row) continue
      const t = row.innerText.replace(/\s+/g, ' ').trim()
      const btn = Array.from(row.querySelectorAll('button')).map(b => (b as HTMLElement).innerText.trim()).find(x => /^\$\d+\.\d\d$/.test(x))
      const state = t.match(/(Delivering|Paused|Enabled|Archived|Not delivering|Ineligible)/)?.[1] ?? null
      seen.add(group)
      out.push({ group, bid: btn ? btn.replace('$', '') : (t.match(/\$(\d+\.\d\d)/)?.[1] ?? null), state, rowText: t.slice(0, 300) })
    }
    return out
  }, { groups: [...GROUPS] as string[] })
}

export async function readDefaultBid(page: Page): Promise<string | null> {
  const input = inputAfter(page, 'Default bid')
  if (await input.count()) { const v = await input.inputValue().catch(() => ''); if (v) return toMoney(v) }
  const t = await bodyText(page)
  return toMoney(t.match(/Default bid\s*\n?\s*\$?\s?(\d+\.\d\d)/)?.[1])
}

/** Bid adjustments tab: placement inputs or text. Opens the tab by its visible name. */
export async function readPlacements(page: Page, e: string, c: string) {
  await open(page, campaignUrl(e, c))
  await waitText(page, /Settings|Ad groups|Bid adjustments/, 90_000, 'campaign page')
  const tab = page.locator(`xpath=//*[(self::a or self::button or @role="tab") and normalize-space(.)=${xpathString('Bid adjustments')}]`)
  if (!(await tab.count())) return { source: 'not_found' as const, values: {} }
  await tab.first().click()
  const text = await waitText(page, /Top of search/, 60_000, 'Bid adjustments tab')
  await page.waitForTimeout(2000)
  const values: Partial<Record<keyof typeof PLACEMENTS, number>> = {}
  for (const [k, label] of Object.entries(PLACEMENTS) as [keyof typeof PLACEMENTS, string][]) {
    const input = inputAfter(page, label)
    if (await input.count()) { const v = (await input.inputValue().catch(() => '')).trim(); if (/^\d{1,3}$/.test(v)) values[k] = Number(v) }
  }
  const fromText = parsePlacementsText(await bodyText(page))
  return { source: 'bid_adjustments_tab' as const, url: page.url(), values: { ...fromText, ...values }, textLength: text.length }
}

export async function adGroupIdsOn(page: Page, campaignId: string): Promise<string[]> {
  const hrefs: string[] = await page.$$eval('a', els => els.map(e => (e as HTMLAnchorElement).href)).catch(() => [])
  const ids = new Set<string>()
  for (const h of hrefs) { const m = h.match(new RegExp(`campaigns/${campaignId}/ad-groups/(A[0-9A-Z]+)`)); if (m) ids.add(m[1]) }
  return [...ids]
}

// ---------- create form ----------
const formValues = (page: Page) => page.evaluate(() => Array.from(document.querySelectorAll('input')).filter(i => i.type !== 'hidden').map(i => {
  let l = ''; let e: HTMLElement | null = i
  for (let k = 0; k < 6 && e; k++) { e = e.parentElement; if (e && e.innerText && e.innerText.trim().length < 120) l = e.innerText.trim().split('\n')[0] }
  return { type: i.type, name: i.name, value: i.type === 'radio' || i.type === 'checkbox' ? String(i.checked) : i.value, label: l.slice(0, 60) }
}))

async function setInput(page: Page, label: string, value: string): Promise<boolean> {
  const inp = inputAfter(page, label)
  if (!(await inp.count())) return false
  if ((await inp.inputValue()) !== value) { await inp.fill(value); await inp.press('Tab') }
  return true
}

/** Fill every spec value on the Sponsored Products create/draft form. Saves nothing. */
export async function fillSpAutoForm(page: Page, spec: SpAutoSpec, log: (o: Record<string, unknown>) => void): Promise<void> {
  log({ standardAd: await clickLabel(page, 'Standard ad') })
  await page.waitForTimeout(1500)
  let t = await bodyText(page)
  const productCount = () => bodyText(page).then(x => x.match(/(\d+) products?\b/)?.[1] ?? null)
  if (!(t.includes(spec.asin) && (await productCount()) === '1')) {
    const search = page.getByPlaceholder(/Search by book title or ASIN/i).first()
    if (!(await search.count())) throw new CmdError('form_changed', 'Product search box not found on the create form.')
    await search.fill(spec.asin); await search.press('Enter'); await page.waitForTimeout(6000)
    t = await bodyText(page)
    const results = (t.split(/Search by book title or ASIN/i)[1] || '').slice(0, 1500)
    if (!results.includes(spec.asin)) throw new CmdError('asin_not_found', 'ASIN not found in the product search.', results.slice(0, 300))
    if (/ineligible|not eligible|cannot be advertised/i.test(results)) throw new CmdError('asin_ineligible', 'Amazon says this ASIN cannot be advertised.', results.slice(0, 400))
    const add = page.getByRole('button', { name: /^Add$/ })
    const enabled = []
    for (let i = 0; i < await add.count(); i++) if (await add.nth(i).isVisible() && await add.nth(i).isEnabled()) enabled.push(add.nth(i))
    if (enabled.length !== 1) throw new CmdError('control_not_unique', `Expected one "Add" button for the searched ASIN, found ${enabled.length}.`)
    await enabled[0].click(); await page.waitForTimeout(3000)
  }
  if ((await productCount()) !== '1') throw new CmdError('product_count', 'Form does not hold exactly one product.')
  await clickLabel(page, 'Automatic targeting'); await clickLabel(page, 'Set default bid')
  if (!(await setInput(page, 'Default bid', spec.defaultBid))) throw new CmdError('form_changed', 'Default bid input not found.')
  await clickLabel(page, 'Dynamic bids - down only')
  for (const [k, label] of Object.entries(PLACEMENTS) as [keyof typeof PLACEMENTS, string][])
    if (!(await setInput(page, label, String(spec.placements[k])))) log({ note: 'placement input not found', label })
  if (!(await setInput(page, 'Campaign name', spec.campaignName))) throw new CmdError('form_changed', 'Campaign name input not found.')
  const ag = inputAfter(page, 'Ad group name')
  if (await ag.count() && await ag.isVisible().catch(() => false)) await setInput(page, 'Ad group name', spec.adGroupName)
  if (!(await setInput(page, 'Daily budget', spec.dailyBudget)) && !(await setInput(page, 'Budget', spec.dailyBudget))) throw new CmdError('form_changed', 'Daily budget input not found.')
  // The pre-ticked rule "Increase bids for high-traffic days" raises bids beyond the spec: untick.
  const rule = page.getByRole('checkbox', { name: /Increase bids for high-traffic days/i })
  if (await rule.count() && await rule.first().isChecked()) await rule.first().uncheck({ force: true }).catch(() => {})
  await page.waitForTimeout(2500)
}

/** Every setting read back from the form; ok only when all match the spec. */
export async function verifySpAutoForm(page: Page, spec: SpAutoSpec) {
  const t = await bodyText(page)
  const vals = await formValues(page)
  const checked = (sel: string) => page.locator(sel).isChecked().catch(() => false)
  const val = async (label: string) => { const i = inputAfter(page, label); return (await i.count()) ? await i.inputValue() : null }
  const has = (label: RegExp, value: string) => vals.some(v => label.test(v.label || '') && v.value === value)
  const rule = page.getByRole('checkbox', { name: /Increase bids for high-traffic days/i })
  const agInput = inputAfter(page, 'Ad group name')
  const agShown = (await agInput.count()) > 0 && await agInput.isVisible().catch(() => false)
  const checks = {
    oneProduct: (t.match(/(\d+) products?\b/)?.[1] ?? null) === '1' && t.includes(spec.asin),
    standardAd: await checked('input[name=adFormatType][value=STANDARD_AD]'),
    automatic: (await checked('input[name=targetingType][value=AUTO]')) && (await checked('input[name=automaticTargetingType][value=DEFAULT]')),
    defaultBid: toMoney(await val('Default bid')) === spec.defaultBid,
    downOnly: await checked('input[name=biddingStrategy][value=legacy]'),
    audienceBidNone: await checked('input[name=bid-adjustments-shopper-cohort-bidding][value=NONE]'),
    topOfSearch: has(/Top of search/, String(spec.placements.topOfSearch)),
    restOfSearch: has(/Rest of search/, String(spec.placements.restOfSearch)),
    productPages: has(/Product pages/, String(spec.placements.productPages)),
    campaignName: (await val('Campaign name')) === spec.campaignName,
    adGroupName: agShown ? (await agInput.inputValue()) === spec.adGroupName : true,
    dailyBudget: toMoney((await val('Daily budget')) ?? (await val('Budget'))) === spec.dailyBudget,
    noEndDate: vals.some(v => v.value === 'No end date'),
    noPortfolio: /Choose a portfolio|No portfolio/.test(t),
    ruleOff: (await rule.count()) ? !(await rule.first().isChecked()) : !vals.some(v => v.type === 'checkbox' && v.value === 'true' && /schedule|high-traffic/i.test(v.label || '')),
    noExtraCountries: vals.filter(v => v.type === 'checkbox' && v.value === 'true' && /Include|Canada|Kingdom|France|Germany|Italy|Spain|Mexico|additional countr/i.test(v.label || '')).length === 0,
    noBillingPrompt: !BILLING_PROMPT.test(t),
  }
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
  return { ok: failed.length === 0, failed, checks, values: vals }
}

export async function openCreateForm(page: Page, entityId: string, draftId: string): Promise<void> {
  const url = draftId ? `${ADS}/cb/sp/drafts/${draftId}${q(entityId)}` : `${ADS}/cb/sp${q(entityId)}`
  await open(page, url)
  await waitText(page, /Campaign name[\s\S]*Dynamic bids|Dynamic bids[\s\S]*Campaign name/, 90_000, 'Sponsored Products form')
  await page.waitForTimeout(3000)
  if (draftId && !(await bodyText(page)).includes('Campaign name')) throw new CmdError('draft_not_found', `Draft ${draftId} did not open.`)
  if (BILLING_PROMPT.test((await bodyText(page)).slice(0, 4000))) throw new CmdError('billing_prompt', 'Amazon shows a billing/payment/agreement prompt. Stopped; a person must handle it.')
}
