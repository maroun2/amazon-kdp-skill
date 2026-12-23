import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import { fetchBookMetadata, setupPageUrl, withKdpPage } from './kdpMetadata.js'
import { kdpGoto } from './kdpHttp.js'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  patchBookInCache,
} from './metadataStore.js'
import { dismissKdpOverlays, saveDraft } from './kdpUiHelpers.js'
import { type ApprovalIntent, ApprovalRequiredError, peekApproval } from './approvals.js'
import { runBatch } from './batch.js'
import { onFreshPage, openSetupPage, readContentFields } from './bookState.js'
import { identifyFile, lastUploadedFile } from './uploadLedger.js'
import { uploadFile } from './uploadQuota.js'
import { confirmIrreversible, expectSame, pressIrreversible, proveOutcome, requireDraftAccess } from './writeGate.js'
import { runWithRecovery, type RecoveryAttempt } from './kdpRecovery.js'
import {
  approvePrintProof,
  type ContentFileStatus,
  filesNotFromThisRun,
  isFailed,
  isPricingOpen,
  isSuccess,
  readContentFileStatus,
  readProofIntent,
  readSavedContentStatus,
  selectPdfCoverUploadOption,
  waitForContentFileStatus,
  waitForCoverUploadSuccessElement,
} from './kdpContentWait.js'

const FILL_CONTENT_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../browser/fillBookContent.js'),
  'utf8',
)

export type KdpPrintContentSettings = {
  trimWidthIn?: number
  trimHeightIn?: number
  inkAndPaper?: string
  interiorHasBleed?: boolean
  coverFinish?: string
  hasPublisherBarcode?: boolean
  aiTextAmount?: string
  aiTextTool?: string
  aiImagesAmount?: string
  aiImagesTool?: string
  aiTranslationsAmount?: string
  containsAiContent?: boolean
  /** Default false. KDP does not take an ISBN back, so this needs its own approval. */
  assignFreeIsbn?: boolean
}

export type KdpContentUploadOptions = {
  /** Default true: nothing is uploaded unless the caller passes false. */
  dryRun?: boolean
  printSettings?: KdpPrintContentSettings
}

export type KdpContentUploadResult = {
  titleId: string
  format: KdpBookFormat
  fileType: 'interior' | 'cover'
  dryRun: boolean
  uploaded: boolean
  errors: string[]
  book: KdpBookMetadata | null
}

export async function openContentPage(page: Page, format: KdpBookFormat, titleId: string): Promise<void> {
  const url = setupPageUrl(format, titleId, 'content')
  const response = await kdpGoto(page, url, { waitUntil: 'networkidle', timeout: 120_000 })
  if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
  if (!response?.ok()) {
    throw new KdpClientError(`Could not open content page for ${titleId} (${format}).`)
  }
}

function contentInputSelector(fileType: 'interior' | 'cover'): string {
  if (fileType === 'interior') {
    return [
      '#data-print-book-publisher-interior-file-upload-AjaxInput',
      '#data-hardcover-book-publisher-interior-file-upload-AjaxInput',
      'input[type="file"][id*="interior"]',
    ].join(', ')
  }
  return [
    '#data-print-book-publisher-cover-file-upload-AjaxInput',
    '#data-print-book-publisher-cover-pdf-only-file-upload-AjaxInput',
    '#data-hardcover-book-publisher-cover-file-upload-AjaxInput',
    'input[type="file"][id*="cover"]',
  ].join(', ')
}

const INK_VALUES: Record<string, string[]> = {
  premium_color: ['COLOR_COLOR'], standard_color: ['COLOR_WHITE'], black_and_white: ['BW_WHITE', 'BW_CREAM'],
}

