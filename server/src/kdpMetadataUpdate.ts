import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import { type BookDetails, fetchBookMetadata, setupPageUrl, withKdpPage } from './kdpMetadata.js'
import { kdpGoto } from './kdpHttp.js'
import { saveDraft } from './kdpUiHelpers.js'
import { runBatch } from './batch.js'
import { onFreshPage, readSavedDetails } from './bookState.js'
import { ensureReleaseDateScheduled, resolveTitleIdAfterSave } from './kdpCreateTitle.js'
import type { KdpCategorySpec } from './kdpCategories.js'
import { collectPageErrors, setupTargetFromUrl } from './kdpWizard.js'
import { gatherBlockers, runWithRecovery, type RecoveryAttempt } from './kdpRecovery.js'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  patchBookInCache,
  readMetadataCache,
} from './metadataStore.js'
import { OutcomeUnknownError, proveOutcome } from './writeGate.js'

const FILL_DETAILS_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../browser/fillBookDetails.js'),
  'utf8',
)

export type KdpMetadataChanges = {
  title?: string
  subtitle?: string
  description?: string
  descriptionHtml?: string
  keywords?: string[]
  seriesTitle?: string
  seriesNumber?: string
  primaryAuthor?: { firstName?: string; lastName?: string }
  contributors?: Array<{ role: string; firstName: string; lastName: string }>
  language?: string
  publisherLabel?: string
  editionNumber?: string
  readingInterestAgeMin?: string
  readingInterestAgeMax?: string
  isPublicDomain?: boolean
  isAdultContent?: boolean
  largePrint?: boolean
}

export type KdpMetadataUpdateOptions = {
  /** Default true: nothing is saved unless the caller passes false. */
  dryRun?: boolean
}

export type KdpMetadataUpdateResult = {
  titleId: string
  format: KdpBookFormat
  dryRun: boolean
  filled: string[]
  skipped: string[]
  saved: boolean
  errors: string[]
  book: KdpBookMetadata | null
  recoveryLog?: RecoveryAttempt[]
}

export type KdpMetadataBatchUpdateResult = {
  dryRun: boolean
  results: KdpMetadataUpdateResult[]
  succeeded: number
  failed: number
  code?: string
}

type FillResult = {
  filled: string[]
  skipped: string[]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function plainTextToDescriptionHtml(text: string): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (paragraphs.length === 0) return ''
  return sanitizeDescriptionHtml(
    paragraphs.map((p) => `<p>${escapeHtml(p.replace(/\n/g, ' '))}</p>`).join(''),
  )
}

/** KDP silently drops descriptions that use unsupported tags such as h1. */
export function sanitizeDescriptionHtml(html: string): string {
  return html.replace(/<\/?h1\b[^>]*>/gi, (tag) => (/^<h1/i.test(tag) ? '<p><b>' : '</b></p>'))
}

function normalizeKeywords(keywords: string[]): string[] {
  return keywords.slice(0, 7).map((kw) => kw.trim())
}

function buildFillPayload(changes: KdpMetadataChanges): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (changes.title !== undefined) payload.title = changes.title
  if (changes.subtitle !== undefined) payload.subtitle = changes.subtitle
  if (changes.seriesTitle !== undefined) payload.seriesTitle = changes.seriesTitle
  if (changes.seriesNumber !== undefined) payload.seriesNumber = changes.seriesNumber
  if (changes.keywords !== undefined) {
    payload.keywords = normalizeKeywords(changes.keywords)
  }
  if (changes.descriptionHtml !== undefined) {
    payload.descriptionHtml = sanitizeDescriptionHtml(changes.descriptionHtml)
  } else if (changes.description !== undefined) {
    payload.descriptionHtml = plainTextToDescriptionHtml(changes.description)
  }
  if (changes.primaryAuthor !== undefined) {
    payload.primaryAuthor = changes.primaryAuthor
  }
  if (changes.contributors !== undefined) {
    payload.contributors = changes.contributors
  }
  if (changes.language !== undefined) payload.language = changes.language
  if (changes.publisherLabel !== undefined) payload.publisherLabel = changes.publisherLabel
  if (changes.editionNumber !== undefined) payload.editionNumber = changes.editionNumber
  if (changes.readingInterestAgeMin !== undefined) {
    payload.readingInterestAgeMin = changes.readingInterestAgeMin
  }
  if (changes.readingInterestAgeMax !== undefined) {
    payload.readingInterestAgeMax = changes.readingInterestAgeMax
  }
  if (changes.isPublicDomain !== undefined) payload.isPublicDomain = changes.isPublicDomain
  if (changes.isAdultContent !== undefined) payload.isAdultContent = changes.isAdultContent
  if (changes.largePrint !== undefined) payload.largePrint = changes.largePrint
  return payload
}

