import type { Page } from 'playwright'
import type { KdpBookFormat } from './metadataStore.js'
import { KdpClientError } from './kdpClient.js'
import type { ApprovalIntent } from './approvals.js'
import { canonicalJson, peekApproval } from './approvals.js'
import { identifyShownFile, NOT_CHECKED, onFreshPage, openSetupPage } from './bookState.js'
import { fetchPrintSetupContent } from './kdpPrintContent.js'
import { isPricingPageReady } from './kdpPricingUpdate.js'
import { clickKdpActionButton, dismissKdpOverlays } from './kdpUiHelpers.js'
import { setupTargetFromUrl } from './kdpWizard.js'
import { type FileIdentity, plainFileName, uploadOfRun } from './uploadLedger.js'
import { pressIrreversible, proveOutcome, requireDraftAccess } from './writeGate.js'

export type ContentFileStatus = {
  manuscriptStatus: string
  coverStatus: string
  interiorFileName: string
  coverFileName: string
  isbn: string
}

const READ_CONTENT_STATUS_FN = `(() => {
  const read = (names) => {
    for (const name of names) {
      const el = document.querySelector('input[name="' + name + '"]')
      if (el && el.value && el.value.trim()) return el.value.trim()
    }
    return ''
  }
  const isbnEl = document.getElementById('print-isbn-free-isbn')
  return {
    manuscriptStatus: read(['data[print_book][publisher_interior][status]']),
    coverStatus: read(['data[print_book][publisher_cover][status]']),
    interiorFileName: read(['data[print_book][publisher_interior][source_file_name]']),
    coverFileName: read(['data[print_book][publisher_cover][source_file_name]']),
    isbn: (isbnEl && isbnEl.value ? isbnEl.value.trim() : '') || read(['data[view][free_isbn]']),
  }
})()`

export async function readContentFileStatus(page: Page): Promise<ContentFileStatus> {
  return page.evaluate(READ_CONTENT_STATUS_FN) as Promise<ContentFileStatus>
}

/** The same from a freshly loaded content page, with KDP's own print data where it exists. */
export async function readSavedContentStatus(page: Page, titleId: string, format: KdpBookFormat): Promise<ContentFileStatus> {
  return onFreshPage(page, async (fresh) => {
    await openSetupPage(fresh, format, titleId, 'content')
    const form = await readContentFileStatus(fresh)
    const print = await fetchPrintSetupContent(fresh, titleId, format)
    if (!print) return form
    return {
      manuscriptStatus: print.manuscriptStatus, coverStatus: print.coverStatus,
      interiorFileName: print.interiorFileName, coverFileName: print.coverFileName, isbn: print.isbn,
    }
  })
}

export function isSuccess(status: string): boolean {
  return /^success$/i.test(status.trim())
}

export function isFailed(status: string): boolean {
  return /fail|error|reject/i.test(status.trim())
}

/** auto-kdp: expand "Upload a cover you already have (print-ready PDF)" before browse/upload. */
export async function selectPdfCoverUploadOption(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await dismissKdpOverlays(page)
  await page.evaluate(`(() => {
    const sel =
      '#data-print-book-publisher-cover-choice-accordion [data-a-accordion-row-name="UPLOAD"] a[data-action="a-accordion"]'
    const el = document.querySelector(sel)
    if (el) {
      el.scrollIntoView({ block: 'center' })
      el.click()
    }
  })()`)
  await page.waitForTimeout(1500)
}

export async function waitForCoverUploadSuccessElement(
  page: Page,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 600_000
  await page.waitForSelector('#data-print-book-publisher-cover-file-upload-success', {
    timeout: timeoutMs,
  })
}

export async function waitForContentFileStatus(
  page: Page,
  kind: 'manuscript' | 'cover',
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<ContentFileStatus> {
  const timeoutMs = options.timeoutMs ?? 600_000
  const pollMs = options.pollMs ?? 5000
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const status = await readContentFileStatus(page)
    const value = kind === 'manuscript' ? status.manuscriptStatus : status.coverStatus
    if (isSuccess(value)) return status
    if (isFailed(value)) {
      throw new Error(`KDP ${kind} processing failed with status: ${value || 'unknown'}`)
    }
    await page.waitForTimeout(pollMs)
  }

  const finalStatus = await readContentFileStatus(page)
  const value = kind === 'manuscript' ? finalStatus.manuscriptStatus : finalStatus.coverStatus
  if (!isSuccess(value)) {
    throw new Error(
      `Timed out waiting for ${kind} status SUCCESS (last: ${value || 'empty'}).`,
    )
  }
  return finalStatus
}

const APPROVE_LABEL = /^approve\b/i

/**
 * What a print-proof approval covers: the two files the proof was made from. KDP shows
 * their names but no hash or revision, so the approval says that their content on KDP is
 * not verified. approvePrintProof() therefore wants both sent in the same run.
 */
export function proofIntent(
  titleId: string,
  format: KdpBookFormat,
  files: { interior: FileIdentity | null; cover: FileIdentity | null },
): ApprovalIntent {
  const shown = (file: FileIdentity | null) => file && { file: plainFileName(file.file), sha256: file.sha256, contentOnKdp: 'not verified' }
  return { action: 'approve-proof', titleId, format, values: { interior: shown(files.interior), cover: shown(files.cover) } }
}