/** Differences between wanted print settings and the stored ones. What the page does not show counts as different. */
export async function printSettingMismatches(page: Page, settings: KdpPrintContentSettings): Promise<string[]> {
  const shown = await readContentFields(page)
  const problems: string[] = []
  const compare = (name: string, wanted: unknown, field: string, accepted: string[]): void => {
    const actual = shown[field]
    if (wanted !== undefined && !accepted.includes(actual ?? '')) problems.push(`${name}: wanted ${String(wanted)}, page shows ${actual || 'nothing'}`)
  }
  const flag = (value?: boolean): string[] => [String(value)]
  // KDP stores the trim size in hundredths of an inch.
  const inches = (value?: number): string[] => [String(Math.round(Number(value) * 100)), String(value)]
  compare('trimWidthIn', settings.trimWidthIn, 'trimWidth', inches(settings.trimWidthIn))
  compare('trimHeightIn', settings.trimHeightIn, 'trimHeight', inches(settings.trimHeightIn))
  compare('inkAndPaper', settings.inkAndPaper, 'inkAndPaper', [settings.inkAndPaper ?? '', ...(INK_VALUES[settings.inkAndPaper ?? ''] ?? [])])
  compare('interiorHasBleed', settings.interiorHasBleed, 'bleed', flag(settings.interiorHasBleed))
  compare('coverFinish', settings.coverFinish, 'coverFinish', [settings.coverFinish ?? ''])
  compare('hasPublisherBarcode', settings.hasPublisherBarcode, 'publisherBarcode', flag(settings.hasPublisherBarcode))
  compare('containsAiContent', settings.containsAiContent, 'aiContent', [settings.containsAiContent ? 'YES' : 'NO'])
  compare('aiTextAmount', settings.aiTextAmount, 'aiText', [settings.aiTextAmount ?? ''])
  compare('aiTextTool', settings.aiTextTool, 'aiTextTool', [settings.aiTextTool ?? ''])
  compare('aiImagesAmount', settings.aiImagesAmount, 'aiImages', [settings.aiImagesAmount ?? ''])
  compare('aiImagesTool', settings.aiImagesTool, 'aiImagesTool', [settings.aiImagesTool ?? ''])
  compare('aiTranslationsAmount', settings.aiTranslationsAmount, 'aiTranslations', [settings.aiTranslationsAmount ?? ''])
  return problems
}

async function clearFailedContentUploads(page: Page): Promise<void> {
  await dismissKdpOverlays(page)
  await page.evaluate(`(() => {
    for (const el of document.querySelectorAll('a, button, span.a-button-text')) {
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim()
      if (/^(Remove file|Remove|Delete file|Delete)$/i.test(text)) {
        el.click()
      }
    }
  })()`)
  await page.waitForTimeout(2500)
}

/** Send one file and wait until KDP names exactly this one. Not proven means unknown, never "try again". */
async function sendFile(page: Page, titleId: string, format: KdpBookFormat, kind: 'interior' | 'cover', filePath: string): Promise<string> {
  await revealContentUpload(page, kind)
  if (kind === 'cover') await selectPdfCoverUploadOption(page)
  await dismissKdpOverlays(page)
  const input = page.locator(contentInputSelector(kind)).first()
  await input.waitFor({ state: 'attached', timeout: 30_000 })
  const before = await readSavedContentStatus(page, titleId, format)
  const shownNow = kind === 'interior' ? before.interiorFileName : before.coverFileName
  const { file } = await uploadFile(input, filePath, kind, titleId, format, shownNow)
  await proveOutcome(`Upload of ${file} to ${titleId}`, async () => {
    await page.waitForFunction(
      ({ field, name }) => [...document.querySelectorAll<HTMLInputElement>(`input[name$="[${field}][source_file_name]"]`)].some((el) => el.value.trim() === name) ||
        document.body.innerText.includes(name),
      { field: `publisher_${kind}`, name: file },
      { timeout: 600_000 },
    ).catch(() => { throw new Error('KDP did not show the file within 10 minutes') })
    // Processing may go on after the save, so a slow status is not a failure here.
    await waitForContentFileStatus(page, kind === 'interior' ? 'manuscript' : 'cover', { timeoutMs: 300_000 }).catch(() => {})
  })
  return file
}

/**
 * Skip an upload only when KDP holds this very file. A finished upload with the
 * same name may be an older version of the book.
 */
export async function needsUpload(
  titleId: string,
  format: KdpBookFormat,
  status: ContentFileStatus,
  kind: 'interior' | 'cover',
  filePath: string,
): Promise<boolean> {
  if (!isSuccess(kind === 'interior' ? status.manuscriptStatus : status.coverStatus)) return true
  const wanted = await identifyFile(filePath)
  const onPage = kind === 'interior' ? status.interiorFileName : status.coverFileName
  const sent = await lastUploadedFile(titleId, format, kind)
  return onPage !== sent?.file || sent.sha256 !== wanted.sha256
}

