/**
 * Live paperback price change: spec, page readers and the form filler of print:price.
 * Lessons encoded:
 * - Typing a new Amazon.com price makes KDP recalculate every marketplace that is "Based on
 *   Amazon.com". Each of them is typed back to the price it had. That unlinks it: from then on it
 *   is a fixed price and no longer follows the Amazon.com price.
 * - All euro marketplaces share one input id, so rows are told apart by the marketplace name.
 * - While KDP publishes an update the pricing page is closed and leads back to the Bookshelf.
 * - "Live With unpublished changes" means the title holds an unsent draft. Publishing a price would
 *   send that draft too, so only a plain "Live" title is accepted.
 */
import type { Page } from 'playwright'
import { ASIN_RE, CmdError, obj, specError, str } from '../lib/command.js'
import { bodyText, visibleAlerts } from '../lib/page.js'

export const PRIMARY = 'Amazon.com'
export const PUBLISH_BUTTON = 'Publish Your Paperback Book'
export const PRICE_INPUTS = 'input[id^="price-input-"]'
export const SUBMITTED = /Your paperback has been submitted/i

export type PrintPriceSpec = { titleId: string; title: string; asin: string; from: string; to: string }
export function validatePrintPrice(raw: unknown): PrintPriceSpec {
  const o = obj(raw)
  const price = /^\d{1,3}\.\d\d$/
  const spec = { titleId: str(o, 'titleId', /^[A-Z0-9]{10,14}$/), title: str(o, 'title'), asin: str(o, 'asin', ASIN_RE), from: str(o, 'from', price), to: str(o, 'to', price) }
  if (spec.from === spec.to) throw specError('"from" and "to" are the same price.')
  return spec
}
export const onceKey = (s: PrintPriceSpec) => `print-price:${s.titleId}:${s.from}-${s.to}`

/** "10.99", "9,30" and "2 500,00" as numbers; NaN for anything else, so unread prices never match. */
export const priceNumber = (s: string) => {
  const t = s.replace(/\s/g, '')
  return /^\d+([.,]\d{1,2})?$/.test(t) ? Number(t.replace(',', '.')) : NaN
}

/** The paperback of this ASIN in the Bookshelf text; status is what stands between its name and its date. */
export function parseShelf(text: string, asin: string): { found: boolean; status: string | null; price: string | null } {
  const at = text.indexOf(`ASIN: ${asin}`)
  const start = at < 0 ? -1 : text.lastIndexOf('\nPaperback\n', at)
  if (start < 0) return { found: false, status: null, price: null }
  const row = text.slice(start + '\nPaperback\n'.length, at).replace(/\s+/g, ' ').trim()
  // Another "ASIN:" in between means that this ASIN belongs to a different format or book.
  if (/ASIN:/.test(row)) return { found: false, status: null, price: null }
  return { found: true, status: row.match(/^(.*?)\s*(?:Submitted on|Last modified on|$)/)?.[1] || null, price: row.match(/\$(\d+\.\d\d) USD/)?.[1] ?? null }
}

export type PriceRow = { market: string; price: string; row: string }
export type PrintPricing = { title: string; rows: PriceRow[]; choices: boolean[]; alerts: string[] }
export async function readPrintPricing(page: Page): Promise<PrintPricing> {
  const dom = await page.evaluate(`(() => ({
    title: (document.querySelector('h1')?.innerText || '').trim(),
    rows: Array.from(document.querySelectorAll('${PRICE_INPUTS}')).map(input => {
      let e = input
      for (let k = 0; k < 15 && e; k++) { e = e.parentElement; if (e && /^\\s*Amazon\\.[a-z.]+/.test(e.innerText || '')) break }
      const t = (e?.innerText || '').replace(/\\s+/g, ' ').trim()
      return { market: (t.match(/^Amazon\\.[a-z.]+/) || [''])[0], price: input.value, row: t.slice(0, 260) }
    }),
    choices: Array.from(document.querySelectorAll('input[type=checkbox], input[type=radio]')).map(c => c.checked),
  }))()`) as Omit<PrintPricing, 'alerts'>
  return { ...dom, alerts: await visibleAlerts(page) }
}