export async function readProofIntent(page: Page, titleId: string, format: KdpBookFormat): Promise<ApprovalIntent> {
  const saved = await readSavedContentStatus(page, titleId, format)
  const files = {
    interior: await identifyShownFile(titleId, format, 'interior', saved.interiorFileName),
    cover: await identifyShownFile(titleId, format, 'cover', saved.coverFileName),
  }
  for (const [kind, file] of Object.entries(files)) {
    if (!file || file.sha256 === NOT_CHECKED) {
      throw new KdpClientError(
        `Print proof not approved: ${file ? `it is not known what is in ${kind} "${file.file}"` : `the page shows no ${kind} file`}. ` +
          'Only files uploaded by this tool can be checked. Upload it with this tool, or approve the proof by hand.',
      )
    }
  }
  return proofIntent(titleId, format, files)
}

/** Kinds of file for which KDP does not show the name of an upload of this run. */
export async function filesNotFromThisRun(page: Page, titleId: string, format: KdpBookFormat): Promise<Array<'interior' | 'cover'>> {
  const saved = await readSavedContentStatus(page, titleId, format)
  const shown = { interior: saved.interiorFileName, cover: saved.coverFileName }
  return (['cover', 'interior'] as const).filter((kind) => !shown[kind] || uploadOfRun(page.context(), titleId, format, kind)?.file !== shown[kind])
}

async function requireFilesOfThisRun(page: Page, titleId: string, format: KdpBookFormat): Promise<void> {
  const missing = await filesNotFromThisRun(page, titleId, format)
  if (missing.length === 0) return
  throw new KdpClientError(
    `Print proof not approved: ${missing.join(' and ')} not uploaded in this run. KDP shows only file names, so nothing tells whether the content is ` +
      'still the approved one. Run publish:book or approve-proof with both files: it sends them again and then approves the proof.',
  )
}

/** KDP unlocks pricing when the print proof is approved. */
export async function isPricingOpen(page: Page, titleId: string, format: KdpBookFormat): Promise<boolean> {
  return onFreshPage(page, async (fresh) => {
    await openSetupPage(fresh, format, titleId, 'pricing').catch((e) => {
      // A locked pricing step sends the browser back to an earlier step of the same book.
      if (!(e instanceof KdpClientError) || setupTargetFromUrl(fresh.url())?.titleId !== titleId) throw e
    })
    return setupTargetFromUrl(fresh.url())?.step === 'pricing' && await isPricingPageReady(fresh)
  })
}

/** The previewer must name this very book, in its address or in the page. */
async function requirePreviewerOf(page: Page, titleId: string): Promise<void> {
  const text = `${page.url()}\n${await page.content()}`
  if (!new RegExp(`(?<![A-Za-z0-9])${titleId}(?![A-Za-z0-9])`).test(text)) {
    throw new KdpClientError(`Print proof not approved: the previewer does not say that it shows ${titleId}. Approve it by hand.`)
  }
}

/**
 * Launch KDP's previewer from the open content page and approve the print proof.
 * Needs an approve-proof approval for the files KDP has stored; without one this
 * throws ApprovalRequiredError before the previewer is opened. Needs both files to be
 * uploads of this run, because KDP does not show what is in a file. Returns only when
 * a fresh page proves the approval: pricing was locked before and is open now.
 */
export async function approvePrintProof(page: Page): Promise<void> {
  requireDraftAccess(page, 'approve the print proof')
  const target = setupTargetFromUrl(page.url())
  if (target?.step !== 'content') {
    throw new KdpClientError('Open the content page of the book before approving its print proof.')
  }
  const { titleId, format } = target
  const intent = await readProofIntent(page, titleId, format)
  await peekApproval(intent)
  await requireFilesOfThisRun(page, titleId, format)
  const openBefore = await isPricingOpen(page, titleId, format)

  await page.setViewportSize({ width: 1920, height: 1080 })
  await clickKdpActionButton(page, {
    buttonIds: ['print-preview-noconfirm-announce', 'print-preview-announce'],
    labels: ['Launch Previewer', 'Preview book', 'Preview'],
  })
  await page.waitForURL(/print-preview|printpreview|previewer/i, { timeout: 900_000 })
  await page.waitForTimeout(5000)
  await dismissKdpOverlays(page)

  await pressIrreversible(page, intent, {
    control: page
      .locator('#printpreview_approve_button_enabled a')
      .or(page.getByRole('button', { name: APPROVE_LABEL })),
    label: APPROVE_LABEL,
    precheck: async () => {
      await requirePreviewerOf(page, titleId)
      if (canonicalJson(await readProofIntent(page, titleId, format)) !== canonicalJson(intent)) {
        throw new KdpClientError('Print proof not approved: the files of the book changed meanwhile.')
      }
      await requireFilesOfThisRun(page, titleId, format)
      await requirePreviewerOf(page, titleId)
      return { targetSeen: true }
    },
  })

  await proveOutcome(`Approving the print proof of ${titleId} (${format})`, async () => {
    // Leaving the previewer at once could cut the approval off.
    await page.waitForURL((url) => !/print-preview|printpreview|previewer/i.test(url.href), { timeout: 120_000 }).catch(() => {})
    await page.waitForTimeout(5000)
    if (openBefore) throw new Error('pricing was already open before, so nothing on KDP shows whether the new proof counts')
    for (let look = 1; !(await isPricingOpen(page, titleId, format)); look++) {
      if (look === 3) throw new Error('pricing is still locked')
      await page.waitForTimeout(10_000)
    }
  }, page)
}