async function revealContentUpload(page: Page, fileType: 'interior' | 'cover'): Promise<void> {
  if (fileType === 'interior') {
    const btn = page.getByRole('button', { name: /^Upload manuscript$/i }).first()
    if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await btn.click({ timeout: 10_000 })
      await page.waitForTimeout(1500)
    }
  } else {
    const pdfBtn = page.locator('#data-print-book-publisher-cover-pdf-only-file-upload-browse-button-announce')
    if (await pdfBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await pdfBtn.click({ timeout: 10_000 })
      await page.waitForTimeout(1500)
      return
    }
    const btn = page.getByRole('button', { name: /^Upload your cover file$/i }).first()
    if (await btn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await btn.click({ timeout: 10_000 })
      await page.waitForTimeout(1500)
    }
  }
}

const FREE_ISBN_LABEL = /^get (?:a )?free kdp isbn$/i
const ASSIGN_ISBN_LABEL = /^assign (?:me a (?:free )?(?:kdp )?)?isbn$/i

const isbnIntent = (titleId: string, format: KdpBookFormat): ApprovalIntent =>
  ({ action: 'assign-isbn', titleId, format, values: { isbn: 'a free KDP ISBN; it cannot be given back' } })

/**
 * Give the book on the open content page a free KDP ISBN. KDP does not take it
 * back, so this needs an approval of its own. Returns the ISBN a fresh page shows.
 */
export async function assignFreeKdpIsbn(page: Page, titleId: string, format: KdpBookFormat): Promise<string> {
  const existing = (await readSavedContentStatus(page, titleId, format)).isbn
  if (existing) return existing
  const intent = isbnIntent(titleId, format)
  await peekApproval(intent)
  await dismissKdpOverlays(page)

  const grant = await pressIrreversible(page, intent, {
    control: page.locator('#free-print-isbn-btn-announce').or(page.getByRole('button', { name: FREE_ISBN_LABEL })),
    label: FREE_ISBN_LABEL,
    confirm: {
      control: page.locator('#print-isbn-confirm-button-announce, #free-isbn-confirm-button-announce')
        .or(page.getByRole('button', { name: ASSIGN_ISBN_LABEL })),
      label: ASSIGN_ISBN_LABEL,
    },
  })
  return proveOutcome(`Assigning an ISBN to ${titleId} (${format})`, async () => {
    await confirmIrreversible(page, grant)
    for (let look = 1; ; look++) {
      await page.waitForTimeout(5000)
      const { isbn } = await readSavedContentStatus(page, titleId, format)
      if (isbn) return isbn
      if (look === 3) throw new Error('the content page shows no ISBN')
    }
  }, page)
}

export type CompletePrintContentSpec = {
  interiorPath: string
  coverPath: string
  printSettings?: KdpPrintContentSettings
}

/** Approving the print proof is a separate decision and needs its own approval. */
export type ProofState =
  | { state: 'approved' | 'not-ready' }
  | { state: 'approval-required'; code: string; detail: string }

export type CompletePrintContentResult = {
  /** False when KDP already had exactly these files and settings. */
  changed: boolean
  isbn: string | null
  proof: ProofState
  recoveryLog?: RecoveryAttempt[]
}

