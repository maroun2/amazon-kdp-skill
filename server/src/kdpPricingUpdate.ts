import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import { runBatch } from './batch.js'
import { NOT_CHECKED, onFreshPage } from './bookState.js'
import { fetchBookMetadata, setupPageUrl, withKdpPage } from './kdpMetadata.js'
import { kdpGoto } from './kdpHttp.js'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  patchBookInCache,
} from './metadataStore.js'
import { dismissKdpOverlays, saveDraft } from './kdpUiHelpers.js'
import { collectPageErrors, setupTargetFromUrl } from './kdpWizard.js'
import { expectSame, proveOutcome, settlePage } from './writeGate.js'

const PARSE_PRICING_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../browser/parseBookPricing.js'),
  'utf8',
)

const FILL_PRICING_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../browser/fillBookPricing.js'),
  'utf8',
)

export type KdpPricingChanges = {
  listPriceUsd?: string
  prices?: Record<string, string>
  territory?: 'worldwide' | 'individual'
  royaltyPlan?: string
  kdpSelect?: boolean
}

export type KdpPricingUpdateOptions = {
  /** Default true: nothing is saved unless the caller passes false. */
  dryRun?: boolean
}

export type KdpPricingUpdateResult = {
  titleId: string
  format: KdpBookFormat
  dryRun: boolean
  filled: string[]
  skipped: string[]
  saved: boolean
  errors: string[]
  book: KdpBookMetadata | null
}

type FillResult = { filled: string[]; skipped: string[] }

function buildFillPayload(changes: KdpPricingChanges): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (changes.listPriceUsd !== undefined) payload.listPriceUsd = changes.listPriceUsd
  if (changes.prices !== undefined) payload.prices = changes.prices
  if (changes.territory !== undefined) payload.territory = changes.territory
  if (changes.royaltyPlan !== undefined) payload.royaltyPlan = changes.royaltyPlan
  if (changes.kdpSelect !== undefined) payload.kdpSelect = changes.kdpSelect
  return payload
}

function hasChanges(changes: KdpPricingChanges): boolean {
  return Object.keys(buildFillPayload(changes)).length > 0
}

async function fillPricingPage(
  page: Page,
  format: KdpBookFormat,
  changes: KdpPricingChanges,
): Promise<FillResult> {
  const payload = buildFillPayload(changes)
  return page.evaluate(
    `(${FILL_PRICING_FN})(${JSON.stringify(format)}, ${JSON.stringify(payload)})`,
  ) as Promise<FillResult>
}

/** Poll until KDP unlocks the pricing page (content processing complete). */
export async function waitForPricingPageReady(
  page: Page,
  format: KdpBookFormat,
  titleId: string,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 600_000
  const deadline = Date.now() + timeoutMs
  const pricingUrl = setupPageUrl(format, titleId, 'pricing')

  while (Date.now() < deadline) {
    const response = await kdpGoto(page, pricingUrl, {
      waitUntil: 'networkidle',
      timeout: 120_000,
    }).catch(() => null)

    if (response?.ok() && (await isPricingPageReady(page))) return true
    await page.waitForTimeout(10_000)
  }
  return false
}

export async function isPricingPageReady(page: Page): Promise<boolean> {
  return page.evaluate(`(() => {
    if (document.title === 'Server Busy') return false
    return (
      !!document.getElementById('price-input-usd') ||
      !!document.querySelector('input[name="data[print_book][list_price][USD][amount]"]') ||
      !!document.querySelector('input[name="data[print_book][list_price][US][amount]"]') ||
      !!document.querySelector('input[name="data[digital][royalty_plan]"]') ||
      !!document.querySelector('input[name="data[digital][channels][amazon][US][price_vat_inclusive]"]') ||
      !!document.querySelector('input[name="data[digital][royalty_rate]-radio"]') ||
      !!document.querySelector('input[name="data[is_select]-check"]')
    )
  })()`) as Promise<boolean>
}

export async function openPricingPageWithRetry(
  page: Page,
  format: KdpBookFormat,
  titleId: string,
): Promise<void> {
  const pricingUrl = setupPageUrl(format, titleId, 'pricing')

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await page.waitForTimeout(3000 + attempt * 2000)

    const response = await kdpGoto(page, pricingUrl, {
      waitUntil: 'networkidle',
      timeout: 120_000,
    })

    if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
    if (!response?.ok()) {
      throw new KdpClientError(`Could not open KDP pricing page for ${titleId} (${format}).`)
    }

    if (await isPricingPageReady(page)) {
      const target = setupTargetFromUrl(page.url())
      if (target?.titleId === titleId && target.format === format && target.step === 'pricing') return
      throw new KdpClientError(`KDP did not open the pricing page of ${titleId} (${format}).`)
    }
  }

  throw new KdpClientError(
    `KDP pricing page did not load for ${titleId} (${format}).`,
  )
}

