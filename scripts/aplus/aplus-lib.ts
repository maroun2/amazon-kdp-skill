/**
 * A+ Content Manager helpers. Lessons encoded (Basic A+, Amazon.com):
 * - Alt text is required and capped at 100 characters by the editor; longer text is refused up
 *   front, never truncated silently.
 * - Images go through the Creative Assets library ("click to select" > "Upload image"), then an
 *   asset-details dialog that holds the alt text and the "AI-generated people" flag.
 * - KDP's uploader may use window.showOpenFilePicker instead of an <input type=file>; the file
 *   bytes are served to it directly.
 * - Every upload stays in Creative Assets even if the project is never saved: dry runs upload nothing.
 * - Workflow: Create content > Apply ASINs > Review & submit > "Submit for approval" > confirm dialog.
 *   The Mobile preview toggle can be disabled; that is reported, not forced.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Page } from 'playwright'
import { ASIN_RE, CmdError, absFile, obj, specError, str } from '../lib/command.js'
import { bodyText, open } from '../lib/page.js'

export const CONTENT_MANAGER = 'https://kdp.amazon.com/aplus/content-manager'
export const ALT_MAX = 100
export const MODULE_TYPES = { 'Standard Image Header With Text': { minWidth: 970, minHeight: 600 } } as const
export type ModuleType = keyof typeof MODULE_TYPES
export type AplusModule = { type: ModuleType; image: string; alt: string; aiPeople: boolean; width: number; height: number }
export type AplusSpec = { name: string; asin: string; modules: AplusModule[] }

/** Width and height from a PNG or baseline/progressive JPEG header. */
export function imageSize(buf: Buffer): { width: number; height: number; type: 'png' | 'jpeg' } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), type: 'png' }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), type: 'jpeg' }
      i += 2 + buf.readUInt16BE(i + 2)
    }
  }
  return null
}

export function validateAplus(raw: unknown): AplusSpec {
  const o = obj(raw)
  const name = str(o, 'name')
  if (name.length > 100) throw specError('"name" is longer than 100 characters.')
  if (!Array.isArray(o.modules) || o.modules.length < 1 || o.modules.length > 5) throw specError('"modules" must list 1-5 modules (Basic A+).')
  const modules = o.modules.map((m, i) => {
    const mo = obj(m, `modules[${i}]`)
    const type = (mo.type ?? 'Standard Image Header With Text') as string
    if (!(type in MODULE_TYPES)) throw specError(`modules[${i}].type "${type}" is not supported; use "Standard Image Header With Text".`)
    const alt = str(mo, 'alt')
    if (alt.length > ALT_MAX) throw specError(`modules[${i}].alt is ${alt.length} characters; the A+ editor allows ${ALT_MAX}. Shorten it (refused, not truncated).`)
    if (typeof mo.aiPeople !== 'boolean') throw specError(`modules[${i}].aiPeople must be true or false (does the image show AI-generated people?).`)
    const image = absFile(mo, 'image', /\.(png|jpe?g)$/i)
    const size = imageSize(fs.readFileSync(image))
    if (!size) throw specError(`modules[${i}].image is not a readable PNG or JPEG.`)
    const min = MODULE_TYPES[type as ModuleType]
    if (size.width < min.minWidth || size.height < min.minHeight) throw specError(`modules[${i}].image is ${size.width}x${size.height}; "${type}" needs at least ${min.minWidth}x${min.minHeight}.`)
    if (fs.statSync(image).size > 2_000_000) throw specError(`modules[${i}].image is over 2 MB; A+ rejects large images.`)
    return { type: type as ModuleType, image, alt, aiPeople: mo.aiPeople, width: size.width, height: size.height }
  })
  return { name, asin: str(o, 'asin', ASIN_RE, true), modules }
}

/**
 * Content-manager list row for a project name. Names render inside shadow DOM (absent from
 * innerText), so the row is found with Playwright locators and its status by vertical position.
 * Only the first list page (newest 10) is searched.
 */