async function completePrintContentOnce(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  spec: CompletePrintContentSpec,
): Promise<Omit<CompletePrintContentResult, 'recoveryLog'>> {
  const files = ([['cover', spec.coverPath], ['interior', spec.interiorPath]] as const).filter(([, file]) => file)
  for (const [, file] of files) if (!fs.existsSync(file)) throw new KdpClientError(`File not found: ${file}`)

  await openContentPage(page, format, titleId)
  // Asked for first: a refusal must not leave a half-changed draft behind.
  if (spec.printSettings?.assignFreeIsbn) {
    await assignFreeKdpIsbn(page, titleId, format)
    await openContentPage(page, format, titleId)
  }

  let status = await readContentFileStatus(page)
  if (/error|fail/i.test(status.manuscriptStatus) || /error|fail/i.test(status.coverStatus)) {
    await clearFailedContentUploads(page)
    status = await readContentFileStatus(page)
  }

  const settings = spec.printSettings ?? {}
  const pendingSettings = await printSettingMismatches(page, settings)
  const pendingFiles = []
  for (const [kind, file] of files) if (await needsUpload(titleId, format, status, kind, file)) pendingFiles.push([kind, file] as const)
  const changed = pendingSettings.length > 0 || pendingFiles.length > 0

  if (changed) {
    const { skipped } = await fillPrintContentOnPage(page, settings)
    if (skipped.length > 0) throw new KdpClientError(`The content page has no field for: ${skipped.join(', ')}. Nothing was saved.`)
    await page.waitForTimeout(2000)
    const sent: Array<['interior' | 'cover', string]> = []
    for (const [kind, file] of pendingFiles) sent.push([kind, await sendFile(page, titleId, format, kind, file)])
    const what = `Saving the content of ${titleId} (${format})`
    // With a file already sent, a missing save button does not mean that nothing changed.
    await (sent.length > 0 ? proveOutcome(what, () => saveDraft(page, titleId, format)) : saveDraft(page, titleId, format))
    await proveOutcome(what, async () => {
      status = await readSavedContentStatus(page, titleId, format)
      const differences = sent.filter(([kind, name]) => name !== (kind === 'interior' ? status.interiorFileName : status.coverFileName))
        .map(([kind, name]) => `${kind}: sent ${name}, KDP shows ${(kind === 'interior' ? status.interiorFileName : status.coverFileName) || 'nothing'}`)
      if (pendingSettings.length > 0) {
        differences.push(...await onFreshPage(page, async (fresh) => {
          await openSetupPage(fresh, format, titleId, 'content')
          return printSettingMismatches(fresh, settings)
        }))
      }
      expectSame(differences)
    })
  }

  // The draft is complete without this. Pricing stays locked until it is done.
  let proof: ProofState = { state: 'not-ready' }
  await openContentPage(page, format, titleId)
  status = await readSavedContentStatus(page, titleId, format)
  if (isSuccess(status.manuscriptStatus) && isSuccess(status.coverStatus)) {
    try {
      // Open pricing means KDP already has an approved proof, unless files are new.
      if (pendingFiles.length > 0 || !(await isPricingOpen(page, titleId, format))) {
        await approveProofOfFiles(page, titleId, format, spec)
      }
      proof = { state: 'approved' }
    } catch (e) {
      if (!(e instanceof ApprovalRequiredError)) throw e
      proof = { state: 'approval-required', code: e.approvalCode, detail: e.message }
    }
  }
  return { changed, isbn: status.isbn || null, proof }
}

/**
 * Approve the print proof of these two files. KDP shows their names but nothing about
 * their content, so those that this run has not uploaded are uploaded again first.
 * Without an approval it throws ApprovalRequiredError before anything is sent.
 */
export async function approveProofOfFiles(page: Page, titleId: string, format: KdpBookFormat, paths: { interiorPath: string; coverPath: string }): Promise<void> {
  requireDraftAccess(page, 'approve the print proof')
  const intent = await readProofIntent(page, titleId, format)
  await peekApproval(intent)
  const files = (await filesNotFromThisRun(page, titleId, format)).map((kind) => [kind, kind === 'cover' ? paths.coverPath : paths.interiorPath] as const)
  for (const [kind, file] of files) {
    if (!file) throw new KdpClientError(`Print proof not approved: the ${kind} has to be uploaded again first, and no file was given for it.`)
    if ((await identifyFile(file)).sha256 !== (intent.values[kind] as { sha256: string }).sha256) {
      throw new KdpClientError(`Print proof not approved: ${file} is not the approved ${kind}.`)
    }
  }
  for (const [kind, file] of files) await uploadBookContentOnPage(page, titleId, format, kind, file, { dryRun: false })
  // This run has to see it through: the next one would have to upload the files again.
  for (let look = 0; files.length > 0; look++) {
    const status = await readSavedContentStatus(page, titleId, format)
    const states = [status.manuscriptStatus, status.coverStatus]
    if (states.every(isSuccess)) break
    if (states.some(isFailed) || look === 60) throw new KdpClientError(`Print proof not approved: KDP has not processed the files (interior ${states[0] || 'unknown'}, cover ${states[1] || 'unknown'}).`)
    await page.waitForTimeout(15_000)
  }
  await openContentPage(page, format, titleId)
  await approvePrintProof(page)
}

