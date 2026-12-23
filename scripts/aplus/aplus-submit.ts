/**
 * aplus:submit — apply a saved A+ draft to exactly one ASIN and submit it for approval.
 * The approval covers the project's own id and its content, not its name. Both are read again
 * before "Apply content" and before the last click, and a difference stops the run.
 * Dry run (default): read-only pre-check (project exists, status Draft, module images render);
 * clicks nothing that edits. --confirm: Edit > Next: Apply ASINs > pick the ASIN > Apply content
 * (the project page must have its applied-products table before the first click; the whole applied list must be exactly that ASIN; checked again at the last click and afterwards) > Next: Review & submit > Submit for approval >
 * confirm dialog, once (once-ledger). Done only when the project is no longer a draft.
 *   npm run aplus:submit -- spec.json [--confirm] [--out DIR]     spec: { "name", "asin", "modules"? }
 */
import { type CommandDef, ASIN_RE, CmdError, obj, runCommand, startedAs, specError, str } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { bodyText } from '../lib/page.js'
import { appliedProblem, findProject, readApplied, readOpenProject, readProject, SUBMITTED_STATUS } from './aplus-lib.js'

type SubmitSpec = { name: string; asin: string; moduleCount: number | null }
const box = async (l: import('playwright').Locator) => (await l.count()) ? l.first().boundingBox() : null