export async function findProject(page: Page, name: string) {
  await open(page, CONTENT_MANAGER)
  await page.waitForTimeout(10_000)
  const hit = page.getByText(name, { exact: true })
  if (!(await hit.count())) {
    const t = await bodyText(page)
    return { found: false as const, note: /Page 1 of [2-9]/.test(t) ? 'not on the first list page (newest 10)' : 'not in the list' }
  }
  const box = await hit.first().boundingBox()
  const statuses = page.getByText(/^(Draft|Submitted|Approved|Rejected|Published|In review|Not approved|Approval pending|Needs action)$/)
  let status: string | null = null
  for (let i = 0; i < await statuses.count(); i++) {
    const bb = await statuses.nth(i).boundingBox()
    if (box && bb && Math.abs((bb.y + bb.height / 2) - (box.y + box.height / 2)) < 14) { status = (await statuses.nth(i).innerText()).trim(); break }
  }
  const dates = page.getByText(/^\d{1,2}\/\d{1,2}\/\d{4}$/)
  let modified: string | null = null
  for (let i = 0; i < await dates.count(); i++) {
    const bb = await dates.nth(i).boundingBox()
    if (box && bb && Math.abs((bb.y + bb.height / 2) - (box.y + box.height / 2)) < 14) { modified = (await dates.nth(i).innerText()).trim(); break }
  }
  return { found: true as const, status, modified, row: `${name} | ${modified ?? '?'} | ${status ?? '?'}` }
}

export async function errorText(page: Page): Promise<string> {
  return page.evaluate(() => Array.from(document.querySelectorAll('[role=alert], .a-alert-content, [class*=error i]'))
    .map(e => ((e as HTMLElement).innerText || '').trim()).filter(Boolean).join(' | ')) as Promise<string>
}

/** Add one "Standard Image Header With Text" module with its image, alt text and AI flag. */
export async function addModule(page: Page, m: AplusModule, idx: number, out: string, log: (o: Record<string, unknown>) => void, upload: (label: string, act: () => Promise<void>) => Promise<void>) {
  await page.getByRole('button', { name: 'Add Module' }).last().click().catch(async () => page.getByText('Add Module', { exact: true }).last().click())
  await page.waitForTimeout(1500)
  await page.getByText(m.type, { exact: true }).last().click(); await page.waitForTimeout(3000)
  await page.getByText('Click to add image', { exact: true }).last().click(); await page.waitForTimeout(3000)
  const b64 = fs.readFileSync(m.image).toString('base64')
  const fname = path.basename(m.image)
  const mime = /\.png$/i.test(fname) ? 'image/png' : 'image/jpeg'
  await page.evaluate(({ b64, fname, mime }) => {
    const bin = atob(b64); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    const f = new File([arr], fname, { type: mime, lastModified: Date.now() })
    ;(window as unknown as { showOpenFilePicker: unknown }).showOpenFilePicker = async () => [{ kind: 'file', name: f.name, getFile: async () => f }]
  }, { b64, fname, mime })
  await page.getByText('click to select', { exact: false }).last().click(); await page.waitForTimeout(3000)
  await upload(`Upload image module ${idx}`, async () => {
    const chooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null)
    await page.getByRole('button', { name: 'Upload image', exact: true }).first().click()
    const fc = await chooser
    if (fc) await fc.setFiles(m.image)
  })
  let body = ''
  for (let w = 0; w < 40; w++) { await page.waitForTimeout(1000); body = await bodyText(page); if (/Creative Assets : details|There was an error while uploading/.test(body)) break }
  if (/There was an error while uploading/.test(body)) throw new CmdError('upload_failed', `Module ${idx}: Amazon reported an upload error. Not retried; the asset library may hold a partial upload.`)
  if (!/Creative Assets : details/.test(body)) throw new CmdError('form_changed', `Module ${idx}: asset details dialog did not open.`)
  const dAlt = page.getByPlaceholder('Describe image for customers using screen reader applications.').last()
  await dAlt.fill(m.alt)
  if ((await dAlt.inputValue()) !== m.alt) throw new CmdError('alt_mismatch', `Module ${idx}: alt text did not stick (editor truncated it?).`)
  const ai = page.getByRole('checkbox', { name: /AI-generated people/ })
  if (await ai.count()) {
    const c = ai.last()
    if ((await c.isChecked()) !== m.aiPeople) {
      await c.click({ force: true }).catch(() => {}); await page.waitForTimeout(600)
      if ((await c.isChecked()) !== m.aiPeople) { const bb = await c.boundingBox(); if (bb) await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2); await page.waitForTimeout(600) }
    }
    if ((await c.isChecked()) !== m.aiPeople) throw new CmdError('ai_flag', `Module ${idx}: could not set "AI-generated people" to ${m.aiPeople}.`)
  } else if (m.aiPeople) throw new CmdError('form_changed', `Module ${idx}: "AI-generated people" checkbox not found.`)
  log({ module: idx, alt: m.alt.length, aiPeople: m.aiPeople })
  // The details dialog's Add sits on the same row as its Delete button.
  const del = await page.getByRole('button', { name: 'Delete', exact: true }).last().boundingBox()
  const adds = page.getByRole('button', { name: 'Add', exact: true })
  let target: { x: number; y: number; width: number; height: number } | null = null
  for (let i = 0; i < await adds.count(); i++) { const bb = await adds.nth(i).boundingBox(); if (bb && del && Math.abs(bb.y - del.y) < 8 && bb.x > del.x) target = bb }
  if (!target) throw new CmdError('form_changed', `Module ${idx}: details dialog "Add" not found.`)
  await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2); await page.waitForTimeout(6000)
  const e1 = await errorText(page)
  if (/must be|too small|too large|invalid|not supported|exceed/i.test(e1)) throw new CmdError('image_rejected', `Module ${idx}: ${e1}`)
  const alt = page.getByPlaceholder('Enter alt text').last()
  if (await alt.count()) {
    if ((await alt.inputValue()) !== m.alt) await alt.fill(m.alt)
    if ((await alt.inputValue()) !== m.alt) throw new CmdError('alt_mismatch', `Module ${idx}: alt text truncated in the image dialog.`)
  }
  const add2 = page.getByRole('button', { name: 'Add', exact: true })
  for (let i = (await add2.count()) - 1; i >= 0; i--) { const b = add2.nth(i); if (await b.isVisible() && await b.isEnabled()) { await b.click(); break } }
  await page.waitForTimeout(6000)
  await page.screenshot({ path: path.join(out, `module-${idx}.png`), fullPage: true }).catch(() => {})
  const e2 = await errorText(page)
  if (/must be|too small|too large|invalid|not supported|exceed/i.test(e2)) throw new CmdError('image_rejected', `Module ${idx}: ${e2}`)
}

