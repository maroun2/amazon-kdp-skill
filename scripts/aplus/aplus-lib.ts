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
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Locator, Page } from 'playwright'
import { onFreshPage } from '../../server/src/bookState.js'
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

export const PROJECT_STATUS = /^(Draft|Submitted|Approved|Rejected|Published|In review|Not approved|Approval pending|Needs action)$/
/** What a project shows after a submit that Amazon took. */
export const SUBMITTED_STATUS = /^(Submitted|In review|Approval pending|Approved|Published)$/
const DATE = /^\d{1,2}\/\d{1,2}\/\d{4}$/

/**
 * Content-manager list row for a project name. Names render inside shadow DOM (absent from
 * innerText), so the row is found with Playwright locators and its status by vertical position.
 * Only the first list page (newest 10) is searched. Two rows with one name are refused.
 */
export async function findProject(page: Page, name: string) {
  await open(page, CONTENT_MANAGER)
  await page.waitForTimeout(10_000)
  const middle = async (l: Locator) => { const b = await l.boundingBox(); return b ? b.y + b.height / 2 : null }
  const rows: Array<{ y: number; link: Locator }> = []
  for (const link of await page.getByText(name, { exact: true }).all()) {
    const y = await middle(link)
    if (y !== null && !rows.some(r => Math.abs(r.y - y) < 14)) rows.push({ y, link })
  }
  if (!rows.length) {
    const t = await bodyText(page)
    return { found: false as const, note: /Page 1 of [2-9]/.test(t) ? 'not on the first list page (newest 10)' : 'not in the list' }
  }
  if (rows.length > 1) throw new CmdError('name_ambiguous', `${rows.length} A+ projects are named "${name}". Rename one of them.`)
  const beside = async (pattern: RegExp): Promise<string | null> => {
    for (const cell of await page.getByText(pattern).all()) {
      const y = await middle(cell)
      if (y !== null && Math.abs(y - rows[0].y) < 14) return (await cell.innerText()).trim()
    }
    return null
  }
  const status = await beside(PROJECT_STATUS)
  const modified = await beside(DATE)
  return { found: true as const, link: rows[0].link, status, modified, row: `${name} | ${modified ?? '?'} | ${status ?? '?'}` }
}

