/**
 * Kindle eBook helpers: spec, page readers (content, pricing, Bookshelf row) and form setters.
 * Lessons encoded:
 * - DRM cannot be changed after the eBook is published; every DRM change prints that warning and
 *   a live title's locked DRM control is reported, never forced.
 * - After a new upload KDP shows "I confirm that my answers are accurate" boxes (AI disclosure,
 *   accessibility); they must be ticked before Save as Draft keeps the upload.
 * - Layout is judged only in KDP's online previewer (Kindle's renderer), in Phone view; browser
 *   renders of the EPUB are not evidence.
 * - KDP's previewer sometimes shows "encountered a problem": reload, set the device again, go
 *   back to the last good location.
 */
import type { Page } from 'playwright'
import { CmdError, MONEY_RE, absFile, obj, specError, str } from '../lib/command.js'
import { bodyText, open, section, visibleAlerts } from '../lib/page.js'

export const TITLE_RE = /^[A-Z0-9]{10,14}$/
export const setupUrl = (titleId: string, step: 'details' | 'content' | 'pricing') => `https://kdp.amazon.com/en_US/title-setup/kindle/${titleId}/${step}`
export const BOOKSHELF = 'https://kdp.amazon.com/en_US/bookshelf'
export const MARKETS = ['US', 'IN', 'UK', 'DE', 'FR', 'ES', 'IT', 'NL', 'JP', 'BR', 'CA', 'MX', 'AU'] as const
export const DRM_WARNING = 'KDP does not let you change DRM after the eBook is published. Decide before publishing.'

export type AiPart = { amount: string; tools: string[] }
export type KindleSpec = {
  titleId: string
  manuscript: string
  cover: string
  ai: { text: AiPart | null; images: AiPart | null; translations: string } | 'none' | null
  drm: boolean | null
  pricing: { kdpSelect: false; royalty: '35' | '70'; marketplace: string; prices: Record<string, string>; worldwide: true } | null
  preview: { device: 'Phone' | 'Tablet' | 'Kindle E-reader'; from: number; maxPages: number; scale: number; locations: number[] }
  /** Publishing a title that is already live (to apply a new price or file) must be asked for. */
  republish: boolean
}

function aiPart(v: unknown, key: string): AiPart | null {
  if (v === undefined || v === null) return null
  const o = obj(v, key)
  const tools = o.tools
  if (!Array.isArray(tools) || tools.some(t => typeof t !== 'string' || !t.trim()) || tools.length > 5) throw specError(`"${key}.tools" must list 1-5 tool names.`)
  return { amount: str(o, 'amount'), tools: tools as string[] }
}

export function validateKindle(raw: unknown): KindleSpec {
  const o = obj(raw)
  let ai: KindleSpec['ai'] = null
  if (o.aiContent === 'none') ai = 'none'
  else if (o.aiContent !== undefined) {
    const a = obj(o.aiContent, 'aiContent')
    ai = { text: aiPart(a.text, 'aiContent.text'), images: aiPart(a.images, 'aiContent.images'), translations: typeof a.translations === 'string' ? a.translations : 'None' }
  }
  if (o.drm !== undefined && typeof o.drm !== 'boolean') throw specError('"drm" must be true (DRM on) or false (DRM off).')
  let pricing: KindleSpec['pricing'] = null
  if (o.pricing !== undefined) {
    const p = obj(o.pricing, 'pricing')
    if (p.kdpSelect !== false) throw specError('"pricing.kdpSelect" must be false; enrolling in KDP Select is not automated (90-day exclusivity).')
    if (p.royalty !== '35' && p.royalty !== '70') throw specError('"pricing.royalty" must be "35" or "70".')
    if (p.territories !== undefined && p.territories !== 'worldwide') throw specError('Only "territories": "worldwide" is supported.')
    const marketplace = str(p, 'marketplace', /^(US|IN|UK|DE|FR|ES|IT|NL|JP|BR|CA|MX|AU)$/, true) || 'US'
    const prices = obj(p.prices, 'pricing.prices') as Record<string, unknown>
    const out: Record<string, string> = {}
    for (const [m, v] of Object.entries(prices)) {
      if (!(MARKETS as readonly string[]).includes(m)) throw specError(`Unknown marketplace "${m}".`)
      if (typeof v !== 'string' || !MONEY_RE.test(v)) throw specError(`"pricing.prices.${m}" must be a price string like "4.99".`)
      out[m] = v
    }
    if (!out[marketplace]) throw specError(`"pricing.prices" must include the primary marketplace ${marketplace}.`)
    pricing = { kdpSelect: false, royalty: p.royalty, marketplace, prices: out, worldwide: true }
  }
  const pv = o.preview === undefined ? {} : obj(o.preview, 'preview')
  const device = (pv.device ?? 'Phone') as string
  if (!['Phone', 'Tablet', 'Kindle E-reader'].includes(device)) throw specError('"preview.device" must be Phone, Tablet or Kindle E-reader.')
  const int = (v: unknown, d: number, min: number, max: number, k: string) => {
    if (v === undefined) return d
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw specError(`"${k}" must be a whole number ${min}-${max}.`)
    return v as number
  }
  const locs = pv.locations === undefined ? [] : pv.locations
  if (!Array.isArray(locs) || locs.some(l => !Number.isInteger(l) || l < 1)) throw specError('"preview.locations" must be a list of Kindle locations.')
  return {
    titleId: str(o, 'titleId', TITLE_RE),
    manuscript: absFile(o, 'manuscript', /\.(epub|docx|kpf)$/i, true),
    cover: absFile(o, 'cover', /\.(jpe?g|tiff?)$/i, true),
    ai, drm: (o.drm as boolean | undefined) ?? null, pricing,
    republish: o.republish === true,
    preview: { device: device as KindleSpec['preview']['device'], from: int(pv.from, 1, 1, 100000, 'preview.from'), maxPages: int(pv.maxPages, 10, 1, 1500, 'preview.maxPages'), scale: int(pv.scale, 2, 1, 3, 'preview.scale'), locations: locs as number[] },
  }
}

