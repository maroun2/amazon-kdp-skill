import { uploadFile } from './uploadQuota.js'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import { fetchBookMetadata, setupPageUrl, withKdpPage } from './kdpMetadata.js'
import { kdpGoto } from './kdpHttp.js'
import { kdpThrottle } from './kdpRateLimit.js'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  patchBookInCache,
} from './metadataStore.js'
import { clickKdpActionButton, dismissKdpOverlays } from './kdpUiHelpers.js'
import { ApprovalRequiredError } from './approvals.js'
import { identifyFile, lastUploadedFile } from './uploadLedger.js'
import { isGateError, requireDraftAccess } from './writeGate.js'
import { gatherBlockers, runWithRecovery, type RecoveryAttempt } from './kdpRecovery.js'
import {
  approvePrintProof,
  isSuccess,
  readContentFileStatus,
  saveContentPage,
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
      'input[type="file"][accept*="pdf"]',
    ].join(', ')
  }
  return [
    '#data-print-book-publisher-cover-file-upload-AjaxInput',
    '#data-print-book-publisher-cover-pdf-only-file-upload-AjaxInput',
    '#data-hardcover-book-publisher-cover-file-upload-AjaxInput',
    'input[type="file"][id*="cover"]',
  ].join(', ')
}

async function ensurePremiumColorSelected(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const premium = document.querySelector(
      'input[name="data[print_book][ink_and_paper]"][value="COLOR_COLOR"]',
    )
    if (premium && !premium.checked) {
      premium.checked = true
      premium.dispatchEvent(new Event('change', { bubbles: true }))
      premium.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })()`)
  await page.waitForTimeout(1000)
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

async function uploadInteriorFile(page: Page, filePath: string): Promise<void> {
  await revealContentUpload(page, 'interior')
  const input = page.locator('#data-print-book-publisher-interior-file-upload-AjaxInput')
  await uploadFile(input, filePath, 'interior')
  await waitForUploadSuccess(page, path.basename(filePath))
  await waitForContentFileStatus(page, 'manuscript', { timeoutMs: 300_000 }).catch(() => {})
}

async function uploadCoverFile(page: Page, filePath: string): Promise<void> {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await selectPdfCoverUploadOption(page)
  for (let i = 0; i < 3; i++) {
    await dismissKdpOverlays(page)
    await page.waitForTimeout(500)
  }

  const coverInput = page.locator('#data-print-book-publisher-cover-file-upload-AjaxInput')
  await coverInput.waitFor({ state: 'attached', timeout: 30_000 })
  await uploadFile(coverInput, filePath, 'cover')

  await waitForCoverUploadSuccessElement(page).catch(async () => {
    await waitForUploadSuccess(page, path.basename(filePath))
    await waitForContentFileStatus(page, 'cover', { timeoutMs: 600_000 })
  })
}

/**
 * Skip an upload only when KDP holds this very file. A finished upload with the
 * same name may be an older version of the book.
 */
async function needsUpload(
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
  return onPage !== wanted.file || sent?.sha256 !== wanted.sha256
}

type ContentFileStatus = Awaited<ReturnType<typeof readContentFileStatus>>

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

export async function assignFreeKdpIsbn(page: Page): Promise<string | null> {
  await dismissKdpOverlays(page)

  const existing = await page.evaluate(
    () => (document.getElementById('print-isbn-free-isbn') as HTMLInputElement | null)?.value || null,
  )
  if (existing) return existing

  try {
    await clickKdpActionButton(page, {
      buttonIds: ['free-print-isbn-btn-announce'],
      labels: ['Get a free KDP ISBN'],
    })
  } catch {
    await page.evaluate(`(() => {
      const btn = document.getElementById('free-print-isbn-btn-announce')
      if (btn) btn.click()
      const freeRadio = document.getElementById('print-isbn')
      if (freeRadio) {
        freeRadio.checked = true
        freeRadio.dispatchEvent(new Event('change', { bubbles: true }))
      }
    })()`)
  }
  await page.waitForTimeout(1500)
  await dismissKdpOverlays(page)

  try {
    await clickKdpActionButton(page, {
      buttonIds: ['print-isbn-confirm-button-announce', 'free-isbn-confirm-button-announce'],
      labels: ['Assign ISBN'],
    })
  } catch {
    await page.evaluate(`(() => {
      const btn =
        document.getElementById('print-isbn-confirm-button-announce') ||
        document.getElementById('free-isbn-confirm-button-announce')
      if (btn) btn.click()
    })()`)
  }
  await page.waitForTimeout(3000)

  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(2000)
    const isbn = await page.evaluate(
      () => (document.getElementById('print-isbn-free-isbn') as HTMLInputElement | null)?.value || null,
    )
    if (isbn) return isbn
  }
  return null
}

async function waitForUploadSuccess(page: Page, fileName: string): Promise<void> {
  const base = fileName.replace(/\.[^.]+$/, '')
  await page
    .waitForFunction(
      (wanted) => {
        const text = document.body.innerText || ''
        return (
          new RegExp(`${wanted}.*uploaded successfully`, 'i').test(text) ||
          /uploaded successfully/i.test(text)
        )
      },
      base,
      { timeout: 600_000 },
    )
    .catch(() => {})
  await page.waitForTimeout(3000)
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
  interiorUploaded: boolean
  coverUploaded: boolean
  isbn: string | null
  proof: ProofState
  errors: string[]
  recoveryLog?: RecoveryAttempt[]
}

/** Intermediate save: the final one reports failure, a gate refusal always does. */
async function saveIfPossible(page: Page): Promise<void> {
  await saveContentPage(page).catch((e) => { if (isGateError(e)) throw e })
}

async function completePrintContentOnce(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  spec: CompletePrintContentSpec,
): Promise<Omit<CompletePrintContentResult, 'recoveryLog'>> {
  const errors: string[] = []

  if (format !== 'paperback') {
    throw new KdpClientError('completePrintContentOnPage supports paperback only.')
  }

  await openContentPage(page, format, titleId)

  let status = await readContentFileStatus(page)
  if (/error|fail/i.test(status.manuscriptStatus) || /error|fail/i.test(status.coverStatus)) {
    await clearFailedContentUploads(page)
    status = await readContentFileStatus(page)
  }

  const settings = { assignFreeIsbn: true, ...spec.printSettings }
  await fillPrintContentOnPage(page, settings)
  await ensurePremiumColorSelected(page)
  await page.waitForTimeout(2000)
  await saveIfPossible(page)

  status = await readContentFileStatus(page)
  const interiorName = spec.interiorPath
    ? path.basename(spec.interiorPath).replace(/\.[^.]+$/, '')
    : ''
  const coverName = spec.coverPath ? path.basename(spec.coverPath).replace(/\.[^.]+$/, '') : ''

  // Draft-level: an own ISBN can replace a free one until the book is published.
  const isbn = settings.assignFreeIsbn ? await assignFreeKdpIsbn(page) : null
  if (settings.assignFreeIsbn && !isbn) errors.push('Could not assign free KDP ISBN.')
  else if (isbn) await saveIfPossible(page)

  status = await readContentFileStatus(page)

  for (const file of [spec.coverPath, spec.interiorPath]) {
    if (file && !fs.existsSync(file)) throw new KdpClientError(`File not found: ${file}`)
  }

  if (spec.coverPath && await needsUpload(titleId, format, status, 'cover', spec.coverPath)) {
    try {
      await uploadCoverFile(page, spec.coverPath)
      status = await readContentFileStatus(page)
      await saveIfPossible(page)
    } catch (e) {
      if (isGateError(e)) throw e
      errors.push(e instanceof Error ? e.message : 'Cover upload failed.')
    }
  }

  if (spec.interiorPath && await needsUpload(titleId, format, status, 'interior', spec.interiorPath)) {
    try {
      await uploadInteriorFile(page, spec.interiorPath)
      status = await readContentFileStatus(page)
      await saveIfPossible(page)
    } catch (e) {
      if (isGateError(e)) throw e
      errors.push(e instanceof Error ? e.message : 'Interior upload failed.')
    }
  }

  await saveContentPage(page)

  // The draft is complete without this. Pricing stays locked until it is done.
  let proof: ProofState = { state: 'not-ready' }
  await openContentPage(page, format, titleId)
  status = await readContentFileStatus(page)
  if (isSuccess(status.manuscriptStatus) && isSuccess(status.coverStatus)) {
    try {
      await approvePrintProof(page)
      proof = { state: 'approved' }
      await openContentPage(page, format, titleId)
    } catch (e) {
      if (!(e instanceof ApprovalRequiredError)) throw e
      proof = { state: 'approval-required', code: e.approvalCode, detail: e.message }
    }
  }

  const parsePage = await page.context().newPage()
  let refreshed: KdpBookMetadata | null = null
  try {
    refreshed = await fetchBookMetadata(page, parsePage, { titleId, format })
  } finally {
    await parsePage.close().catch(() => {})
  }
  if (refreshed) await patchBookInCache(refreshed)

  status = await readContentFileStatus(page)

  const coverOk = isSuccess(status.coverStatus) || refreshed?.coverStatus === 'SUCCESS'
  const interiorOk =
    isSuccess(status.manuscriptStatus) || refreshed?.manuscriptStatus === 'SUCCESS'

  return {
    interiorUploaded: Boolean(
      !spec.interiorPath ||
        interiorOk ||
        (interiorName && refreshed?.interiorFileName.includes(interiorName)),
    ),
    coverUploaded: Boolean(!spec.coverPath || coverOk),
    isbn: refreshed?.isbn || isbn,
    proof,
    errors,
  }
}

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
    page,
    { step: 'content' },
    () => completePrintContentOnce(page, titleId, format, spec),
    {
      maxAttempts: 5,
      verify: async (r) => {
        const coverOk = !spec.coverPath || r.coverUploaded
        const interiorOk = !spec.interiorPath || r.interiorUploaded
        return coverOk && interiorOk
      },
      collectErrors: async (p, err) => {
        const extra = err instanceof Error ? [err.message] : err ? [String(err)] : []
        return gatherBlockers(p, extra)
      },
    },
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

  if (options.printSettings && Object.keys(options.printSettings).length > 0) {
    await fillPrintContentOnPage(page, options.printSettings)
    await page.waitForTimeout(2000)
  }

  if (!dryRun) {
    await revealContentUpload(page, fileType)
  }

  const selector = contentInputSelector(fileType)
  const input = page.locator(selector).first()
  const attached = await input.count().then((n) => n > 0).catch(() => false)

  if (!attached) {
    throw new KdpClientError(`Could not find ${fileType} file input on content page.`)
  }

  if (dryRun) {
    return {
      titleId,
      format,
      fileType,
      dryRun: true,
      uploaded: false,
      errors: [],
      book: null,
    }
  }

  await uploadFile(input, filePath, fileType)
  await page.waitForTimeout(3000)

  await page
    .waitForFunction(
      `() => {
        const text = document.body.innerText || ''
        return /success|uploaded|processing|completed/i.test(text)
      }`,
      { timeout: 300_000 },
    )
    .catch(() => {})

  await saveContentPage(page)

  const parsePage = await page.context().newPage()
  let refreshed: KdpBookMetadata | null = null
  try {
    refreshed = await fetchBookMetadata(page, parsePage, { titleId, format })
  } finally {
    await parsePage.close().catch(() => {})
  }

  if (refreshed) await patchBookInCache(refreshed)

  const fileName = path.basename(filePath)
  const uploaded =
    refreshed &&
    (fileType === 'interior'
      ? refreshed.interiorFileName.includes(fileName.replace(/\.[^.]+$/, ''))
      : refreshed.coverFileName.includes(fileName.replace(/\.[^.]+$/, '')))

  return {
    titleId,
    format,
    fileType,
    dryRun: false,
    uploaded: Boolean(uploaded),
    errors: uploaded ? [] : ['Upload could not be verified from refreshed metadata.'],
    book: refreshed,
  }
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
): Promise<{ results: KdpContentUploadResult[]; succeeded: number; failed: number }> {
  const results: KdpContentUploadResult[] = []
  for (let i = 0; i < uploads.length; i++) {
    if (i > 0) await kdpThrottle()
    try {
      results.push(
        await uploadBookContent(
          uploads[i].titleId,
          uploads[i].format,
          uploads[i].fileType,
          uploads[i].filePath,
          options,
        ),
      )
    } catch (e) {
      results.push({
        titleId: uploads[i].titleId,
        format: uploads[i].format,
        fileType: uploads[i].fileType,
        dryRun: options.dryRun ?? true,
        uploaded: false,
        errors: [e instanceof Error ? e.message : 'Upload failed.'],
        book: null,
      })
    }
  }
  return {
    results,
    succeeded: results.filter((r) => r.uploaded || (r.dryRun && r.errors.length === 0)).length,
    failed: results.filter((r) => !r.uploaded && !r.dryRun).length,
  }
}