export type ShownPricing = {
  prices: Record<string, string>
  territory: string
  territories: string[] | string
  royalty: string
  homeMarketplace: string
  kdpSelect: boolean | string
}

/** Every pricing choice the open page shows. A value it does not have is "not checked". */
export async function readPricingForm(page: Page): Promise<ShownPricing> {
  const shown = (await page.evaluate(`(() => {
    const parsed = (${PARSE_PRICING_FN})()
    const value = (selector) => document.querySelector(selector)?.value || ''
    const select = document.querySelector('input[name="data[is_select]-check"]')
    const select2 = document.querySelector('input[name="data[digital][kdp_select_enrolled]"], input[name="data[is_select]"]')
    const areas = [...document.querySelectorAll('input[name^="data[digital][territory_rights]"][type=checkbox]')]
    const home = document.querySelector('select[name$="[home_marketplace]"]')
    return {
      prices: parsed.prices,
      legacyUsd: value('input[name="data[print_book][list_price][USD][amount]"]') || value('input[name="data[print_book][list_price][US][amount]"]'),
      territory: parsed.territory,
      territories: areas.length === 0 ? null : areas.every((el) => el.checked) ? ['all'] : areas.filter((el) => el.checked).map((el) => el.name + '=' + el.value),
      royalty: value('input[name="data[digital][royalty_rate]-radio"]:checked') || value('input[name="data[digital][royalty_rate]"]') || parsed.royaltyPlan,
      homeMarketplace: home?.value || '',
      kdpSelect: select ? select.checked : select2 ? parsed.kdpSelect : null,
    }
  })()`)) as { prices: Record<string, string>; legacyUsd: string; territory: string; territories: string[] | null; royalty: string; homeMarketplace: string; kdpSelect: boolean | null }
  const prices = { ...(shown.legacyUsd ? { USD: shown.legacyUsd } : {}), ...shown.prices }
  return {
    prices: Object.fromEntries(Object.entries(prices).map(([market, price]) => [market, money(price) || price])),
    territory: shown.territory || NOT_CHECKED,
    territories: shown.territories ?? NOT_CHECKED,
    royalty: shown.royalty || NOT_CHECKED,
    homeMarketplace: shown.homeMarketplace || NOT_CHECKED,
    kdpSelect: shown.kdpSelect ?? NOT_CHECKED,
  }
}

function money(v: string | undefined): string {
  const n = Number(String(v ?? '').replace(',', '.').trim())
  return v && Number.isFinite(n) ? n.toFixed(2) : ''
}

/**
 * Differences between the wanted pricing and what the open pricing page shows.
 * A value the page does not show counts as a difference: nothing unread goes live.
 */
export async function pricingMismatches(page: Page, changes: KdpPricingChanges): Promise<string[]> {
  const shown = await readPricingForm(page)
  const problems: string[] = []
  const compare = (name: string, wanted: string, actual: string): void => {
    if (!actual || wanted !== actual) problems.push(`${name}: wanted ${wanted}, page shows ${actual || 'nothing'}`)
  }
  if (changes.listPriceUsd !== undefined) compare('listPriceUsd', money(changes.listPriceUsd), shown.prices.USD ?? shown.prices.US ?? '')
  const markets: Record<string, string> = { USD: 'US', GBP: 'UK', EUR: 'DE' }
  for (const [code, value] of Object.entries(changes.prices ?? {})) {
    const key = code.toUpperCase()
    compare(`prices.${key}`, money(value), shown.prices[key] ?? shown.prices[markets[key] ?? ''] ?? '')
  }
  if (changes.territory !== undefined) compare('territory', changes.territory, shown.territory)
  if (changes.royaltyPlan !== undefined) {
    const rate = (v: string): string => v.match(/70|35/)?.[0] ?? ''
    compare('royaltyPlan', rate(changes.royaltyPlan), rate(shown.royalty))
  }
  if (changes.kdpSelect !== undefined) compare('kdpSelect', String(changes.kdpSelect), String(shown.kdpSelect))
  return problems
}

