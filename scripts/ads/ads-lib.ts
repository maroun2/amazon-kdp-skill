/**
 * Amazon Ads (Sponsored Products) helpers: URLs, spec validation, page readers and the
 * create-form filler shared by ads:sp-auto-draft and ads:sp-auto-launch.
 *
 * Lessons encoded here:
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
import type { ApprovalIntent } from '../../server/src/approvals.js'
import { bodyText, clickLabel, inputAfter, open, waitText, xpathString } from '../lib/page.js'

export const ADS = 'https://advertising.amazon.com'
export const ID_RE = /^A[0-9A-Z]{10,30}$/
/** Ad group ids appear both as A0… and as plain numbers in campaign-manager links. */
export const AG_ID_RE = /^(A[0-9A-Z]{10,30}|\d{6,20})$/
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

type Place = { origin: string; campaign: string | null; adGroup: string | null; entity: string | null }
export function placeOf(address: string): Place {
  const url = new URL(address)
  const after = (name: string) => url.pathname.split('/').find((_, i, parts) => parts[i - 1] === name) || null
  return { origin: url.origin, campaign: after('campaigns'), adGroup: after('ad-groups'), entity: url.searchParams.get('entityId') }
}

/**
 * Throws unless the open page is the one that was asked for. Amazon may lead a link on to another
 * campaign, ad group or account, and that page looks the same. `strict`: before and after a write
 * the address has to name all of them; for a read, a missing account id is not a contradiction.
 */
export function requirePlace(page: Page, asked: string, strict = false): void {
  const [want, is] = [placeOf(asked), placeOf(page.url())]
  const wrong = (Object.keys(want) as Array<keyof Place>).filter(k => want[k] !== is[k] && (strict || k !== 'entity' || is[k] !== null))
  if (wrong.length) throw new CmdError('wrong_page', `Amazon opened another page: ${wrong.map(k => `${k} ${is[k] ?? '(none)'} instead of ${want[k] ?? '(none)'}`).join(', ')}.`)
}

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
  if (typeof s !== 'string' || !MONEY_RE.test(s) || Number(s) < min || Number(s) > max) throw specError(`"${key}" must be a price between ${min} and ${max}, like "1.50".`)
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

/** What an approval for a new campaign covers: every setting this tool fills in. */
export function campaignIntent(action: 'ads-draft' | 'ads-launch', entityId: string, spec: SpAutoSpec): ApprovalIntent {
  const { asin, draftId, dailyBudget, defaultBid, placements, campaignName, adGroupName } = spec
  return {
    action, titleId: asin, format: 'ads',
    values: {
      entityId, campaignName, adGroupName, ...(draftId ? { draftId } : {}),
      dailyBudgetUsd: dailyBudget, defaultBidUsd: defaultBid, placementPercent: placements,
      targeting: 'automatic', bidding: 'dynamic, down only', endDate: 'none',
    },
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
    adGroupId: str(o, 'adGroupId', AG_ID_RE, true),
    defaultBid, groups,
    expectCurrent: { defaultBid: e.defaultBid !== undefined ? moneyIn(e.defaultBid, 'expectCurrent.defaultBid', 0.02, 10) : (eAll || undefined), groups: eg },
  }
}

// ---------- pure text parsers (fixture-tested) ----------
export const toMoney = (s: string | null | undefined) => {
  const m = (s ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/)
  return m ? Number(m[1]).toFixed(2) : null
}

/** "Clicks\n0\nView details\nTotal cost\n$0.00..." -> first value after each known metric label. */
export function parseMetrics(text: string): Record<string, string | null> {
  const labels = ['Impressions', 'Clicks', 'CTR', 'Spend', 'Total cost', 'Cost', 'CPC', 'Orders', 'Purchases', 'Purchase rate', 'Sales', 'ACOS', 'ROAS', 'Units sold', 'KENP read']
  const out: Record<string, string | null> = {}
  for (const l of labels) {
    // Overview tiles show "—" (em dash) for "no data": reported as null.
    const m = text.match(new RegExp(`(?:^|\\n)${l}\\s*\\n\\s*([-–—$€£]?[\\d.,]+%?|-|–|—)(?:\\n|$)`))
    if (m) out[l] = /^[-–—]$/.test(m[1]) ? null : m[1]
  }
  return out
}