// ---------- readers ----------
export async function openSetup(page: Page, titleId: string, step: 'details' | 'content' | 'pricing'): Promise<void> {
  await open(page, setupUrl(titleId, step))
  await page.waitForTimeout(10_000)
  if (!page.url().includes(titleId)) throw new CmdError('title_not_found', `KDP did not open ${step} for title ${titleId} (landed on ${new URL(page.url()).pathname}).`)
}

export async function readContent(page: Page) {
  const t = await bodyText(page)
  const dom = await page.evaluate(() => {
    const radios = Array.from(document.querySelectorAll('input[name="data[is_drm]-radio"]')) as HTMLInputElement[]
    const sel = (id: string) => { const s = document.getElementById(id) as HTMLSelectElement | null; return s ? s.options[s.selectedIndex]?.text ?? null : null }
    const tools = (k: string) => Array.from(document.querySelectorAll(`input[aria-labelledby="generative-ai-questionnaire-${k}-tools-prompt"]`)).map(e => (e as HTMLInputElement).value).filter(Boolean)
    return {
      drmRadios: radios.map(r => ({ value: r.value, checked: r.checked, disabled: r.disabled })),
      drmHidden: (document.querySelector('[name="data[is_drm]"]') as HTMLInputElement | null)?.value ?? null,
      isbn: (document.querySelector('[name="data[digital_isbn]"]') as HTMLInputElement | null)?.value ?? null,
      ai: { text: sel('generative-ai-questionnaire-text'), textTools: tools('text'), images: sel('generative-ai-questionnaire-images'), imageTools: tools('images'), translations: sel('generative-ai-questionnaire-translations') },
      confirmBoxes: Array.from(document.querySelectorAll('input[type=checkbox]')).filter(c => /confirm that my answers are accurate/i.test((c.closest('label') as HTMLElement | null)?.innerText || (c.parentElement as HTMLElement | null)?.innerText || c.getAttribute('aria-label') || '')).map(c => (c as HTMLInputElement).checked),
      previewButton: !!document.querySelector('#digital-preview-announce'),
      manuscriptAccept: (document.querySelector('#data-assets-interior-file-upload-AjaxInput') as HTMLInputElement | null)?.getAttribute('accept') ?? null,
    }
  })
  const drm = dom.drmRadios.find(r => r.checked)?.value
  return {
    manuscript: section(t, 'Manuscript', 'Digital Rights Management', 900).replace(/\s+/g, ' ').trim(),
    manuscriptFile: t.match(/Manuscript "([^"]+)" uploaded successfully/)?.[1] ?? null,
    cover: section(t, 'Kindle eBook Cover', 'AI-Generated Content', 600).replace(/\s+/g, ' ').trim(),
    drm: drm === 'true' ? 'on' : drm === 'false' ? 'off' : 'not_set',
    drmLocked: dom.drmRadios.length > 0 && dom.drmRadios.every(r => r.disabled),
    ...dom,
    preview: section(t, 'Kindle eBook Preview', 'Kindle eBook ISBN', 700).replace(/\s+/g, ' ').trim(),
    converting: /We are converting your file/.test(t),
    alerts: await visibleAlerts(page),
  }
}