/** The project's own id: the parts of its address that look like ids. Empty when there is none. */
export function projectIdFrom(url: string): string {
  const { pathname, hash, searchParams } = new URL(url)
  return [...pathname.split('/'), ...hash.split(/[/?&=#]/), ...searchParams.values()]
    .filter(part => /^[\w.-]{10,}$/.test(part) && /\d/.test(part)).join('/')
}

export type ProjectContent = { images: Array<{ file: string; alt: string }>; sha256: string }
export type OpenProject = { id: string; content: ProjectContent }

/**
 * Id and content of the project on the open page. Dates, numbers, ASINs and status words are left
 * out of the fingerprint: they change when an ASIN is applied, the content does not.
 */
export async function readOpenProject(page: Page): Promise<OpenProject> {
  const id = projectIdFrom(page.url())
  if (!id) throw new CmdError('project_id_unknown', 'The address of the A+ project shows no id, so it cannot be told apart from another project. Nothing was submitted.')
  const images: Array<{ src: string; alt: string }> = []
  for (const frame of page.frames()) {
    images.push(...await frame.evaluate(() => Array.from(document.querySelectorAll('img'))
      .filter(i => i.naturalWidth >= 900 || (/aplus|media-amazon|cloudfront/.test(i.src) && i.naturalWidth >= 300))
      .map(i => ({ src: i.src.startsWith('data:') ? i.src : i.src.split(/[?#]/)[0], alt: i.alt }))).catch(() => []))
  }
  const text = (await deepText(page, true)).split('\n').filter(line => !(/^[\d,]+$/.test(line) || DATE.test(line) || PROJECT_STATUS.test(line) || ASIN_RE.test(line)))
  const sha256 = createHash('sha256').update(JSON.stringify([images, text])).digest('hex')
  return { id, content: { images: images.map(i => ({ file: i.src.startsWith('data:') ? 'inline' : i.src.split('/').pop()!, alt: i.alt })), sha256 } }
}

/** Find the project in the list, open it and read it, in a tab of its own. */
export async function readProject(page: Page, name: string) {
  return onFreshPage(page, async fresh => {
    const row = await findProject(fresh, name)
    if (!row.found) throw new CmdError('not_found', `No A+ project named "${name}" (${row.note}).`)
    await row.link.click()
    await fresh.waitForTimeout(9000)
    return { ...await readOpenProject(fresh), applied: await readApplied(fresh), status: row.status, modified: row.modified, row: row.row }
  })
}

export async function errorText(page: Page): Promise<string> {
  return page.evaluate(() => Array.from(document.querySelectorAll('[role=alert], .a-alert-content, [class*=error i]'))
    .map(e => ((e as HTMLElement).innerText || '').trim()).filter(Boolean).join(' | ')) as Promise<string>
}

/** Name of the write that puts module idx's image into Creative Assets. */
export const uploadWrite = (idx: number) => `Upload image module ${idx}`

/** Add one "Standard Image Header With Text" module with its image, alt text and AI flag. */
export async function addModule(page: Page, m: AplusModule, idx: number, out: string, log: (o: Record<string, unknown>) => void, sha256: string, press: (write: string, control: Locator, button: RegExp) => Promise<void>) {
  await page.getByRole('button', { name: 'Add Module' }).last().click().catch(async () => page.getByText('Add Module', { exact: true }).last().click())
  await page.waitForTimeout(1500)
  await page.getByText(m.type, { exact: true }).last().click(); await page.waitForTimeout(3000)
  await page.getByText('Click to add image', { exact: true }).last().click(); await page.waitForTimeout(3000)
  // These bytes are sent, whatever happens to the file meanwhile.
  const bytes = fs.readFileSync(m.image)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new CmdError('file_changed', `Module ${idx}: the image changed after it was approved.`)
  const b64 = bytes.toString('base64')
  const fname = path.basename(m.image)
  const mime = /\.png$/i.test(fname) ? 'image/png' : 'image/jpeg'
  await page.evaluate(({ b64, fname, mime }) => {
    const bin = atob(b64); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    const f = new File([arr], fname, { type: mime, lastModified: Date.now() })
    ;(window as unknown as { showOpenFilePicker: unknown }).showOpenFilePicker = async () => [{ kind: 'file', name: f.name, getFile: async () => f }]
  }, { b64, fname, mime })
  await page.getByText('click to select', { exact: false }).last().click(); await page.waitForTimeout(3000)
  const chooser = page.waitForEvent('filechooser', { timeout: 30_000 }).catch(() => null)
  await press(uploadWrite(idx), page.getByRole('button', { name: 'Upload image', exact: true }).first(), /^upload image$/i)
  // Amazon opens a file chooser or asks showOpenFilePicker (answered above), never both.
  const fc = await Promise.race([chooser, page.getByText('Creative Assets : details').first().waitFor({ timeout: 30_000 }).then(() => null, () => null)])
  if (fc) await fc.setFiles({ name: fname, mimeType: mime, buffer: bytes })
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

/**
 * The products a project is applied to, from the table or list that follows "Applied ASINs", also its
 * rows inside web components and below the visible part. An ASIN anywhere else is not an applied one.
 * Null when the page does not have that label with a table right after it.
 * `count` is the number beside the label, the highest one when the label is there twice.
 */
export async function readApplied(page: Page): Promise<{ count: number | null; asins: string[] } | null> {
  const [before, ...sections] = (await deepText(page)).split(/\bApplied ASINs\b/)
  if (before === undefined || !sections.length) return null
  const counts = sections.map(text => text.match(/^\s*\(?\s*(\d{1,4})\s*(?:\)|\n|$)/)?.[1]).filter(count => count !== undefined).map(Number)
  const tables = await appliedTables(page)
  if (!tables.length) return null
  const asins = tables.join(' ').split(/[^A-Z0-9]+/i).filter(word => ASIN_RE.test(word))
  return { count: counts.length ? Math.max(...counts) : null, asins: [...new Set(asins)] }
}

/** Text of each table or list that has "Applied ASINs" as its caption, or before it with only the number between them. */
async function appliedTables(page: Page): Promise<string[]> {
  return page.evaluate(`(() => {
    const skip = /^(SCRIPT|STYLE|NOSCRIPT)$/
    const inside = (n) => (n.nodeType === 1 && n.shadowRoot ? [n.shadowRoot, ...n.childNodes] : [...n.childNodes])
    const words = (n) => (n.nodeType === 3 ? n.textContent : skip.test(n.tagName) ? '' : inside(n).map(words).join(' '))
    const tables = new Set()
    let open = false
    const walk = (n) => {
      if (n.nodeType === 3) {
        const [, after] = n.textContent.split(/\\bApplied ASINs\\b/)
        if (after !== undefined) {
          const own = n.parentElement?.closest('caption, thead')?.closest('table')
          if (own) tables.add(own)
          open = !own
        }
        if (!/^[\\s\\d()]*$/.test(after ?? n.textContent)) open = false
        return
      }
      if (n.nodeType !== 1 && n.nodeType !== 11) return
      if (n.nodeType === 1) {
        if (skip.test(n.tagName)) return
        if (/^(FOOTER|NAV|ASIDE)$/.test(n.tagName)) open = false
        if (open && (/^(TABLE|UL|OL)$/.test(n.tagName) || /^(table|grid|treegrid|list)$/.test(n.getAttribute('role')))) { tables.add(n); open = false; return }
      }
      inside(n).forEach(walk)
    }
    walk(document.body)
    return [...tables].map(words)
  })()`) as Promise<string[]>
}

/** Why these are not exactly the approved products, or null. A page that shows only a number, or fewer rows than it, proves nothing. */
export function appliedProblem(applied: Awaited<ReturnType<typeof readApplied>>, wanted: readonly string[]): string | null {
  if (!applied) return 'the page shows no table "Applied ASINs"'
  const { count, asins } = applied
  const other = asins.filter(asin => !wanted.includes(asin))
  if (other.length) return `the project is also applied to ${other.join(', ')}`
  if (count === null) return 'the page does not say how many products the project is applied to'
  if (count !== asins.length) return `the page says ${count} applied products and names ${asins.length}${asins.length ? ` (${asins.join(', ')})` : ''}`
  const missing = wanted.filter(asin => !asins.includes(asin))
  return missing.length ? `the project is not applied to ${missing.join(', ')}` : null
}

/**
 * Page text including open shadow roots (the A+ pages render their values inside web components).
 * `contentOnly` leaves out the rows of applied products, which are not part of the content.
 */
export async function deepText(page: Page, contentOnly = false): Promise<string> {
  return page.evaluate(`(() => {
    const out = []
    let applied = false
    const asin = /\\b(?:B0[A-Z0-9]{8}|\\d{9}[\\dX])\\b/
    const walk = (n) => {
      if (n.nodeType === 3 && /Applied ASINs/.test(n.textContent)) { applied = true; if (${contentOnly}) return }
      if (${contentOnly} && applied && n.nodeType === 1 && /^(TR|LI)$|^row$/.test(n.getAttribute('role') === 'row' ? 'row' : n.tagName) && asin.test(n.textContent)) return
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