function hasChanges(changes: KdpMetadataChanges): boolean {
  return Object.keys(buildFillPayload(changes)).length > 0
}

async function fillDetailsPage(
  page: Page,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
): Promise<FillResult> {
  const payload = buildFillPayload(changes)
  if (Object.keys(payload).length === 0) {
    return { filled: [], skipped: [] }
  }
  if (payload.descriptionHtml !== undefined) {
    await page
      .waitForFunction(
        `() => window.CKEDITOR?.instances && Object.keys(window.CKEDITOR.instances).length > 0`,
        { timeout: 15_000 },
      )
      .catch(() => {})
    await page.waitForTimeout(500)
  }
  const fillResult = (await page.evaluate(
    `(${FILL_DETAILS_FN})(${JSON.stringify(format)}, ${JSON.stringify(payload)})`,
  )) as FillResult
  if (payload.descriptionHtml !== undefined) {
    await page.waitForTimeout(1000)
    const hiddenLen = await readOnPageDescriptionLength(page, format)
    if (hiddenLen < 50 && !fillResult.filled.includes('description')) {
      return page.evaluate(
        `(${FILL_DETAILS_FN})(${JSON.stringify(format)}, ${JSON.stringify(payload)})`,
      ) as Promise<FillResult>
    }
  }
  return fillResult
}

export async function ensureLanguageSelected(
  page: Page,
  format: KdpBookFormat,
  language: string,
): Promise<void> {
  const selectId =
    format === 'paperback'
      ? 'data-print-book-language-native'
      : format === 'hardcover'
        ? 'data-hardcover-book-language-native'
        : 'data-language-native'

  const normalized = language.trim().toLowerCase()
  const value =
    normalized === 'english'
      ? 'english'
      : normalized === 'german'
        ? 'german'
        : normalized === 'french'
          ? 'french'
          : normalized === 'spanish'
            ? 'spanish'
            : normalized

  await page.evaluate(
    `(({ id, wantedValue, wantedText }) => {
      const syncHidden = (val) => {
        for (const name of [
          'data[print_book][language]',
          'data[language]',
          'data[hardcover_book][language]',
        ]) {
          const hidden = document.querySelector('input[name="' + name + '"]')
          if (hidden) {
            hidden.value = val
            hidden.dispatchEvent(new Event('change', { bubbles: true }))
          }
        }
      }
      const el = document.getElementById(id)
      if (!el) return
      for (const opt of el.options) {
        if (
          opt.value.toLowerCase() === wantedValue ||
          opt.text.trim().toLowerCase() === wantedText ||
          opt.text.trim().toLowerCase() === wantedValue
        ) {
          el.value = opt.value
          el.dispatchEvent(new Event('change', { bubbles: true }))
          syncHidden(opt.value)
          return
        }
      }
      for (const opt of el.options) {
        if (opt.text.trim().toLowerCase().includes(wantedText)) {
          el.value = opt.value
          el.dispatchEvent(new Event('change', { bubbles: true }))
          syncHidden(opt.value)
          return
        }
      }
    })(${JSON.stringify({ id: selectId, wantedValue: value, wantedText: normalized })})`,
  )

  const dropdown = page
    .locator('label')
    .filter({ hasText: /^Language$/i })
    .locator('..')
    .locator('span.a-button-dropdown')
    .first()
  if (await dropdown.isVisible({ timeout: 2000 }).catch(() => false)) {
    await dropdown.click({ timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(500)
    const wanted = page.locator('a.a-dropdown-link').filter({ hasText: new RegExp(`^\\s*${normalized.replace(/[^\p{L} ]/gu, '.')}\\s*$`, 'iu') }).first()
    if (await wanted.isVisible({ timeout: 2000 }).catch(() => false)) {
      await wanted.click({ timeout: 5000 }).catch(() => {})
      await page.waitForTimeout(500)
    }
  }

  await page.waitForTimeout(500)
  await page.keyboard.press('Escape').catch(() => {})
  const { dismissKdpOverlays } = await import('./kdpUiHelpers.js')
  await dismissKdpOverlays(page)
}

function keywordSlots(keywords: string[]): string[] {
  const slots = normalizeKeywords(keywords)
  while (slots.length < 7) slots.push('')
  return slots.slice(0, 7)
}

/** Text a reader sees. KDP rewrites tags and entities when it stores a description. */
function readableText(html: string): string {
  const named: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' }
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) =>
      dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : named[String(name).toLowerCase()] ?? all)
    .replace(/\s+/g, ' ')
    .trim()
}