export const READ_PRICING = () => {
  const q = (s: string) => document.querySelector(s) as HTMLInputElement | null
  const t = document.body.innerText
  const rows = ['US', 'IN', 'UK', 'DE', 'FR', 'ES', 'IT', 'NL', 'JP', 'BR', 'CA', 'MX', 'AU'].map(m => {
    const inp = q(`input[name="data[digital][channels][amazon][${m}][price_vat_inclusive]"]`)
    let row: HTMLElement | null = inp
    for (let k = 0; k < 8 && row && row.tagName !== 'TR'; k++) row = row.parentElement
    return { market: m, price: inp?.value ?? null, row: (row?.innerText || '').replace(/\s+/g, ' ').slice(0, 220) }
  })
  const territories = Array.from(document.querySelectorAll('input[name^="data[digital][territory_rights]"][type=checkbox]')) as HTMLInputElement[]
  return {
    kdpSelect: q('input[name="data[is_select]-check"]')?.checked ?? null,
    royalty: (Array.from(document.querySelectorAll('input[name="data[digital][royalty_rate]-radio"]')) as HTMLInputElement[]).find(r => r.checked)?.value ?? null,
    marketplace: (document.querySelector('select[name="data[digital][home_marketplace]"]') as HTMLSelectElement | null)?.value ?? null,
    territoriesAll: territories.length > 0 && territories.every(c => c.checked),
    territoryCount: territories.length,
    rows,
    fileSize: (t.match(/Your book file size after conversion is [^\n]*/) || [''])[0],
    publishButton: Array.from(document.querySelectorAll('button, input[type=submit], span.a-button-text')).some(b => /Publish Your Kindle eBook/.test((b as HTMLElement).innerText || (b as HTMLInputElement).value || '')),
    alerts: Array.from(document.querySelectorAll('.a-alert-error, .a-alert-warning, .a-alert-inline-error')).filter(e => (e as HTMLElement).offsetParent).map(e => (e as HTMLElement).innerText.trim().slice(0, 400)).filter(Boolean),
  }
}
export type PricingState = ReturnType<typeof READ_PRICING>
export const readPricing = (page: Page) => page.evaluate(READ_PRICING)

/** Differences between the pricing page and the spec; empty means it already matches. */
export function pricingDiff(state: PricingState, want: NonNullable<KindleSpec['pricing']>): string[] {
  const d: string[] = []
  if (state.kdpSelect !== false) d.push(`kdpSelect ${state.kdpSelect} -> false`)
  if (state.royalty !== `${want.royalty}_PERCENT`) d.push(`royalty ${state.royalty} -> ${want.royalty}_PERCENT`)
  if (state.marketplace !== want.marketplace) d.push(`marketplace ${state.marketplace} -> ${want.marketplace}`)
  if (!state.territoriesAll) d.push('territories -> worldwide')
  for (const [m, p] of Object.entries(want.prices)) {
    const cur = state.rows.find(r => r.market === m)?.price ?? null
    if (cur === null || Number(cur) !== Number(p)) d.push(`${m} price ${cur} -> ${p}`)
  }
  return d
}

/** Bookshelf row that links to this title id: status, price, ASIN. */
export async function readBookshelfRow(page: Page, titleId: string) {
  await open(page, BOOKSHELF)
  await page.waitForTimeout(12_000)
  const r = await page.evaluate((id: string) => {
    const link = Array.from(document.querySelectorAll('a')).find(a => (a as HTMLAnchorElement).href.includes(id))
    let el: HTMLElement | null = link as HTMLElement | null
    for (let k = 0; k < 25 && el; k++) { el = el.parentElement; if (el && /Kindle eBook|Paperback|Hardcover/.test(el.innerText || '') && (el.innerText || '').length > 120) break }
    if (el) el.scrollIntoView()
    const links = el ? Array.from(el.querySelectorAll('a')).map(a => (a as HTMLAnchorElement).href).filter(h => /amazon\.[a-z.]+\/dp\//.test(h)) : []
    return { found: !!el, text: (el?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1500), links: [...new Set(links)] }
  }, titleId)
  if (!r.found) return { found: false }
  const kindle = r.text.split(/Paperback|Hardcover/)[0]
  return {
    found: true,
    status: kindle.match(/\b(LIVE|Live|IN REVIEW|In review|DRAFT|Draft|PUBLISHING|Publishing|BLOCKED|Blocked|Unpublished)\b/)?.[1] ?? null,
    asin: kindle.match(/ASIN:?\s*(B0[A-Z0-9]{8})/)?.[1] ?? null,
    price: kindle.match(/\$\d+\.\d\d\s*USD/)?.[0] ?? null,
    rowText: r.text,
    links: r.links,
  }
}
