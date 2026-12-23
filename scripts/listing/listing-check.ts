/**
 * listing:check — read-only check of public Amazon product pages.
 * Throwaway logged-out browser context over the owned egress route (amazon.com refuses curl).
 * The delivery ZIP is set inside that context only; no account address is touched.
 *   npm run listing:check -- spec.json [--out DIR]
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Page } from 'playwright'
import { type CommandDef, runCommand, startedAs } from '../lib/command.js'
import { bodyText } from '../lib/page.js'
import { interpretListing, isBlocked, validateListingSpec, type ListingSpec, type RawListing } from './listing-lib.js'

async function setZip(page: Page, zip: string): Promise<string | null> {
  const dl = page.locator('#nav-global-location-popover-link, #glow-ingress-block').first()
  if (!(await dl.count())) return 'no Deliver-to control'
  const before = (await dl.innerText().catch(() => '')).replace(/\s+/g, ' ')
  if (before.includes(zip.split(' ')[0])) return null
  await dl.click({ force: true }); await page.waitForTimeout(3000)
  const parts = zip.split(' ')
  if (parts.length === 2 && await page.locator('#GLUXZipUpdateInput_0').count()) {
    await page.locator('#GLUXZipUpdateInput_0').fill(parts[0]); await page.locator('#GLUXZipUpdateInput_1').fill(parts[1])
  } else {
    const input = page.locator('#GLUXZipUpdateInput, #GLUXPostalCodeWithCity_PostalCodeInput').first()
    if (!(await input.count())) return 'no ZIP input in Deliver-to dialog'
    await input.fill(zip)
  }
  await page.locator('#GLUXZipUpdate input, #GLUXZipUpdate, #GLUXPostalCodeWithCityApplyButton').first().click({ force: true }).catch(() => {})
  await page.waitForTimeout(3000)
  const done = page.locator('#GLUXConfirmClose, .a-popover-footer button, button[name="glowDoneButton"]').first()
  if (await done.count()) await done.click({ force: true }).catch(() => {})
  await page.waitForTimeout(2000)
  await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForTimeout(6000)
  return null
}

async function extract(page: Page, http: number | null): Promise<RawListing> {
  const q = async (sel: string) => { const l = page.locator(sel).first(); return (await l.count()) ? (await l.innerText().catch(() => '')) : null }
  const attr = async (sel: string, a: string) => { const l = page.locator(sel).first(); return (await l.count()) ? await l.getAttribute(a).catch(() => null) : null }
  const prices: string[] = []
  for (const sel of ['#kindle-price', '#corePrice_feature_div .a-offscreen', '#price', '#corePriceDisplay_desktop_feature_div .a-offscreen', '#tmm-grid-swatch-PAPERBACK .slot-price'])
    prices.push((await q(sel)) ?? '')
  const swatches = await page.evaluate(() => Array.from(document.querySelectorAll('#tmmSwatches .swatchElement, #tmmSwatches li, #tmm-grid-swatch-PAPERBACK, #tmm-grid-swatch-KINDLE, #tmm-grid-swatch-HARDCOVER, [id^="tmm-grid-swatch-"]'))
    .map(e => ({ text: (e as HTMLElement).innerText || '', selected: (e as HTMLElement).classList.contains('selected') || (e as HTMLElement).getAttribute('aria-checked') === 'true' })))
  const aplus = await page.evaluate(() => {
    // Several empty A+ placeholders exist on every page (brand story first): take the one with content.
    const els = Array.from(document.querySelectorAll('#aplus, #aplus_feature_div, #aplusBrandStory_feature_div, #aplus3p_feature_div')) as HTMLElement[]
    const best = els.map(e => ({ images: e.querySelectorAll('img').length, text: (e.innerText || '').trim() })).sort((a, b) => b.images - a.images || b.text.length - a.text.length)[0]
    return { present: !!best && (best.images > 0 || best.text.length > 40), images: best?.images ?? 0, text: (best?.text ?? '').slice(0, 300) }
  })
  return {
    http, url: page.url(), text: await bodyText(page),
    productTitle: await q('#productTitle'), productSubtitle: await q('#productSubtitle'), byline: await q('#bylineInfo'),
    prices, swatches,
    ratingsText: await q('#acrCustomerReviewText'), ratingTitle: await attr('#acrPopover', 'title'),
    aplus,
    addToCart: !!(await page.locator('#add-to-cart-button').count()),
    buyNow: !!(await page.locator('#buy-now-button').count()),
    oneClick: !!(await page.locator('#one-click-button, #buyOneClick, input[name="submit.buy-now-with-1-click"]').count()),
    availability: await q('#availability'),
    deliverTo: await q('#glow-ingress-line2, #nav-global-location-popover-link'),
  }
}

export const command: CommandDef<ListingSpec> = {
  name: 'listing:check', kind: 'read', browser: 'public', service: 'reports',
  usage: 'npm run listing:check -- spec.json [--out DIR]',
  viewport: { width: 1400, height: 1100 },
  validate: validateListingSpec,
  run: async ({ spec, page, log, out }) => {
    page.setDefaultTimeout(15_000)
    const items = []
    for (const asin of spec.asins) {
      const url = `https://www.${spec.store}/dp/${asin}`
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => null)
      await page.waitForTimeout(6000)
      const title0 = await page.locator('#productTitle').count() ? 'x' : null
      if (!isBlocked(await bodyText(page), title0)) {
        for (const n of ['Accept', 'Accept Cookies', 'Continue shopping', 'Dismiss'])
          await page.getByRole('button', { name: n, exact: true }).first().click({ force: true, timeout: 2000 }).catch(() => {})
        if (spec.zip && title0) { const note = await setZip(page, spec.zip); if (note) log({ asin, zipNote: note }) }
      }
      // A+ and review blocks load lazily: scroll through the page once before reading it.
      for (let y = 0; y < 12; y++) { await page.mouse.wheel(0, 1400); await page.waitForTimeout(700) }
      await page.waitForTimeout(2500)
      await page.evaluate('window.scrollTo(0, 0)')
      const raw = await extract(page, resp?.status() ?? null)
      await page.screenshot({ path: path.join(out, `${asin}.png`) }).catch(() => {})
      fs.writeFileSync(path.join(out, `${asin}.txt`), raw.url + '\n\n' + raw.text)
      if (process.env.LISTING_DEBUG) fs.writeFileSync(path.join(out, `${asin}-debug.json`), JSON.stringify(await page.evaluate(() => ({
        swatches: Array.from(document.querySelectorAll('[id^="tmm-grid-swatch-"], #tmmSwatches li, #tmmSwatches .swatchElement')).map(e => [e.id, (e as HTMLElement).className, e.getAttribute('aria-checked'), (e as HTMLElement).innerText.slice(0, 80)]),
        prices: Array.from(document.querySelectorAll('#kindle-price, #corePrice_feature_div .a-offscreen, #price, .a-price .a-offscreen, #kindle-price-column')).map(e => [e.id, (e as HTMLElement).className, (e as HTMLElement).innerText || e.textContent]),
        aplus: Array.from(document.querySelectorAll('[id*=aplus]')).map(e => [e.id, (e as HTMLElement).innerText.length, e.querySelectorAll('img').length]),
        subtitle: Array.from(document.querySelectorAll('#productSubtitle, #productBinding, [id*=ubtitle]')).map(e => [e.id, (e as HTMLElement).innerText]),
      })), null, 1))
      const item = interpretListing(asin, raw, spec.zip, spec.expect)
      log({ asin, status: item.status })
      items.push(item)
    }
    return { store: spec.store, zip: spec.zip || null, loggedOut: true, blocked: items.filter(i => i.status === 'blocked').length, items }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
