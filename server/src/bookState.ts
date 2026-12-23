import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import { kdpGoto } from './kdpHttp.js'
import { type BookDetails, detailsOf, type ParsedDetails, setupPageUrl } from './kdpMetadata.js'
import { fetchPrintSetupContent } from './kdpPrintContent.js'
import { bypassServerBusy, setupTargetFromUrl } from './kdpWizard.js'
import type { KdpBookFormat } from './metadataStore.js'
import { lastUploadedFile } from './uploadLedger.js'

/**
 * What KDP has stored for one book, read from pages that were loaded for this
 * purpose. Approvals are made from it, compared with it again directly before the
 * click, and writes are proven with it. A page where a form was just filled in
 * shows what was typed, so such a page is never used here.
 */

const inPage = (file: string): string =>
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../browser', file), 'utf8')
const READ_FIELDS_FN = inPage('readFields.js')
const READ_STATUS_FN = inPage('readFormatStatus.js')
const PARSE_DETAILS_FN = inPage('parseBookDetails.js')

const BOOKSHELF_URL = 'https://kdp.amazon.com/en_US/bookshelf'
export const NOT_CHECKED = 'not checked'
type Step = 'details' | 'content' | 'pricing'
type Shown = Record<string, unknown>

/** A new tab of the same session, closed afterwards. The caller's page is not touched. */
export async function onFreshPage<T>(page: Page, fn: (fresh: Page) => Promise<T>): Promise<T> {
  const fresh = await page.context().newPage()
  try { return await fn(fresh) } finally { await fresh.close().catch(() => {}) }
}

/** Load a setup page and make sure KDP opened this very book. */
export async function openSetupPage(page: Page, format: KdpBookFormat, titleId: string, step: Step): Promise<void> {
  await kdpGoto(page, setupPageUrl(format, titleId, step), { waitUntil: 'networkidle', timeout: 120_000 })
  await bypassServerBusy(page)
  if (/\/ap\/|signin/i.test(page.url())) throw new KdpAuthError()
  const target = setupTargetFromUrl(page.url())
  if (target?.titleId !== titleId || target.format !== format || target.step !== step) {
    throw new KdpClientError(`KDP did not open the ${step} page of ${titleId} (${format}).`)
  }
}

/** null: the page has no such field. '': the field is empty. */
async function readFields(page: Page, fields: Record<string, string[]>): Promise<Record<string, string | null>> {
  return page.evaluate(`(${READ_FIELDS_FN})(${JSON.stringify(fields)})`) as Promise<Record<string, string | null>>
}

const DETAILS: Record<string, string[]> = {
  title: ['[title]'],
  subtitle: ['[subtitle]'],
  description: ['[description]'],
  language: ['[language]'],
  authorFirstName: ['[primary_author][first_name]'],
  authorLastName: ['[primary_author][last_name]'],
  publisher: ['[publisher_label]'],
  edition: ['[edition_number]'],
  series: ['[series_title]'],
  seriesNumber: ['[series_number]'],
  homeMarketplace: ['[home_marketplace]'],
  ageMin: ['[reading_interest_age][min]'],
  ageMax: ['[reading_interest_age][max]'],
  largePrint: ['[large_print]'],
  adultContent: ['[is_adult_content]-radio', '[is_adult_content]'],
}
const RELEASE: Record<string, string[]> = {
  releaseLater: ['[future_release][enabled]'],
  releaseDate: ['[future_release][release_date]'],
}
const CONTENT: Record<string, string[]> = {
  interiorFile: ['[publisher_interior][source_file_name]'],
  interiorStatus: ['[publisher_interior][status]'],
  coverFile: ['[publisher_cover][source_file_name]'],
  coverStatus: ['[publisher_cover][status]'],
  isbn: ['[free_isbn]', '[owner_isbn]', '[csp_isbn]'],
  imprint: ['[free_imprint]', '[imprint]', '[owner_imprint]', '[csp_imprint]'],
  trimWidth: ['[trim_size][width]'],
  trimHeight: ['[trim_size][height]'],
  inkAndPaper: ['[ink_and_paper]'],
  bleed: ['[interior_has_bleed]'],
  coverFinish: ['[cover_finish]'],
  publisherBarcode: ['[has_publisher_barcode]'],
  pages: ['[page_count]'],
  drm: ['[is_drm]-radio', '[is_drm]'],
  aiContent: ['[generative_ai_questionnaire][contains_ai_content]'],
  aiText: ['[generative_ai_questionnaire][text][amount_and_editing]'],
  aiTextTool: ['[generative_ai_questionnaire][text][tools][0]'],
  aiImages: ['[generative_ai_questionnaire][images][amount_and_editing]'],
  aiImagesTool: ['[generative_ai_questionnaire][images][tools][0]'],
  aiTranslations: ['[generative_ai_questionnaire][translations][amount_and_editing]'],
}