/**
 * Placement table on the Bid adjustments tab: per placement the bidding strategy, impressions, clicks, CTR,
 * cost, CPC, purchases, sales and ACOS ("—" = null). Cells follow each placement name as
 * name, strategy, adjustment, adjustment (duplicated), then the metrics.
 */
export type PlacementRow = { placement: string; strategy: string; impressions: number | null; clicks: number | null; cost: string | null; purchases: string | null; sales: string | null }
export function parsePlacementRows(text: string): PlacementRow[] {
  const lines = text.split('\n').map(l => l.trim())
  const start = lines.indexOf('Placement name')
  if (start < 0) return []
  const dash = (v: string | undefined) => (v === undefined || /^[-–—]$/.test(v) ? null : v)
  const num = (v: string | undefined) => { const d = dash(v); return d && /^[\d,]+$/.test(d) ? Number(d.replace(/,/g, '')) : null }
  const rows: PlacementRow[] = []
  for (const label of Object.values(PLACEMENTS)) {
    const i = lines.indexOf(label, start)
    if (i < 0) continue
    const c = lines.slice(i + 1, i + 12)
    if (!/bidding|bids|fixed/i.test(c[0] ?? '')) continue
    rows.push({ placement: label, strategy: c[0], impressions: num(c[3]), clicks: num(c[4]), cost: dash(c[6]), purchases: dash(c[8]), sales: dash(c[9]) })
  }
  return rows
}

