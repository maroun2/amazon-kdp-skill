/**
 * aplus:submit — apply a saved A+ draft to exactly one ASIN and submit it for approval.
 * Dry run (default): read-only pre-check (project exists, status Draft, module images render);
 * clicks nothing that edits. --confirm: Edit > Next: Apply ASINs > pick the ASIN > Apply content
 * (applied list must be exactly that ASIN) > Next: Review & submit > Submit for approval >
 * confirm dialog, once (once-ledger), then read the list status back.
 *   npm run aplus:submit -- spec.json [--confirm] [--out DIR]     spec: { "name", "asin", "modules"? }
 */
import { ASIN_RE, CmdError, obj, runCommand, specError, str } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { bodyText } from '../lib/page.js'
import { findProject, previewImageCount } from './aplus-lib.js'

type SubmitSpec = { name: string; asin: string; moduleCount: number | null }
const box = async (l: import('playwright').Locator) => (await l.count()) ? l.first().boundingBox() : null

await runCommand<SubmitSpec>({
  name: 'aplus:submit', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run aplus:submit -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1500, height: 1100 },
  validate: raw => {
    const o = obj(raw)
    const asin = str(o, 'asin', ASIN_RE)
    if (o.modules !== undefined && !Array.isArray(o.modules)) throw specError('"modules" must be a list.')
    return { name: str(o, 'name'), asin, moduleCount: Array.isArray(o.modules) ? o.modules.length : null }
  },
  run: async ({ spec, page, dump, dryRun, commit, commitAction, log }) => {
    const once = `aplus-submit:${spec.name}:${spec.asin}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `"${spec.name}" was already submitted for ${spec.asin} at ${prior.at}. Run aplus:preview.`)
    const p = await findProject(page, spec.name)
    await dump('content-manager', false)
    if (!p.found) throw new CmdError('not_found', `No A+ project named "${spec.name}".`)
    if (p.status !== 'Draft') throw new CmdError('not_draft', `Project status is ${p.status}; only a Draft is submitted. Nothing changed.`, p.row)
    await page.getByText(spec.name, { exact: true }).first().click(); await page.waitForTimeout(9000)
    const images = await previewImageCount(page)
    await dump('preview-desktop')
    if (spec.moduleCount !== null && images < spec.moduleCount) throw new CmdError('modules_missing', `Preview renders ${images} images; spec lists ${spec.moduleCount} modules.`)
    if (dryRun) return { name: spec.name, asin: spec.asin, status: p.status, previewImages: images, wouldClick: ['Apply content', 'Submit for approval'] }

    const edit = await box(page.getByText('Edit', { exact: true }))
    if (!edit) throw new CmdError('form_changed', '"Edit" not found on the project page.')
    await page.mouse.click(edit.x + edit.width / 2, edit.y + edit.height / 2); await page.waitForTimeout(9000)
    await page.getByRole('button', { name: 'Next: Apply ASINs', exact: true }).click(); await page.waitForTimeout(8000)
    const search = page.getByRole('textbox', { name: 'Search for ASINs' })
    await search.click(); await search.pressSequentially(spec.asin, { delay: 80 }); await page.waitForTimeout(8000)
    const sug = await box(page.getByText(new RegExp(`^${spec.asin}\\b`)).last())
    if (!sug) throw new CmdError('asin_not_found', `${spec.asin} not offered in the ASIN search.`)
    await page.mouse.click(sug.x + sug.width / 2, sug.y + sug.height / 2); await page.waitForTimeout(6000)
    let t = await bodyText(page)
    const rows = [...new Set(((t.split('Eligible')[1] || '').split('Applied ASINs (')[0].match(/\bB0[A-Z0-9]{8}\b/g) ?? []))]
    if (rows.length !== 1 || rows[0] !== spec.asin) throw new CmdError('asin_rows', `Results table is not exactly ${spec.asin}: ${rows.join(', ')}`)
    const cb = page.getByRole('checkbox')
    let ticked = false
    for (let i = 0; i < await cb.count(); i++) { const c = cb.nth(i); if (await c.isVisible()) { await c.check({ force: true }).catch(() => {}); ticked = await c.isChecked(); break } }
    if (!ticked) throw new CmdError('form_changed', 'Could not tick the ASIN row.')
    await commit('Apply content', page.getByText('Apply content', { exact: true }))
    await page.waitForTimeout(8000)
    t = await bodyText(page)
    const applied = [...new Set(((t.split('Applied ASINs (')[1] || '').slice(0, 600).match(/\bB0[A-Z0-9]{8}\b/g) ?? []))]
    await dump('asin-applied')
    if (applied.length !== 1 || applied[0] !== spec.asin) throw new CmdError('readback_mismatch', `Applied list is not exactly ${spec.asin}: ${applied.join(', ')}. Not submitted.`)
    await page.getByRole('button', { name: 'Next: Review & submit', exact: true }).click(); await page.waitForTimeout(9000)
    await dump('review')
    const open1 = await box(page.getByText('Submit for approval', { exact: true }))
    if (!open1) throw new CmdError('form_changed', 'No "Submit for approval" button on the review page.')
    await page.mouse.click(open1.x + open1.width / 2, open1.y + open1.height / 2); await page.waitForTimeout(4000)
    if (!/You are submitting your content to Amazon for review/.test(await bodyText(page))) throw new CmdError('form_changed', 'Submit confirmation dialog did not open. Not submitted.')
    const cancel = await page.getByText('Cancel', { exact: true }).last().boundingBox()
    const all = page.getByText('Submit for approval', { exact: true })
    let target: { x: number; y: number; width: number; height: number } | null = null
    for (let i = 0; i < await all.count(); i++) { const bb = await all.nth(i).boundingBox(); if (bb && cancel && Math.abs(bb.y - cancel.y) < 12 && bb.x > cancel.x) target = bb }
    if (!target) throw new CmdError('form_changed', 'Confirm button in the submit dialog not found. Not submitted.')
    const resp = page.waitForResponse(r => ['POST', 'PUT'].includes(r.request().method()) && /aplus/i.test(r.url()), { timeout: 30_000 }).catch(() => null)
    await commitAction('Submit for approval (confirm dialog)', () => page.mouse.click(target!.x + target!.width / 2, target!.y + target!.height / 2), { once })
    const r = await resp
    await page.waitForTimeout(10_000)
    await dump('after-submit')
    const after = await findProject(page, spec.name)
    log({ after: after.found ? after.status : 'missing' })
    return { name: spec.name, asin: spec.asin, submitResponse: r ? { status: r.status(), path: new URL(r.url()).pathname } : null, status: after.found ? after.status : null, listRow: after.found ? after.row : null,
      next: 'Approval is usually minutes to hours; the product page can take up to 24 h. Check with aplus:preview and listing:check.' }
  },
})
