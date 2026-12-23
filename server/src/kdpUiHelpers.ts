import type { Page } from 'playwright'
import { KdpClientError } from './kdpClient.js'
import { setupTargetFromUrl } from './kdpWizard.js'
import type { KdpBookFormat } from './metadataStore.js'
import { clickDraftControl, WriteBlockedError } from './writeGate.js'

export async function dismissKdpOverlays(page: Page): Promise<void> {
  await page.keyboard.press('Escape').catch(() => {})
  await page.waitForTimeout(200)

  const interruptIds = [
    'uploading-interrupt-ack-announce',
    'unsaved-changes-cancel-announce',
  ]
  for (const id of interruptIds) {
    const btn = page.locator(`#${id}`)
    if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
      await btn.click({ timeout: 5000 }).catch(() => {})
      await page.waitForTimeout(300)
    }
  }

  await page.evaluate(`(() => {
    for (const el of document.querySelectorAll('[data-action="a-popover-floating-close"]')) {
      el.click && el.click()
    }
    for (const id of ['a-popover-lgtbox', 'uploading-interrupt-ack-announce']) {
      const el = document.getElementById(id)
      if (el) {
        el.style.display = 'none'
        el.style.pointerEvents = 'none'
      }
    }
    for (const el of document.querySelectorAll('.a-popover, .a-modal, .a-modal-scroller, #a-popover-lgtbox')) {
      el.style.pointerEvents = 'none'
      el.style.display = 'none'
    }
    document.body.style.overflow = 'auto'
  })()`)
  await page.waitForTimeout(300)
}

/**
 * Click a KDP button by its label, through the write gate. Never presses a control
 * that would change a live book: writeGate reads the button's own label, and a page
 * that offers only such a control raises DraftSaveUnavailableError.
 */
export async function clickKdpActionButton(
  page: Page,
  options: { buttonIds?: string[]; labels: string[]; isSave?: boolean },
): Promise<string> {
  await dismissKdpOverlays(page)
  const clicked = await clickDraftControl(page, {
    ids: options.buttonIds ?? [],
    labels: options.labels,
    isSave: options.isSave ?? false,
  })
  if (!clicked) {
    throw new KdpClientError(`Could not click KDP button (looked for: ${options.labels.join(', ')}).`)
  }
  await page.waitForLoadState('networkidle', { timeout: 120_000 }).catch(() => {})
  await page.waitForTimeout(1000)
  return clicked
}

/** Before anything is saved or sent: the open page must be of exactly this book. */
export function requireBookPage(page: Page, titleId: string, format: KdpBookFormat): void {
  if (titleId === 'new') return // KDP may give the id at any moment
  const target = setupTargetFromUrl(page.url())
  if (target?.titleId !== titleId || target.format !== format) {
    throw new WriteBlockedError(`The open page is not of ${titleId} (${format}). Nothing was saved.`)
  }
}

/** Save the open wizard page of this book as a draft and stay in the draft flow. */
export async function saveDraft(page: Page, titleId: string, format: KdpBookFormat): Promise<string> {
  requireBookPage(page, titleId, format)
  return clickKdpActionButton(page, {
    buttonIds: ['save-announce', 'unsaved-changes-save-announce', 'save-and-continue-announce'],
    labels: ['Save as Draft', 'Save Changes', 'Save', 'Save and Continue'],
    isSave: true,
  })
}