/** Campaign header ("Status:Delivering", "Budget:$25.00 Daily", …) plus summary metrics. */
export function parseCampaignHeader(text: string) {
  const field = (label: string) => text.match(new RegExp(`(?:^|\\n)${label}:\\s*([^\\n]+)`))?.[1]?.trim() ?? null
  const type = field('Type')
  const budget = field('Budget') ?? text.match(/\$\s?([\d,]+\.\d\d)\s*[-–]?\s*Daily/i)?.[0] ?? null
  const schedule = (field('Schedule') ?? '').match(/^([A-Z][a-z]{2} \d{1,2}, \d{4})\s*[-–]\s*(No end date|[A-Z][a-z]{2} \d{1,2}, \d{4})/)
  const range = text.match(/Date range\s*\n+\s*([^\n]+)/)?.[1]?.trim() ?? null
  return {
    name: field('Campaign'),
    status: field('Status'),
    type,
    targeting: /Automatic targeting/i.test(type ?? '') ? 'automatic' : /Manual targeting/i.test(type ?? '') ? 'manual' : null,
    country: field('Country'),
    dailyBudget: budget && /daily/i.test(budget) ? toMoney(budget) : null,
    schedule: schedule ? { start: schedule[1], end: schedule[2] } : null,
    reportingRange: range,
    metrics: parseMetrics(text),
  }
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
/**
 * Targeting rows found by group name. The grid freezes the name column, so a row's cells are
 * matched by vertical position, never by index, and the bid is read only from the row's bid
 * button (the suggested bid is plain text in the same row and is never used). Each matched bid
 * button is tagged data-kdp-row="<group>" so ads:set-bids clicks exactly that one.
 */
export async function readTargetingRows(page: Page): Promise<Array<{ group: string; bid: string | null; state: string | null; suggested: string | null }>> {
  return page.evaluate(`((groups) => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? r : null }
    const mid = (r) => r.y + r.height / 2
    const leaves = Array.from(document.querySelectorAll('body *')).filter(e => e.children.length === 0 && vis(e))
    const buttons = Array.from(document.querySelectorAll('button')).filter(b => /^\\$\\d+\\.\\d\\d$/.test(b.innerText.trim()) && vis(b))
    const out = []
    for (const g of groups) {
      const name = leaves.find(e => (e.textContent || '').trim() === g)
      if (!name) continue
      const y = mid(name.getBoundingClientRect())
      const same = (e) => Math.abs(mid(e.getBoundingClientRect()) - y) < 14
      const bids = buttons.filter(same)
      const state = leaves.filter(same).map(e => (e.textContent || '').trim()).find(t => /^(Delivering|Paused|Enabled|Archived|Not delivering|Ineligible)$/.test(t)) || null
      const money = leaves.filter(same).filter(e => !e.closest('button')).map(e => (e.textContent || '').trim()).filter(t => /^\\$\\d+\\.\\d\\d$/.test(t))
      if (bids.length === 1) bids[0].setAttribute('data-kdp-row', g)
      out.push({ group: g, bid: bids.length === 1 ? bids[0].innerText.trim().slice(1) : null, state, suggested: money[0] ? money[0].slice(1) : null })
    }
    return out
  })(${JSON.stringify([...GROUPS])})`)
}

export async function readDefaultBid(page: Page): Promise<string | null> {
  const input = inputAfter(page, 'Default bid')
  if (await input.count()) { const v = await input.inputValue().catch(() => ''); if (v) return toMoney(v) }
  const t = await bodyText(page)
  return toMoney(t.match(/Default bid\s*\n?\s*\$?\s?(\d+\.\d\d)/)?.[1])
}

/** Bid adjustments tab: placement inputs or text. Opens the tab by its visible name. */
export async function readPlacements(page: Page, e: string, c: string) {
  for (let attempt = 0; ; attempt++) {
    await open(page, campaignUrl(e, c))
    try { await waitText(page, /Bid adjustments/, 45_000, 'campaign page'); requirePlace(page, campaignUrl(e, c)); break } catch (err) { if (attempt >= 2 || (err as CmdError).code === 'wrong_page') throw err }
  }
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
  const full = await bodyText(page)
  const fromText = parsePlacementsText(full)
  return { source: 'bid_adjustments_tab' as const, url: page.url(), values: { ...fromText, ...values }, rows: parsePlacementRows(full), textLength: text.length }
}

export async function adGroupIdsOn(page: Page, campaignId: string): Promise<string[]> {
  // The ad-group table's name links first; other links on the page may use a second id form.
  const table: string[] = await page.$$eval('a[data-e2e-id$="cell-adGroupName:link"]', els => els.map(e => (e as HTMLAnchorElement).href)).catch(() => [])
  const hrefs: string[] = table.length ? table : await page.$$eval('a', els => els.map(e => (e as HTMLAnchorElement).href)).catch(() => [])
  const ids = new Set<string>()
  for (const h of hrefs) { const m = h.match(new RegExp(`campaigns/${campaignId}/ad-groups/([0-9A-Z]{6,30})(?:[/?]|$)`)); if (m) ids.add(m[1]) }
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
  const productCount = () => bodyText(page).then(x => x.match(/(\d+) products?\b/)?.[1] ?? null)
  const search = page.getByPlaceholder(/Search by book title or ASIN/i).first()
  // The products panel renders "Loading" for a while after the rest of the form (a draft fills it late).
  await search.waitFor({ state: 'visible', timeout: 90_000 }).catch(() => { throw new CmdError('form_changed', 'Product search box did not appear on the create form.') })
  await page.waitForTimeout(4000)
  let t = await bodyText(page)
  if (!(t.includes(spec.asin) && (await productCount()) === '1')) {
    await search.fill(spec.asin); await search.press('Enter'); await page.waitForTimeout(6000)
    t = await bodyText(page)
    const results = (t.split(/Search by book title or ASIN/i)[1] || '').slice(0, 1500)
    if (!results.includes(spec.asin)) throw new CmdError('asin_not_found', 'ASIN not found in the product search.', results.slice(0, 300))
    if (/ineligible|not eligible|cannot be advertised/i.test(results)) throw new CmdError('asin_ineligible', 'Amazon says this ASIN cannot be advertised.', results.slice(0, 400))
    const add = page.getByRole('button', { name: /^Add$/ })
    const enabled = []
    for (let i = 0; i < await add.count(); i++) if (await add.nth(i).isVisible() && await add.nth(i).isEnabled()) enabled.push(add.nth(i))
    const alreadyAdded = new RegExp(`ASIN:\\s*${spec.asin}\\s*\\n+\\s*Added\\b`).test(results)
    if (!alreadyAdded) {
      if (enabled.length !== 1) throw new CmdError('control_not_unique', `Expected one "Add" button for the searched ASIN, found ${enabled.length}.`)
      await enabled[0].click(); await page.waitForTimeout(3000)
    }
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

/** Every setting read back from the form; ok only when all match the spec. `dup` is the
 * watchDuplicateName getter: the name must have been checked by Amazon and found unique. */
export async function verifySpAutoForm(page: Page, spec: SpAutoSpec, dup: () => Array<{ status: number; body: string }>) {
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
    uniqueName: uniqueNameAnswer(dup()) === true,
  }
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
  return { ok: failed.length === 0, failed, checks, values: vals }
}

/** Records the answers of the form's own campaign-name uniqueness check (POST /cb/create/duplicate-name). */
export function watchDuplicateName(page: Page): () => Array<{ status: number; body: string }> {
  const seen: Array<{ status: number; body: string }> = []
  page.on('response', async r => {
    if (r.request().method() === 'POST' && new URL(r.url()).pathname === '/cb/create/duplicate-name')
      seen.push({ status: r.status(), body: (await r.text().catch(() => '')).slice(0, 400) })
  })
  return () => seen
}

/** true/false from the last duplicate-name answer; null when Amazon never answered. */
export function uniqueNameAnswer(seen: Array<{ status: number; body: string }>): boolean | null {
  for (let i = seen.length - 1; i >= 0; i--) { const m = seen[i].body.match(/"isUnique"\s*:\s*(true|false)/); if (m) return m[1] === 'true' }
  return null
}

export async function openCreateForm(page: Page, entityId: string, draftId: string): Promise<void> {
  const url = draftId ? `${ADS}/cb/sp/drafts/${draftId}${q(entityId)}` : `${ADS}/cb/sp${q(entityId)}`
  await open(page, url)
  await waitText(page, /Campaign name[\s\S]*Dynamic bids|Dynamic bids[\s\S]*Campaign name/, 90_000, 'Sponsored Products form')
  await page.waitForTimeout(3000)
  if (draftId && !(await bodyText(page)).includes('Campaign name')) throw new CmdError('draft_not_found', `Draft ${draftId} did not open.`)
  if (BILLING_PROMPT.test((await bodyText(page)).slice(0, 4000))) throw new CmdError('billing_prompt', 'Amazon shows a billing/payment/agreement prompt. Stopped; a person must handle it.')
}

/** Last look at the form directly before a click. */
export async function requireForm(page: Page, spec: SpAutoSpec, dup: Parameters<typeof verifySpAutoForm>[2]): Promise<void> {
  const { ok, failed } = await verifySpAutoForm(page, spec, dup)
  if (!ok) throw new CmdError('form_mismatch', `The form changed since it was checked: ${failed.join(', ')}. Nothing clicked.`)
}

/** Id in the address that Amazon goes to after a click; null when none shows up within a minute. */
export async function idFromUrl(page: Page, pattern: RegExp): Promise<string | null> {
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(2000)
    const id = page.url().match(pattern)?.[1]
    if (id) return id
  }
  return null
}

/** Open a saved draft again and compare it. A draft never keeps the ad format and rules. */
export async function requireDraftSaved(page: Page, entityId: string, draftId: string, spec: SpAutoSpec): Promise<void> {
  await openCreateForm(page, entityId, draftId)
  await waitText(page, new RegExp(spec.asin), 90_000, 'products of the draft')
  const { failed } = await verifySpAutoForm(page, spec, () => [])
  const kept = ['oneProduct', 'defaultBid', 'topOfSearch', 'restOfSearch', 'productPages', 'campaignName', 'dailyBudget']
  const differ = failed.filter(name => kept.includes(name))
  if (differ.length) throw new CmdError('readback_mismatch', `draft ${draftId} shows other values: ${differ.join(', ')}`)
}
