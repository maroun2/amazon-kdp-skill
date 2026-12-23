import type { Page } from 'playwright'
import type { KdpBookFormat } from './metadataStore.js'

export async function bypassServerBusy(page: Page): Promise<void> {
  if ((await page.title()) !== 'Server Busy') return
  const continueBtn = page
    .locator('input[type="submit"], button, a.a-button-text')
    .filter({ hasText: /continue/i })
    .first()
  if (await continueBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await continueBtn.click({ timeout: 10_000 }).catch(() => {})
    await page.waitForTimeout(2000)
  }
}

export function titleIdFromUrl(url: string): string | null {
  return setupTargetFromUrl(url)?.titleId ?? null
}

/** Which book a setup page belongs to. The pricing step lives under print-setup for paperbacks. */
export function setupTargetFromUrl(url: string): { titleId: string; format: KdpBookFormat; step: string } | null {
  const match = url.match(/\/(?:title|print)-setup\/(paperback|kindle|hardcover)\/([A-Z0-9]{10,14})(?:\/([a-z]+))?/i)
  if (!match) return null
  return { format: match[1].toLowerCase() as KdpBookFormat, titleId: match[2], step: (match[3] ?? '').toLowerCase() }
}

export async function collectPageErrors(page: Page): Promise<string[]> {
  return page.evaluate(`(() => {
    const messages = new Set()
    for (const el of document.querySelectorAll('.a-alert-error, .a-alert.a-alert-error')) {
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim()
      if (text && text.length < 500) messages.add(text)
    }
    for (const el of document.querySelectorAll('.field-error, [data-field-error="true"]')) {
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim()
      if (text && text.length < 300) messages.add(text)
    }
    return [...messages]
  })()`) as Promise<string[]>
}