/** Differences between wanted metadata and what was read back from KDP. */
export function metadataMismatches(book: BookDetails, changes: KdpMetadataChanges): string[] {
  const problems: string[] = []
  const compare = (name: string, wanted: string | undefined, actual: string, clean = (v: string) => v.replace(/\s+/g, ' ').trim()): void => {
    if (wanted !== undefined && clean(wanted) !== clean(actual)) {
      problems.push(`${name}: wanted "${clean(wanted).slice(0, 80)}", KDP shows "${clean(actual).slice(0, 80)}"`)
    }
  }
  const lower = (v: string) => v.trim().toLowerCase()
  compare('title', changes.title, book.title)
  compare('subtitle', changes.subtitle, book.subtitle)
  compare('description', changes.descriptionHtml ?? changes.description, book.description, readableText)
  compare('seriesTitle', changes.seriesTitle, book.seriesTitle)
  compare('seriesNumber', changes.seriesNumber, book.seriesNumber)
  compare('language', changes.language, book.language, lower)
  compare('publisherLabel', changes.publisherLabel, book.publisherLabel)
  compare('editionNumber', changes.editionNumber, book.editionNumber)
  compare('readingInterestAgeMin', changes.readingInterestAgeMin, book.readingInterestAgeMin, lower)
  compare('readingInterestAgeMax', changes.readingInterestAgeMax, book.readingInterestAgeMax, lower)
  compare('primaryAuthor.firstName', changes.primaryAuthor?.firstName, book.primaryAuthor.firstName)
  compare('primaryAuthor.lastName', changes.primaryAuthor?.lastName, book.primaryAuthor.lastName)
  for (const flag of ['isPublicDomain', 'isAdultContent', 'largePrint'] as const) {
    if (changes[flag] !== undefined) compare(flag, String(changes[flag]), String(book[flag]))
  }
  if (changes.keywords !== undefined) {
    compare('keywords', keywordSlots(changes.keywords).join(' | '), keywordSlots(book.keywords).join(' | '), lower)
  }
  if (changes.contributors !== undefined) {
    const list = (people: KdpBookMetadata['contributors']) => people.map((p) => `${p.role} ${p.firstName} ${p.lastName}`).join(' | ')
    compare('contributors', list(changes.contributors), list(book.contributors), lower)
  }
  return problems
}

export const changesApplied = (book: KdpBookMetadata, changes: KdpMetadataChanges): boolean =>
  metadataMismatches(book, changes).length === 0

/** Differences between the wanted details and categories and what a freshly loaded page shows. */
export async function savedDetailsMismatches(
  page: Page, titleId: string, format: KdpBookFormat, changes: KdpMetadataChanges, categoryNodes?: string[],
): Promise<string[]> {
  if (!hasChanges(changes) && !categoryNodes) return []
  const { book, nodes } = await readSavedDetails(page, titleId, format)
  const differences = metadataMismatches(book, changes)
  if (categoryNodes && [...nodes].sort().join() !== [...categoryNodes].sort().join()) {
    differences.push(`categories: wanted ${categoryNodes.join(', ') || 'none'}, KDP shows ${nodes.join(', ') || 'none'}`)
  }
  return differences
}

async function finalizeMetadataSave(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  fillResult: FillResult,
  categoryNodes?: string[],
): Promise<KdpMetadataUpdateResult> {
  return proveOutcome(`Saving the details of ${titleId} (${format})`, async () => {
    const pageErrors = await filterActionablePageErrors(page, await collectPageErrors(page))
    // A new title gets its id with the first save.
    const savedId = titleId === 'new' ? await resolveTitleIdAfterSave(page, format) : titleId
    // Sent once. KDP may need a moment to show it, so look again, but never save again.
    let differences = await savedDetailsMismatches(page, savedId, format, changes, categoryNodes)
    for (let look = 2; differences.length > 0 && look <= 3; look++) {
      await page.waitForTimeout(10_000)
      differences = await savedDetailsMismatches(page, savedId, format, changes, categoryNodes)
    }
    // The cache is a convenience: a content page that cannot be read yet does not undo the save.
    const book = await onFreshPage(page, (parse) => fetchBookMetadata(page, parse, { titleId: savedId, format })).catch(() => null)
    if (book) await patchBookInCache(book)
    return {
      titleId: savedId,
      format,
      dryRun: false,
      filled: fillResult.filled,
      skipped: fillResult.skipped,
      saved: differences.length === 0,
      errors: differences.length === 0 ? [] : [...pageErrors, ...differences],
      book,
    }
  })
}

