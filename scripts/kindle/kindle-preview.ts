/**
 * kindle:preview — walk of KDP's online previewer (Kindle's own renderer) for a Kindle title, in
 * Phone view by default: one screenshot of the device screen per page, or one per listed location.
 * Layout is judged on these shots only, never on a browser render.
 * It changes nothing in the book, but "Launch Previewer" makes KDP build the preview. So a plain run
 * only looks for the button, and --confirm launches it. No approval: nothing is saved.
 *   npm run kindle:preview -- spec.json [--confirm] [--out DIR]
 *   spec.preview: { device: Phone|Tablet|Kindle E-reader, from, maxPages (default 10), scale (1-3), locations: [..] }
 */
import path from 'node:path'
import type { Page } from 'playwright'
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { bodyText } from '../lib/page.js'
import { clickDraftControl } from '../../server/src/writeGate.js'
import { openSetup, validateKindle, type KindleSpec } from './kindle-lib.js'

async function setDevice(p: Page, device: string, out: string) {
  const combo = p.locator('#device-widget-select')
  await combo.waitFor({ state: 'visible', timeout: 180_000 }).catch(async () => { await p.screenshot({ path: path.join(out, 'fail-previewer.png') }); throw new CmdError('previewer_not_ready', 'Previewer device control did not appear.') })
  for (const how of ['click', 'Space', 'ArrowDown', 'Enter']) {
    if ((await combo.getAttribute('aria-expanded')) === 'true') break
    if (how === 'click') await combo.click({ timeout: 8000 }).catch(() => {})
    else { await combo.focus(); await p.keyboard.press(how) }
    await p.waitForTimeout(1200)
  }
  const list = p.locator('#' + ((await combo.getAttribute('aria-controls')) || 'none').replace(/:/g, '\\:'))
  const option = list.locator('[role=option], li').filter({ hasText: new RegExp('^\\s*' + device.replace('-', '-?') + '\\s*$', 'i') })
  if (!(await option.count())) throw new CmdError('device_not_found', `Previewer has no "${device}" device option.`)
  await option.first().click({ timeout: 8000 })
  await p.waitForTimeout(8000)
  return combo.getAttribute('aria-label')
}

export const command: CommandDef<KindleSpec> = {
  name: 'kindle:preview', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run kindle:preview -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1600, height: 1000 },
  deviceScaleFactor: s => s.preview.scale,
  validate: raw => validateKindle(raw),
  run: async ({ spec, page, context, dryRun, out, log }) => {
    const pv = spec.preview
    await openSetup(page, spec.titleId, 'content')
    for (let i = 0; i < 20 && /We are converting your file/.test(await bodyText(page)); i++) {
      log({ waiting: 'conversion' }); await page.waitForTimeout(45_000); await openSetup(page, spec.titleId, 'content')
    }
    if (!(await page.locator('#digital-preview-announce').count())) throw new CmdError('no_previewer', 'Content page has no "Launch Previewer" button (no processed manuscript?).')
    if (dryRun) return { titleId: spec.titleId, wouldClick: 'Launch Previewer' }
    const popup = context.waitForEvent('page', { timeout: 30_000 }).catch(() => null)
    if (!(await clickDraftControl(page, { ids: ['digital-preview-announce'], labels: ['Launch Previewer'], isSave: false })))
      throw new CmdError('no_previewer', '"Launch Previewer" is not usable.')
    const p = (await popup) || page
    await p.waitForTimeout(40_000)
    await p.getByRole('button', { name: 'Dismiss all' }).click({ timeout: 5000 }).catch(() => {})
    await p.getByRole('button', { name: 'Close' }).first().click({ timeout: 5000 }).catch(() => {})
    const quality = (await bodyText(p)).match(/Quality issues[^\n]*\n?[^\n]{0,200}/)?.[0] ?? null
    const deviceLabel = await setDevice(p, pv.device, out)
    const rect = await p.evaluate(() => {
      let best: { x: number; y: number; width: number; height: number } | null = null
      for (const c of Array.from(document.querySelectorAll('iframe, canvas, [class*=device] [class*=screen], [class*=reader]'))) {
        const r = (c as HTMLElement).getBoundingClientRect()
        if (r.width > 80 && r.height > 120 && (!best || r.width * r.height > best.width * best.height)) best = { x: r.x, y: r.y, width: r.width, height: r.height }
      }
      return best
    })
    const loc = () => p.locator('#location-widget-input').inputValue().catch(() => '?')
    const goto = async (n: number) => { const box = p.locator('#location-widget-input'); await box.click(); await box.fill(String(n)); await box.press('Enter'); await p.waitForTimeout(5000) }
    const tag = pv.device.replace(/\W+/g, '')
    const shot = async (name: string) => {
      const clip = rect ? { x: Math.max(0, rect.x - 4), y: Math.max(0, rect.y - 4), width: rect.width + 8, height: rect.height + 8 } : undefined
      await p.mouse.move(800, 8); await p.waitForTimeout(1500)
      await p.addStyleTag({ content: '#left-nav-button,#right-nav-button,[aria-label="Previous location"],[aria-label="Next location"]{opacity:0 !important}' }).catch(() => {})
      const file = path.join(out, `${tag}-${name}.png`)
      await p.screenshot({ path: file, clip }); return file
    }
    const next = async () => {
      const before = await loc()
      await p.keyboard.press('ArrowRight'); await p.waitForTimeout(2500)
      if ((await loc()) !== before) return true
      await p.locator('#right-nav-button').click({ force: true, timeout: 5000 }).catch(() => {}); await p.waitForTimeout(2500)
      return (await loc()) !== before
    }
    const pages: Array<{ loc: string; file: string }> = []
    const notes: string[] = []
    if (pv.locations.length) {
      for (const n of pv.locations) { await goto(n); pages.push({ loc: await loc(), file: await shot('loc' + n) }) }
    } else {
      await goto(pv.from)
      let stuck = 0
      for (let i = 0; i < pv.maxPages && stuck < 3; i++) {
        const l = await loc()
        pages.push({ loc: l, file: await shot(String(i).padStart(3, '0') + '-loc' + l) })
        if (i + 1 >= pv.maxPages) break
        if (!(await next())) stuck++; else stuck = 0
        if (/encountered a problem|a problem\./i.test(await bodyText(p))) {
          const at = Number(pages[pages.length - 1]?.loc) || 1
          notes.push(`previewer problem after location ${at}: reloaded`)
          if (notes.length > 25) throw new CmdError('previewer_failing', 'Previewer keeps failing.', notes)
          await p.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); await p.waitForTimeout(30_000)
          await p.getByRole('button', { name: 'Dismiss all' }).click({ timeout: 5000 }).catch(() => {})
          await setDevice(p, pv.device, out); await goto(at)
        }
      }
      if (stuck >= 3) notes.push('end of book reached (location stopped advancing)')
    }
    return { titleId: spec.titleId, device: deviceLabel, quality, pages, notes, review: 'Look at every shot for squeezed text columns, split boxes, blank or tiny pictures.' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