/** Save files and print settings, and say what is still missing. Throws unless a fresh page shows them. */
export async function completePrintContentOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  spec: CompletePrintContentSpec,
): Promise<CompletePrintContentResult> {
  requireDraftAccess(page, 'upload print content')
  if (format !== 'paperback') {
    throw new KdpClientError('completePrintContentOnPage supports paperback only.')
  }
  const { result, recoveryLog } = await runWithRecovery(
    page, { step: 'content' }, () => completePrintContentOnce(page, titleId, format, spec), { maxAttempts: 5 },
  )
  return { ...result, recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined }
}

export async function fillPrintContentOnPage(
  page: Page,
  settings: KdpPrintContentSettings,
): Promise<{ filled: string[]; skipped: string[] }> {
  return page.evaluate(
    `(${FILL_CONTENT_FN})(${JSON.stringify(settings)})`,
  ) as Promise<{ filled: string[]; skipped: string[] }>
}

export async function uploadBookContentOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  fileType: 'interior' | 'cover',
  filePath: string,
  options: KdpContentUploadOptions & { skipOpen?: boolean } = {},
): Promise<KdpContentUploadResult> {
  const dryRun = options.dryRun ?? true
  if (!dryRun) requireDraftAccess(page, `upload the ${fileType}`)

  if (!dryRun && !fs.existsSync(filePath)) {
    throw new KdpClientError(`File not found: ${filePath}`)
  }

  if (!options.skipOpen) {
    await openContentPage(page, format, titleId)
  }

  if (options.printSettings?.assignFreeIsbn) {
    throw new KdpClientError('assignFreeIsbn is only possible through the publish wizard (publish:book).')
  }
  if (options.printSettings && Object.keys(options.printSettings).length > 0) {
    const { skipped } = await fillPrintContentOnPage(page, options.printSettings)
    if (skipped.length > 0) throw new KdpClientError(`The content page has no field for: ${skipped.join(', ')}. Nothing was saved.`)
    await page.waitForTimeout(2000)
  }

  const result = { titleId, format, fileType }
  if (dryRun) {
    if (await page.locator(contentInputSelector(fileType)).count() === 0) {
      throw new KdpClientError(`Could not find ${fileType} file input on content page.`)
    }
    return { ...result, dryRun: true, uploaded: false, errors: [], book: null }
  }

  const file = await sendFile(page, titleId, format, fileType, filePath)
  await proveOutcome(`Saving ${file} for ${titleId} (${format})`, async () => {
    await saveDraft(page, titleId, format)
    const saved = await readSavedContentStatus(page, titleId, format)
    const shown = fileType === 'interior' ? saved.interiorFileName : saved.coverFileName
    expectSame(shown === file ? [] : [`KDP shows ${shown || 'no file'}`])
    if (options.printSettings) {
      const { printSettings } = options
      expectSame(await onFreshPage(page, async (fresh) => {
        await openSetupPage(fresh, format, titleId, 'content')
        return printSettingMismatches(fresh, printSettings)
      }))
    }
  })
  const book = await onFreshPage(page, (parse) => fetchBookMetadata(page, parse, { titleId, format })).catch(() => null)
  if (book) await patchBookInCache(book)
  return { ...result, dryRun: false, uploaded: true, errors: [], book }
}

export async function uploadBookContent(
  titleId: string,
  format: KdpBookFormat,
  fileType: 'interior' | 'cover',
  filePath: string,
  options: KdpContentUploadOptions = {},
): Promise<KdpContentUploadResult> {
  return withKdpPage(
    async (page) => uploadBookContentOnPage(page, titleId, format, fileType, filePath, options),
    { headless: false, access: (options.dryRun ?? true) ? 'read' : 'draft' },
  )
}

export async function uploadBookContentBatch(
  uploads: Array<{
    titleId: string
    format: KdpBookFormat
    fileType: 'interior' | 'cover'
    filePath: string
  }>,
  options: KdpContentUploadOptions = {},
): Promise<{ results: KdpContentUploadResult[]; succeeded: number; failed: number; code?: string }> {
  const dryRun = options.dryRun ?? true
  const { results, code } = await runBatch(uploads,
    (u) => uploadBookContent(u.titleId, u.format, u.fileType, u.filePath, options),
    (u, error): KdpContentUploadResult =>
      ({ titleId: u.titleId, format: u.format, fileType: u.fileType, dryRun, uploaded: false, errors: [error], book: null }))
  const good = results.filter((r) => r.errors.length === 0 && (r.uploaded || r.dryRun)).length
  return { results, succeeded: good, failed: results.length - good, code }
}