/** A save that is not proven after the last look is an unknown outcome, not a failure. */
function requireSaved(result: KdpMetadataUpdateResult): KdpMetadataUpdateResult {
  if (result.saved) return result
  throw new OutcomeUnknownError(`Saving the details of ${result.titleId} (${result.format})`, result.errors.join('; '))
}

function isKnownStaleDetailsWarning(message: string): boolean {
  return /language that was entered|Primary Marketplace Changed/i.test(message)
}

async function isReleaseNowConfigured(page: Page): Promise<boolean> {
  return page.evaluate(`(() => {
    const eventType = document.getElementById('data-release-event-type')?.value
    if (eventType === 'RELEASE_NOW') return true
    return [...document.querySelectorAll('input[name="data[print_book][future_release][enabled]"]')]
      .some((el) => el.value === 'false')
  })()`) as Promise<boolean>
}

async function filterActionablePageErrors(page: Page, errors: string[]): Promise<string[]> {
  const releaseNow = await isReleaseNowConfigured(page)
  return errors.filter((e) => {
    if (isKnownStaleDetailsWarning(e)) return false
    if (releaseNow && /release date is either in the past|previous draft release date/i.test(e)) {
      return false
    }
    return true
  })
}

async function readOnPageDescriptionLength(page: Page, format: KdpBookFormat): Promise<number> {
  return page.evaluate(`(() => {
    const names =
      ${JSON.stringify(
        format === 'paperback'
          ? ['data[print_book][description]']
          : format === 'hardcover'
            ? ['data[hardcover_book][description]']
            : ['data[description]'],
      )}
    for (const name of names) {
      const el = document.querySelector('input[name="' + name + '"]')
      if (el && el.value) return el.value.length
    }
    return 0
  })()`) as Promise<number>
}

async function isDetailsPageReady(page: Page, format: KdpBookFormat): Promise<boolean> {
  return page.evaluate((fmt) => {
    if (document.title === 'Server Busy') return false
    const kwId =
      fmt === 'paperback'
        ? 'data-print-book-keywords-0'
        : fmt === 'hardcover'
          ? 'data-hardcover-book-keywords-0'
          : 'data-keywords-0'
    return !!document.getElementById(kwId)
  }, format)
}

async function bypassServerBusy(page: Page): Promise<void> {
  const title = await page.title()
  if (title !== 'Server Busy') return

  const continueBtn = page
    .locator('input[type="submit"], button, a.a-button-text, span.a-button-inner')
    .filter({ hasText: /continue/i })
    .first()
  if (await continueBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await continueBtn.click({ timeout: 10_000 }).catch(() => {})
    await page.waitForTimeout(2000)
  }
}

async function openDetailsPageWithRetry(
  page: Page,
  format: KdpBookFormat,
  titleId: string,
): Promise<void> {
  const detailsUrl = setupPageUrl(format, titleId, 'details')

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) {
      await page.waitForTimeout(3000 + attempt * 2000)
    }

    const response = await kdpGoto(page, detailsUrl, {
      waitUntil: 'networkidle',
      timeout: 120_000,
    })

    if (page.url().toLowerCase().includes('signin')) {
      throw new KdpAuthError()
    }
    if (!response?.ok()) {
      throw new KdpClientError(
        `Could not open KDP details page for ${titleId} (${format}).`,
      )
    }

    await bypassServerBusy(page)

    if ((await page.title()) === 'Server Busy') {
      await kdpGoto(page, detailsUrl, { waitUntil: 'networkidle', timeout: 120_000 })
    }

    if (await isDetailsPageReady(page, format)) {
      return
    }
  }

  throw new KdpClientError(
    `KDP details page did not load editable fields for ${titleId} (${format}). Amazon may be rate-limiting — try again in a few minutes.`,
  )
}

export async function updateBookMetadata(
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  options: KdpMetadataUpdateOptions = {},
): Promise<KdpMetadataUpdateResult> {
  if (!titleId.trim()) {
    throw new KdpClientError('titleId is required.')
  }
  if (format !== 'kindle' && format !== 'paperback' && format !== 'hardcover') {
    throw new KdpClientError('format must be kindle, paperback, or hardcover.')
  }
  if (!hasChanges(changes)) {
    throw new KdpClientError('No metadata changes provided.')
  }
  if (changes.keywords && changes.keywords.length > 7) {
    throw new KdpClientError('KDP allows at most 7 keywords.')
  }

  const dryRun = options.dryRun ?? true

  return withKdpPage((page) => updateBookMetadataOnPage(page, titleId, format, changes, dryRun),
    { access: dryRun ? 'read' : 'draft' })
}

