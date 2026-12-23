/** Pure interpretation of a public Amazon product page (fixture-tested in scripts/test-commands.ts). */
import { ASIN_RE, obj, specError, str } from '../lib/command.js'

export type ListingSpec = {
  store: string
  zip: string
  asins: string[]
  expect: { title?: string; subtitle?: string; author?: string; prices?: Record<string, string> }
}

const STORES = /^amazon\.(com|ca|co\.uk|de|fr|es|it|nl|com\.au|ie|co\.jp|com\.mx|com\.br|in)$/
export function validateListingSpec(raw: unknown): ListingSpec {
  const o = obj(raw)
  const store = str(o, 'store', STORES, true) || 'amazon.com'
  const zip = str(o, 'zip', /^[A-Za-z0-9 -]{3,10}$/, true)
  if (!Array.isArray(o.asins) || !o.asins.length || o.asins.length > 6) throw specError('"asins" must list 1-6 ASINs.')
  const asins = o.asins.map(a => { if (typeof a !== 'string' || !ASIN_RE.test(a)) throw specError(`Invalid ASIN: ${JSON.stringify(a)}`); return a })
  const e = o.expect === undefined ? {} : obj(o.expect, 'expect')
  const prices = e.prices === undefined ? undefined : obj(e.prices, 'expect.prices') as Record<string, string>
  return { store, zip, asins, expect: { title: e.title as string | undefined, subtitle: e.subtitle as string | undefined, author: e.author as string | undefined, prices } }
}

/** What the browser extracts; every field is raw page text or null when the element is missing. */
export type RawListing = {
  http: number | null
  url: string
  text: string
  productTitle: string | null
  productSubtitle: string | null
  byline: string | null
  prices: string[]
  swatches: Array<{ text: string; selected: boolean }>
  ratingsText: string | null
  ratingTitle: string | null
  aplus: { present: boolean; images: number; text: string }
  addToCart: boolean
  buyNow: boolean
  oneClick: boolean
  availability: string | null
  deliverTo: string | null
}

export const NOT_SHOWN = 'not_shown'
export const BLOCKED = 'blocked'
type Field<T> = T | typeof NOT_SHOWN | typeof BLOCKED

export function isBlocked(text: string, title: string | null): boolean {
  if (title) return false
  return /Enter the characters you see|Type the characters you see|not a robot|I am human|Robot Check|validateCaptcha|To discuss automated access/i.test(text)
}

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()

export function splitTitle(full: string): { title: string; subtitle: string | null } {
  const i = full.indexOf(': ')
  return i < 0 ? { title: full, subtitle: null } : { title: full.slice(0, i).trim(), subtitle: full.slice(i + 2).trim() }
}