export const command: CommandDef<SubmitSpec> = {
  name: 'aplus:submit', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run aplus:submit -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1500, height: 1100 },
  validate: raw => {
    const o = obj(raw)
    const asin = str(o, 'asin', ASIN_RE)
    if (o.modules !== undefined && !Array.isArray(o.modules)) throw specError('"modules" must be a list.')
    return { name: str(o, 'name'), asin, moduleCount: Array.isArray(o.modules) ? o.modules.length : null }
  },
  run: async ({ spec, page, dump, dryRun, authorize, commit, log }) => {
    const p = await findProject(page, spec.name)
    await dump('content-manager', false)
    if (!p.found) throw new CmdError('not_found', `No A+ project named "${spec.name}".`)
    await p.link.click(); await page.waitForTimeout(9000)
    const project = await readOpenProject(page)
    await dump('preview-desktop')
    const once = `aplus-submit:${project.id}:${spec.asin}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `"${spec.name}" was already submitted for ${spec.asin} at ${prior.at}. Run aplus:preview.`)
    if (p.status !== 'Draft') throw new CmdError('not_draft', `Project status is ${p.status}; only a Draft is submitted. Nothing changed.`, p.row)
    // Without a readable table the result could not be checked, so nothing is clicked.
    const provable = (applied: Awaited<ReturnType<typeof readApplied>>) => {
      const problem = appliedProblem(applied, applied?.asins.filter(asin => asin === spec.asin) ?? [])
      if (problem) throw new CmdError('applied_products', `Approved is ${spec.asin} alone, but ${problem}. Nothing changed.`, applied)
    }
    provable(await readApplied(page))
    const images = project.content.images.length
    if (!images || (spec.moduleCount !== null && images < spec.moduleCount)) throw new CmdError('modules_missing', `Preview renders ${images} images; spec lists ${spec.moduleCount ?? 'no'} modules.`)
    const OPEN = 'Submit for approval (open dialog)', CONFIRM = 'Submit for approval (confirm dialog)'
    await authorize({
      action: 'aplus-submit', titleId: spec.asin, format: 'aplus',
      values: { products: [spec.asin], project: spec.name, projectId: project.id, lastModified: p.modified, content: project.content },
    }, ['Apply content', OPEN, CONFIRM])
    if (dryRun) return { name: spec.name, asin: spec.asin, status: p.status, projectId: project.id, content: project.content, wouldClick: ['Apply content', 'Submit for approval'] }
    const only = (applied: Awaited<ReturnType<typeof readApplied>>, end: string) => {
      const problem = appliedProblem(applied, [spec.asin])
      if (problem) throw new CmdError('applied_products', `Approved is ${spec.asin} alone, but ${problem}. ${end}`, applied)
    }
    const unchanged = async () => {
      const now = await readProject(page, spec.name)
      await page.bringToFront()
      if (now.id !== project.id || !project.id.split('/').every(part => page.url().includes(part))) throw new CmdError('project_changed', `"${spec.name}" is not project ${project.id} any more. Not submitted.`)
      if (now.content.sha256 !== project.content.sha256) throw new CmdError('project_changed', 'The content changed since it was read. Not submitted.')
      return now
    }
    const submittable = async () => {
      only((await unchanged()).applied, 'Not submitted.')
      // The review page sends the project. When it lists the products too, they have to agree.
      const here = await readApplied(page)
      if (here?.asins.length) only(here, 'Not submitted.')
    }

    const edit = await box(page.getByText('Edit', { exact: true }))
    if (!edit) throw new CmdError('form_changed', '"Edit" not found on the project page.')
    await page.mouse.click(edit.x + edit.width / 2, edit.y + edit.height / 2); await page.waitForTimeout(9000)
    await page.getByRole('button', { name: 'Next: Apply ASINs', exact: true }).click(); await page.waitForTimeout(8000)
    const search = page.getByRole('textbox', { name: 'Search for ASINs' })
    await search.click(); await search.pressSequentially(spec.asin, { delay: 80 }); await page.waitForTimeout(8000)
    const sug = await box(page.getByText(new RegExp(`^${spec.asin}\\b`)).last())
    if (!sug) throw new CmdError('asin_not_found', `${spec.asin} not offered in the ASIN search.`)
    await page.mouse.click(sug.x + sug.width / 2, sug.y + sug.height / 2); await page.waitForTimeout(6000)
    const t = await bodyText(page)
    const rows = [...new Set(((t.split('Eligible')[1] || '').split('Applied ASINs (')[0].match(/\b(?:B0[A-Z0-9]{8}|\d{9}[\dX])\b/g) ?? []))]
    if (rows.length !== 1 || rows[0] !== spec.asin) throw new CmdError('asin_rows', `Results table is not exactly ${spec.asin}: ${rows.join(', ')}`)
    const cb = page.getByRole('checkbox')
    let ticked = false
    for (let i = 0; i < await cb.count(); i++) { const c = cb.nth(i); if (await c.isVisible()) { await c.check({ force: true }).catch(() => {}); ticked = await c.isChecked(); break } }
    if (!ticked) throw new CmdError('form_changed', 'Could not tick the ASIN row.')
    await commit('Apply content', page.getByText('Apply content', { exact: true }), /^apply content$/i, { precheck: async () => { provable((await unchanged()).applied) } })
    await page.waitForTimeout(8000)
    await dump('asin-applied')
    let applied = await readApplied(page)
    for (let look = 0; !applied?.asins.length && look < 5; look++) { await page.waitForTimeout(3000); applied = await readApplied(page) }
    // The project, opened again, has the table: that was checked before the click.
    only(applied ?? (await unchanged()).applied, 'Not submitted.')
    await page.getByRole('button', { name: 'Next: Review & submit', exact: true }).click(); await page.waitForTimeout(9000)
    await dump('review')
    const open1 = page.getByText('Submit for approval', { exact: true })
    if (!(await open1.count())) throw new CmdError('form_changed', 'No "Submit for approval" button on the review page.')
    await commit(OPEN, open1.first(), /^submit for approval$/i, { byMouse: true }); await page.waitForTimeout(4000)
    if (!/You are submitting your content to Amazon for review/.test(await bodyText(page))) throw new CmdError('form_changed', 'Submit confirmation dialog did not open. Not submitted.')
    const cancel = await page.getByText('Cancel', { exact: true }).last().boundingBox()
    const all = page.getByText('Submit for approval', { exact: true })
    let target: import('playwright').Locator | null = null
    for (let i = 0; i < await all.count(); i++) { const bb = await all.nth(i).boundingBox(); if (bb && cancel && Math.abs(bb.y - cancel.y) < 12 && bb.x > cancel.x) target = all.nth(i) }
    if (!target) throw new CmdError('form_changed', 'Confirm button in the submit dialog not found. Not submitted.')
    await commit(CONFIRM, target, /^submit for approval$/i, { once, byMouse: true, precheck: submittable })
    await page.waitForTimeout(10_000)
    await dump('after-submit')
    const after = await readProject(page, spec.name)
    log({ after: after.status })
    if (after.id !== project.id || !SUBMITTED_STATUS.test(after.status ?? '')) throw new CmdError('readback_mismatch', `project ${after.id} shows the status ${after.status ?? 'nothing'}`, after.row)
    only(after.applied, 'It was submitted.')
    return { name: spec.name, asin: spec.asin, projectId: after.id, status: after.status, listRow: after.row, proof: `project ${after.id} shows the status ${after.status} and is applied to ${spec.asin} alone`,
      next: 'Approval is usually minutes to hours; the product page can take up to 24 h. Check with aplus:preview and listing:check.' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