const numbered = (prefix: string, count: number, endings: string[] = ['']): Record<string, string[]> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) =>
    endings.map((ending) => [`${i}${ending}`, [`${prefix}[${i}]${ending}`]])).flat())
/** A list of numbered fields: null when the page has none of them. */
const listOf = (read: Record<string, string | null>): string[] | null => {
  const values = Object.values(read)
  return values.every((v) => v === null) ? null : values.filter((v): v is string => Boolean(v))
}

/** Category node ids stored for the title, from an open details page. */
async function readCategoryNodes(page: Page): Promise<string[] | null> {
  return listOf(await readFields(page, numbered('[selected_browse_nodes]', 3, ['[id]'])))
}

/** Details and category nodes KDP has stored, from the open details page of a fresh load. */
export async function readSavedDetails(page: Page, titleId: string, format: KdpBookFormat): Promise<{ book: BookDetails; nodes: string[] }> {
  return onFreshPage(page, async (fresh) => {
    await openSetupPage(fresh, format, titleId, 'details')
    const book = detailsOf(await fresh.evaluate(`(${PARSE_DETAILS_FN})()`) as ParsedDetails)
    if (!book.title) throw new KdpClientError(`The details page of ${titleId} did not load its form.`)
    return { book, nodes: await readCategoryNodes(fresh) ?? [] }
  })
}

/** A new title is there when a fresh details page shows its form, still empty, with exactly this id in it. */
export async function requireDetailsForm(page: Page, titleId: string, format: KdpBookFormat): Promise<void> {
  await openSetupPage(page, format, titleId, 'details')
  const form = await readFields(page, { id: ['[title_id]'], title: ['[title]'] })
  if (form.title === null) throw new KdpClientError(`The details page of ${titleId} did not load its form.`)
  if (form.id !== titleId) throw new KdpClientError(`The details form names the title ${form.id || '(none)'} instead of ${titleId}.`)
}

/** Print settings and file names of the open legacy content form. */
export const readContentFields = (page: Page): Promise<Record<string, string | null>> => readFields(page, CONTENT)

const orNotChecked = (values: Record<string, unknown>): Shown =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === null || v === undefined ? NOT_CHECKED : v === '' ? '(empty)' : v]))

/** Files KDP shows, with the content hash when this tool uploaded them. */
export async function identifyShownFile(
  titleId: string, format: KdpBookFormat, kind: 'interior' | 'cover', file: string,
): Promise<{ file: string; sha256: string } | null> {
  if (!file) return null
  const sent = await lastUploadedFile(titleId, format, kind)
  return { file, sha256: sent?.file === file ? sent.sha256 : NOT_CHECKED }
}

export type SavedDraft = {
  bookshelfStatus: string
  details: Shown
  keywords: string[] | string
  contributors: string[] | string
  categories: Shown
  release: Shown
  publicDomain: unknown
  content: Shown
}

/**
 * Everything the setup pages show about the saved draft, except pricing. A value
 * the page does not have is "not checked", so that a person sees the gap.
 */
export async function readSavedDraft(page: Page, titleId: string, format: KdpBookFormat): Promise<SavedDraft> {
  return onFreshPage(page, async (fresh) => {
    const shelf = await readFormatStatus(fresh, titleId, format)

    await openSetupPage(fresh, format, titleId, 'details')
    const details = await readFields(fresh, DETAILS)
    if (!details.title) throw new KdpClientError(`The details page of ${titleId} did not load its form.`)
    const keywords = listOf(await readFields(fresh, numbered('[keywords]', 7)))
    const people = await readFields(fresh, numbered('[contributors]', 10, ['[role]', '[first_name]', '[last_name]']))
    const contributors = Array.from({ length: 10 }, (_, i) =>
      ['[role]', '[first_name]', '[last_name]'].map((e) => people[`${i}${e}`]).filter(Boolean).join(' ')).filter(Boolean)
    const categories = {
      nodes: await readCategoryNodes(fresh),
      shown: ((await fresh.evaluate(`(${PARSE_DETAILS_FN})()`)) as { categories: string[] }).categories,
    }
    const release = {
      ...await readFields(fresh, RELEASE),
      event: await fresh.evaluate(() => (document.getElementById('data-release-event-type') as HTMLInputElement | null)?.value ?? null),
    }
    const { publicDomain } = await readFields(fresh, { publicDomain: ['[is_public_domain]-radio', '[is_public_domain]'] })

    const print = await fetchPrintSetupContent(fresh, titleId, format)
    await openSetupPage(fresh, format, titleId, 'content')
    const { interiorFile, coverFile, ...form } = await readContentFields(fresh)
    const interior = print?.interiorFileName || interiorFile
    const cover = print?.coverFileName || coverFile

    return {
      bookshelfStatus: shelf.status || NOT_CHECKED,
      details: orNotChecked(details),
      keywords: keywords ?? NOT_CHECKED,
      contributors: Object.values(people).some((v) => v !== null) ? contributors : NOT_CHECKED,
      categories: orNotChecked({ nodes: categories.nodes, shown: categories.shown.length > 0 ? categories.shown : null }),
      release: orNotChecked(release),
      publicDomain: publicDomain || NOT_CHECKED,
      content: orNotChecked({
        ...form,
        ...(print ? {
          interiorStatus: print.manuscriptStatus, coverStatus: print.coverStatus, isbn: print.isbn, imprint: print.imprint,
          trimSize: print.trimSize, inkAndPaper: print.inkAndPaper, bleed: print.bleed, pages: print.pageCount,
          processingErrors: print.processingErrors.join(', '),
        } : {}),
        interior: interior ? await identifyShownFile(titleId, format, 'interior', interior) : null,
        cover: cover ? await identifyShownFile(titleId, format, 'cover', cover) : null,
      }),
    }
  })
}