export async function updateBookPricingOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpPricingChanges,
  dryRun: boolean,
  options: { skipOpen?: boolean } = {},
): Promise<KdpPricingUpdateResult> {
  if (!options.skipOpen) {
    await openPricingPageWithRetry(page, format, titleId)
  }

  const fillResult = await fillPricingPage(page, format, changes)

  if (changes.listPriceUsd !== undefined) {
    const usd = page.locator('#price-input-usd').first()
    if (await usd.isVisible({ timeout: 3000 }).catch(() => false)) {
      await usd.scrollIntoViewIfNeeded().catch(() => {})
      await usd.click({ timeout: 5000 }).catch(() => {})
      await usd.fill(changes.listPriceUsd)
      await page.waitForTimeout(300)
      if (!fillResult.filled.includes('listPriceUsd')) fillResult.filled.push('listPriceUsd')
      fillResult.skipped = fillResult.skipped.filter((s) => s !== 'listPriceUsd')
    }
  }

  if (changes.territory === 'worldwide') {
    const worldwide = page.locator('#worldwide-rights')
    if (await worldwide.isVisible({ timeout: 2000 }).catch(() => false)) {
      await worldwide.check({ timeout: 5000 }).catch(() => {})
    }
  }

  if (fillResult.skipped.includes('listPriceUsd') && changes.listPriceUsd !== undefined) {
    await page.evaluate(
      `(price) => {
        const el =
          document.getElementById('price-input-usd') ||
          document.querySelector('input[name="data[print_book][list_price][USD][amount]"]') ||
          document.querySelector('input[name="data[print_book][list_price][US][amount]"]')
        if (el) {
          el.value = price
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
      }`,
      changes.listPriceUsd,
    )
    if (!fillResult.filled.includes('listPriceUsd')) {
      fillResult.filled.push('listPriceUsd')
      fillResult.skipped = fillResult.skipped.filter((s) => s !== 'listPriceUsd')
    }
  }

  if (fillResult.skipped.length > 0 && (fillResult.filled.length === 0 || !dryRun)) {
    throw new KdpClientError(
      `Could not find editable pricing fields: ${fillResult.skipped.join(', ')}. Nothing was saved.`,
    )
  }

  if (dryRun) {
    return {
      titleId,
      format,
      dryRun: true,
      filled: fillResult.filled,
      skipped: fillResult.skipped,
      saved: false,
      errors: [],
      book: null,
    }
  }

  await dismissKdpOverlays(page)
  await settlePage(page)
  const wrong = [...await pricingMismatches(page, changes), ...await collectPageErrors(page)]
  if (wrong.length > 0) throw new KdpClientError(`Nothing was saved, because the form does not hold the wanted pricing: ${wrong.join('; ')}`)

  // Throws DraftSaveUnavailableError when the page offers only "Save and Publish".
  await saveDraft(page, titleId, format)
  await proveOutcome(`Saving the pricing of ${titleId} (${format})`, async () => {
    await page.waitForTimeout(5000)
    const refused = await collectPageErrors(page)
    // This page still shows what was typed. Only a new load shows what KDP stored.
    const different = await onFreshPage(page, async (fresh) => {
      await openPricingPageWithRetry(fresh, format, titleId)
      return pricingMismatches(fresh, changes)
    })
    if (different.length > 0) expectSame([...different, ...refused])
  })

  const book = await onFreshPage(page, (parse) => fetchBookMetadata(page, parse, { titleId, format })).catch(() => null)
  if (book) await patchBookInCache(book)
  return { titleId, format, dryRun: false, filled: fillResult.filled, skipped: [], saved: true, errors: [], book }
}

export async function updateBookPricing(
  titleId: string,
  format: KdpBookFormat,
  changes: KdpPricingChanges,
  options: KdpPricingUpdateOptions = {},
): Promise<KdpPricingUpdateResult> {
  if (!titleId.trim()) throw new KdpClientError('titleId is required.')
  if (!hasChanges(changes)) throw new KdpClientError('No pricing changes provided.')

  const dryRun = options.dryRun ?? true

  return withKdpPage(
    async (page) => updateBookPricingOnPage(page, titleId, format, changes, dryRun),
    { headless: false, access: dryRun ? 'read' : 'draft' },
  )
}

export async function updateBookPricingBatch(
  updates: Array<{ titleId: string; format: KdpBookFormat; changes: KdpPricingChanges }>,
  options: KdpPricingUpdateOptions = {},
): Promise<{ dryRun: boolean; results: KdpPricingUpdateResult[]; succeeded: number; failed: number; code?: string }> {
  const dryRun = options.dryRun ?? true
  const { results, code } = await runBatch(updates,
    (u) => updateBookPricing(u.titleId, u.format, u.changes, { dryRun }),
    (u, error): KdpPricingUpdateResult =>
      ({ titleId: u.titleId, format: u.format, dryRun, filled: [], skipped: [], saved: false, errors: [error], book: null }))
  const good = results.filter((r) => r.saved || (dryRun && r.filled.length > 0)).length
  return { dryRun, results, succeeded: good, failed: results.length - good, code }
}
