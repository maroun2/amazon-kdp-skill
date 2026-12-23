import type { Page } from 'playwright'
import { fetchBookMetadata } from './kdpMetadata.js'
import type { KdpBookFormat } from './metadataStore.js'
import { KdpClientError } from './kdpClient.js'
import type { ApprovalIntent } from './approvals.js'
import { peekApproval } from './approvals.js'
import { clickKdpActionButton, dismissKdpOverlays, saveDraft } from './kdpUiHelpers.js'
import { setupTargetFromUrl } from './kdpWizard.js'
import { type FileIdentity, lastUploadedFile } from './uploadLedger.js'
import { pressIrreversible, requireDraftAccess } from './writeGate.js'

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

export function isSuccess(status: string): boolean {
  return /^success$/i.test(status.trim())
}

function isFailed(status: string): boolean {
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

/** What a print-proof approval covers: the two files the proof was made from. */
export function proofIntent(
  titleId: string,
  format: KdpBookFormat,
  files: { interior: FileIdentity | null; cover: FileIdentity | null },
): ApprovalIntent {
  return { action: 'approve-proof', titleId, format, values: { interior: files.interior, cover: files.cover } }
}

/** Files behind the open content page. The hash is null for files not uploaded by this tool. */
async function proofFilesOnPage(page: Page, titleId: string, format: KdpBookFormat) {
  const status = await readContentFileStatus(page)
  const identify = async (kind: 'interior' | 'cover', file: string) => {
    if (!file) return null
    const sent = await lastUploadedFile(titleId, format, kind)
    return { file, sha256: sent?.file === file ? sent.sha256 : 'unknown' }
  }
  return {
    interior: await identify('interior', status.interiorFileName),
    cover: await identify('cover', status.coverFileName),
  }
}

/**
 * Launch KDP's previewer from the open content page and approve the print proof.
 * Needs an approve-proof approval for the files shown on the page; without one
 * this throws ApprovalRequiredError before the previewer is opened.
 */
export async function approvePrintProof(page: Page): Promise<void> {
  requireDraftAccess(page, 'approve the print proof')
  const target = setupTargetFromUrl(page.url())
  if (target?.step !== 'content') {
    throw new KdpClientError('Open the content page of the book before approving its print proof.')
  }
  const intent = proofIntent(target.titleId, target.format,
    await proofFilesOnPage(page, target.titleId, target.format))
  await peekApproval(intent)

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
  })

  await page
    .waitForURL((url) => setupTargetFromUrl(url.href)?.step === 'content', { timeout: 120_000 })
    .catch(() => {})
  await page.waitForTimeout(2000)
  await dismissKdpOverlays(page)

  await page.evaluate(`(() => {
    const cb =
      document.querySelector('input[type="checkbox"][name*="generative"]') ||
      document.querySelector('#generative-ai-content-checkbox')
    if (cb && !cb.checked) cb.click()
  })()`)
}

export async function waitForContentReadyForPricing(
  page: Page,
  parsePage: Page,
  titleId: string,
  format: KdpBookFormat,
  options: { timeoutMs?: number } = {},
): Promise<{ manuscriptReady: boolean; coverReady: boolean }> {
  const timeoutMs = options.timeoutMs ?? 600_000
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const book = await fetchBookMetadata(page, parsePage, { titleId, format }).catch(() => null)
    const manuscriptReady = book?.manuscriptStatus === 'SUCCESS'
    const coverReady = book?.coverStatus === 'SUCCESS'
    if (manuscriptReady && coverReady) {
      return { manuscriptReady: true, coverReady: true }
    }
    await page.waitForTimeout(8000)
  }

  const book = await fetchBookMetadata(page, parsePage, { titleId, format }).catch(() => null)
  return {
    manuscriptReady: book?.manuscriptStatus === 'SUCCESS',
    coverReady: book?.coverStatus === 'SUCCESS',
  }
}

export async function saveContentPage(page: Page): Promise<void> {
  await saveDraft(page)
}