export async function openBookshelf(page: Page): Promise<void> {
  await kdpGoto(page, BOOKSHELF_URL, { waitUntil: 'networkidle', timeout: 120_000 })
  if (/\/ap\/|signin/i.test(page.url())) throw new KdpAuthError()
}

const TITLE_ID = /^[A-Z0-9]{10,14}$/

export type Shelf = {
  /** The page with this title is open. */
  found: boolean
  ids: Set<string>
  /** Every page of the list was read. Without this, a missing title proves nothing. */
  complete: boolean
}

/** Walk the Bookshelf page by page, until the title is found or the list ends. */
export async function walkBookshelf(page: Page, titleId: string): Promise<Shelf> {
  if (!TITLE_ID.test(titleId)) throw new KdpClientError(`"${titleId}" is not a KDP title id.`)
  await openBookshelf(page)
  const ids = new Set<string>()
  const scan = async () => {
    const seen = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('tr[id]')].map((tr) => tr.id),
      links: [...document.querySelectorAll('tr a[href]')].map((a) => a.getAttribute('href') ?? ''),
      pages: [...document.querySelectorAll('.a-pagination li')].map((li) => ({
        number: Number((li.textContent ?? '').match(/\d+/)?.[0] ?? 0), selected: li.classList.contains('a-selected'),
      })),
    }))
    return {
      ids: seen.ids,
      linked: seen.links.some((href) => new RegExp(`/${titleId}(?:[/?#]|$)`).test(href)),
      paged: seen.pages.length > 0,
      current: seen.pages.find((p) => p.selected)?.number ?? 0,
      highest: Math.max(0, ...seen.pages.map((p) => p.number)),
    }
  }

  for (let expected = 1; ; expected++) {
    const seen = await scan()
    const before = ids.size
    for (const id of seen.ids) if (TITLE_ID.test(id)) ids.add(id)
    if (seen.linked || seen.ids.includes(titleId)) return { found: true, ids, complete: false }
    // Each page must be the one asked for and bring titles that were not there before.
    if (ids.size === before || (seen.paged && seen.current !== expected)) return { found: false, ids, complete: false }
    if (!seen.paged || seen.current === seen.highest) return { found: false, ids, complete: true }
    const next = page.locator('.a-pagination li a').filter({ hasText: new RegExp(`^\\s*${expected + 1}\\s*$`) }).first()
    await next.click({ timeout: 15_000 })
    await page.waitForFunction((n) =>
      Number((document.querySelector('.a-pagination .a-selected')?.textContent ?? '').match(/\d+/)?.[0]) === n,
    expected + 1, { timeout: 30_000 })
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {})
  }
}

export type FormatStatus = { onShelf: boolean; shown: boolean; others: string[]; status: string; shelf: Shelf }

/** Status of one format on the Bookshelf, e.g. "live". Empty when it cannot be read for certain. */
export async function readFormatStatus(page: Page, titleId: string, format: KdpBookFormat): Promise<FormatStatus> {
  const shelf = await walkBookshelf(page, titleId)
  if (!shelf.found) return { onShelf: false, shown: false, others: [], status: '', shelf }
  const read = (await page.evaluate(`(${READ_STATUS_FN})(${JSON.stringify({ titleId, format })})`)) as Pick<FormatStatus, 'shown' | 'others' | 'status'>
  return { onShelf: true, ...read, shelf }
}

/**
 * Read the Bookshelf again until it shows the expected change. KDP can need a
 * moment; three looks, then the caller has to report an unknown outcome.
 */
export async function waitForFormatStatus(
  page: Page, titleId: string, format: KdpBookFormat, accept: (now: FormatStatus) => boolean, wanted: string,
): Promise<FormatStatus> {
  return onFreshPage(page, async (fresh) => {
    for (let look = 1; ; look++) {
      const now = await readFormatStatus(fresh, titleId, format)
      if (accept(now)) return now
      if (look === 3) {
        throw new Error(`the Bookshelf shows ${now.status ? `"${now.status}"` : now.onShelf ? 'no readable status' : 'no such title'}, expected ${wanted}`)
      }
      await fresh.waitForTimeout(10_000)
    }
  })
}