export async function updateBookMetadataBatch(
  updates: Array<{
    titleId: string
    format: KdpBookFormat
    changes: KdpMetadataChanges
  }>,
  options: KdpMetadataUpdateOptions = {},
): Promise<KdpMetadataBatchUpdateResult> {
  if (updates.length === 0) {
    throw new KdpClientError('No updates provided.')
  }

  const dryRun = options.dryRun ?? true
  const { results, code } = await withKdpPage((page) => runBatch(updates,
    (u) => updateBookMetadataOnPage(page, u.titleId, u.format, u.changes, dryRun),
    (u, error): KdpMetadataUpdateResult =>
      ({ titleId: u.titleId, format: u.format, dryRun, filled: [], skipped: [], saved: false, errors: [error], book: null })),
  { access: dryRun ? 'read' : 'draft' })
  const good = results.filter((r) => r.saved || (dryRun && r.filled.length > 0)).length
  return { dryRun, results, succeeded: good, failed: results.length - good, code }
}

/** The form must take every value. Otherwise a save would store only a part of the request. */
async function fillAllDetails(page: Page, format: KdpBookFormat, changes: KdpMetadataChanges, dryRun: boolean): Promise<FillResult> {
  if (changes.language) await ensureLanguageSelected(page, format, changes.language)
  const fillResult = await fillDetailsPage(page, format, changes)
  if (fillResult.skipped.length > 0 && (fillResult.filled.length === 0 || !dryRun)) {
    throw new KdpClientError(`Could not find editable fields: ${fillResult.skipped.join(', ')}. Nothing was saved.`)
  }
  return fillResult
}

export async function updateBookMetadataOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  dryRun: boolean,
  options: { skipOpen?: boolean } = {},
): Promise<KdpMetadataUpdateResult> {
  if (!options.skipOpen) await openDetailsPageWithRetry(page, format, titleId)
  const { filled, skipped } = await fillAllDetails(page, format, changes, dryRun)
  if (dryRun) return { titleId, format, dryRun: true, filled, skipped, saved: false, errors: [], book: null }

  await saveDraft(page, titleId, format)
  return requireSaved(await finalizeMetadataSave(page, titleId, format, changes, { filled, skipped }))
}

/** Save details and categories together, once. Only filling in the form may be tried again; after the save, KDP is only read. */
export async function saveDetailsOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  options: { categories?: KdpCategorySpec[] } = {},
): Promise<KdpMetadataUpdateResult> {
  const { result: fillResult, recoveryLog } = await runWithRecovery(
    page,
    { step: 'details', language: changes.language },
    async () => {
      // An earlier attempt may have ended on another step, or on another book.
      const at = setupTargetFromUrl(page.url())
      const isOpen = titleId === 'new'
        ? page.url().includes('/details') : at?.titleId === titleId && at.format === format && at.step === 'details'
      if (!isOpen) {
        await openDetailsPageWithRetry(page, format, titleId)
      }
      await ensureReleaseDateScheduled(page)
      return fillAllDetails(page, format, changes, false)
    },
    {
      // The form of a title without an id cannot be opened again.
      maxAttempts: titleId === 'new' ? 1 : 5,
      collectErrors: async (p, err) => {
        const extra = err instanceof Error ? [err.message] : err ? [String(err)] : []
        return gatherBlockers(p, extra)
      },
    },
  )
  let categoryNodes: string[] | undefined
  if (options.categories?.length) {
    // Not part of the retries: its picker has a save button of its own.
    const { updateCategoriesOnPage } = await import('./kdpCategories.js')
    const chosen = await updateCategoriesOnPage(page, titleId, format, options.categories, {
      isAdultContent: changes.isAdultContent,
      language: changes.language,
      persist: false,
    })
    categoryNodes = chosen.browseNodeIds
  }
  await saveDraft(page, titleId, format)
  await page.waitForTimeout(5000)
  const result = await finalizeMetadataSave(page, titleId, format, changes, fillResult, categoryNodes)
  return { ...requireSaved(result), recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined }
}

export async function findBookInCache(
  titleId: string,
  format: KdpBookFormat,
): Promise<KdpBookMetadata | null> {
  const cache = await readMetadataCache()
  return (
    cache?.books.find((b) => b.titleId === titleId && b.format === format) ?? null
  )
}