/** Images rendered in the project preview (all frames). */
export async function previewImageCount(page: Page): Promise<number> {
  let n = 0
  for (const f of page.frames()) n += (await f.evaluate(() => Array.from(document.querySelectorAll('img')).filter(i => i.naturalWidth >= 900 || (/aplus|media-amazon|cloudfront/.test(i.src) && i.naturalWidth >= 300)).length).catch(() => 0)) as number
  return n
}

/** The Mobile preview toggle renders greyed out (disabled) on some projects. */
export async function toggleDisabled(page: Page, text: string): Promise<boolean | null> {
  const t = page.getByText(text, { exact: true }).first()
  if (!(await t.count())) return null
  return t.evaluate(e => {
    for (let x: Element | null = e; x; x = x.parentElement || ((x.getRootNode() as ShadowRoot).host ?? null)) {
      if (x.hasAttribute('disabled') || x.getAttribute('aria-disabled') === 'true') return true
      if (getComputedStyle(x).pointerEvents === 'none') return true
      if (x.tagName === 'BODY') break
    }
    return false
  })
}

/** Page text including open shadow roots (the A+ pages render their values inside web components). */
export async function deepText(page: Page): Promise<string> {
  return page.evaluate(`(() => {
    const out = []
    const walk = (n) => {
      if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return }
      if (n.nodeType !== 1 && n.nodeType !== 11) return
      if (n.nodeType === 1 && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.tagName)) return
      if (n.shadowRoot) walk(n.shadowRoot)
      for (const c of n.childNodes) walk(c)
    }
    walk(document.body)
    return out.join('\\n')
  })()`) as Promise<string>
}

/** First value after a label line in deep text. */
export function afterLabel(text: string, label: string, value: RegExp): string | null {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) if (lines[i] === label) for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) if (value.test(lines[j])) return lines[j]
  return null
}