export function parseAuthors(byline: string): string[] {
  // "by Jane Doe (Author), John Roe (Illustrator)" -> ["Jane Doe (Author)", "John Roe (Illustrator)"]
  const s = clean(byline).replace(/^by\s+/i, '').replace(/\s*Format:.*$/i, '')
  return s.split(/\s*,\s*(?=[^()]*(?:\(|$))/).map(x => x.trim()).filter(Boolean)
}

export function parseFormats(swatches: RawListing['swatches']): Array<{ format: string; price: string | null; selected: boolean }> {
  const seen = new Set<string>()
  const result: Array<{ format: string; price: string | null; selected: boolean }> = []
  for (const s of swatches) {
    const lines = s.text.split('\n').map(x => x.trim()).filter(Boolean)
    const format = lines.find(l => /^(Kindle|Paperback|Hardcover|Audiobook|Audible|Board book|Spiral-bound|Library Binding|Mass Market Paperback)/i.test(l))
    if (!format || seen.has(format)) continue
    seen.add(format)
    const price = lines.find(l => /^(from\s+)?[$£€¥₹]|^(CA\$|A\$|R\$|MX\$)/i.test(l) || /\d+[.,]\d\d/.test(l)) ?? null
    result.push({ format, price: price ? price.replace(/^from\s+/i, '') : null, selected: s.selected })
  }
  return result
}

export function parseReviews(raw: RawListing): {
  ratings: Field<number>; rating: Field<number>; reviewsSection: 'shown' | 'none' | 'hidden_logged_out' | typeof NOT_SHOWN
} {
  const t = raw.text
  const n = raw.ratingsText?.match(/([\d,]+)\s+(global\s+)?ratings?/i)
  const r = raw.ratingTitle?.match(/([\d.]+) out of 5/)
  const loggedOut = /Sign in to see customer reviews/i.test(t)
  const none = /No customer reviews|There are 0 customer reviews|Be the first to review/i.test(t)
  return {
    ratings: n ? Number(n[1].replace(/,/g, '')) : none ? 0 : NOT_SHOWN,
    rating: r ? Number(r[1]) : NOT_SHOWN,
    reviewsSection: loggedOut ? 'hidden_logged_out' : none ? 'none' : n ? 'shown' : NOT_SHOWN,
  }
}

export function interpretListing(asin: string, raw: RawListing, zip: string, expect: ListingSpec['expect']) {
  if (isBlocked(raw.text, raw.productTitle)) {
    return { asin, url: raw.url.split('?')[0], http: raw.http, status: BLOCKED, note: 'Amazon showed a robot check; nothing on this page was read. Not a negative result.' }
  }
  if (!raw.productTitle) return { asin, url: raw.url, http: raw.http, status: 'no_product_page', note: clean(raw.text).slice(0, 200) }
  const full = clean(raw.productTitle)
  const { title, subtitle } = splitTitle(full)
  const authors = raw.byline ? parseAuthors(raw.byline) : []
  const formats = parseFormats(raw.swatches)
  const selected = formats.filter(f => f.selected)
  const price = (selected.length === 1 ? selected[0].price : null) || clean(raw.prices.find(p => clean(p)) ?? '') || NOT_SHOWN
  const bylineFormat = raw.byline?.match(/Format:\s*(.+)$/i)?.[1]?.trim()
  const reviews = parseReviews(raw)
  const shipBlock = /cannot be shipped to your selected delivery location/i.test(raw.text)
  const orderable = raw.addToCart || raw.buyNow || raw.oneClick
  const checks: Record<string, boolean> = {}
  if (expect.title !== undefined) checks.title = title === expect.title
  if (expect.subtitle !== undefined) checks.subtitle = subtitle === expect.subtitle
  if (expect.author !== undefined) checks.author = authors.some(a => a.replace(/\s*\(.*\)$/, '') === expect.author)
  const wantPrice = expect.prices?.[asin]
  if (wantPrice !== undefined) checks.price = typeof price === 'string' && price.replace(/[^\d.]/g, '') === Number(wantPrice).toFixed(2)
  return {
    asin, url: raw.url, http: raw.http, status: 'read',
    fullTitle: full, title, subtitle: subtitle ?? NOT_SHOWN,
    format: bylineFormat || (selected.length === 1 ? selected[0].format : null) || clean(raw.productSubtitle) || NOT_SHOWN,
    authors: authors.length ? authors : NOT_SHOWN,
    price,
    formats: formats.length ? formats : NOT_SHOWN,
    linkedFormats: formats.length > 1,
    ...reviews,
    aplus: raw.aplus.present ? { shown: true, images: raw.aplus.images, heading: /From the Publisher/i.test(raw.aplus.text) ? 'From the Publisher' : null } : { shown: false },
    deliverTo: clean(raw.deliverTo) || NOT_SHOWN,
    zipApplied: zip ? clean(raw.deliverTo).includes(zip.split(' ')[0]) : null,
    orderable: shipBlock ? false : orderable,
    buttons: { addToCart: raw.addToCart, buyNow: raw.buyNow, oneClick: raw.oneClick },
    availability: clean(raw.availability) || NOT_SHOWN,
    shipBlock,
    checks: Object.keys(checks).length ? checks : undefined,
  }
}