/** Why this page must not be changed; empty when it is the expected book at the expected price. */
export function pageProblems(p: PrintPricing, spec: PrintPriceSpec): string[] {
  const d: string[] = []
  if (p.title !== spec.title) d.push(`title is "${p.title}"`)
  if (p.rows.some(r => !r.market)) d.push('a price without a marketplace name')
  if (new Set(p.rows.map(r => r.market)).size !== p.rows.length) d.push('a marketplace is listed twice')
  for (const r of p.rows) if (!(priceNumber(r.price) > 0)) d.push(`${r.market} price cannot be read`)
  const us = p.rows.find(r => r.market === PRIMARY)
  if (!us) d.push(`no ${PRIMARY} price`)
  else if (priceNumber(us.price) !== Number(spec.from)) d.push(`${PRIMARY} price is ${us.price}, not ${spec.from}`)
  return [...d, ...p.alerts.map(a => `KDP alert: ${a}`)]
}

/** Every marketplace against the wanted prices, and every checkbox and radio against the page as opened. */
export function filledProblems(before: PrintPricing, filled: PrintPricing, want: Record<string, string>): string[] {
  const d: string[] = []
  if (filled.rows.map(r => r.market).join() !== before.rows.map(r => r.market).join()) d.push('the marketplace list changed')
  for (const r of filled.rows) if (priceNumber(r.price) !== priceNumber(want[r.market] ?? '')) d.push(`${r.market} shows ${r.price}, wanted ${want[r.market]}`)
  if (JSON.stringify(filled.choices) !== JSON.stringify(before.choices)) d.push('a checkbox or territory choice changed')
  return [...d, ...filled.alerts.map(a => `KDP alert: ${a}`)]
}

/** Type the new Amazon.com price, then type back every marketplace that KDP recalculated. Sends nothing. */
export async function fillPrimaryPrice(page: Page, before: PrintPricing, to: string, wait = { typed: 3500, recalculated: 4000 }, afterPrimary: () => Promise<unknown> = async () => {}) {
  const want = Object.fromEntries(before.rows.map(r => [r.market, r.market === PRIMARY ? to : r.price]))
  const type = async (market: string) => {
    const input = page.locator(PRICE_INPUTS).nth(before.rows.findIndex(r => r.market === market))
    await input.click(); await input.fill(''); await input.pressSequentially(want[market], { delay: 60 }); await input.press('Tab')
    await page.waitForTimeout(wait.typed)
  }
  const differs = (r: PriceRow) => r.market in want && priceNumber(r.price) !== priceNumber(want[r.market])
  await type(PRIMARY)
  await page.waitForTimeout(wait.recalculated)
  const recalculated = (await readPrintPricing(page)).rows.filter(r => r.market !== PRIMARY && differs(r)).map(r => ({ market: r.market, had: want[r.market], kdpProposed: r.price }))
  await afterPrimary()
  // Read again before each one: typing in one row may have moved another.
  for (const { market } of recalculated) if ((await readPrintPricing(page)).rows.some(r => r.market === market && differs(r))) await type(market)
  await page.waitForTimeout(wait.recalculated)
  const filled = await readPrintPricing(page)
  return { recalculated, filled, problems: filledProblems(before, filled, want) }
}

/** After the one click: true when KDP says it was submitted, false when it shows an alert or nothing in time. */
export async function waitSubmitted(page: Page, tries = 36, pause = 5000): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    await page.waitForTimeout(pause)
    if (SUBMITTED.test(await bodyText(page))) return true
    if (page.url().includes('/pricing') && (await visibleAlerts(page).catch(() => [])).length) return false
  }
  return false
}

export function requireLive(shelf: ReturnType<typeof parseShelf>): void {
  if (shelf.found && shelf.status === 'Live') return
  throw new CmdError('not_live', `The Bookshelf shows this paperback as ${shelf.found ? `"${shelf.status}"` : 'not found'}; only a plain "Live" title gets a new price. Nothing changed.`, shelf)
}
