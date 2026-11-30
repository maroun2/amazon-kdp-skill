/**
 * aplus:draft — create a Basic A+ project from the spec: one "Standard Image Header With Text"
 * module per image, alt text (max 100 characters, longer is refused), "AI-generated people" flag,
 * then "Save as draft" once and screenshot the desktop and mobile previews.
 * Dry run (default): validate images and alt text, check the project name is free. Uploads
 * nothing: every upload lands in Creative Assets even when the project is not saved.
 *   npm run aplus:draft -- spec.json [--confirm] [--out DIR]
 */
import { CmdError, runCommand } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { addModule, CONTENT_MANAGER, errorText, findProject, validateAplus, type AplusSpec } from './aplus-lib.js'
import { open } from '../lib/page.js'

await runCommand<AplusSpec>({
  name: 'aplus:draft', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run aplus:draft -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1500, height: 1100 },
  validate: validateAplus,
  run: async ({ spec, page, dump, dryRun, commit, commitAction, log, out }) => {
    const once = `aplus-draft:${spec.name}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `A draft named "${spec.name}" was already saved at ${prior.at}. Use aplus:preview / aplus:submit.`)
    const existing = await findProject(page, spec.name)
    await dump('content-manager', false)
    if (existing.found) throw new CmdError('name_taken', `An A+ project named "${spec.name}" already exists (${existing.status}). Pick another name or submit that one.`, existing.row)
    const plan = spec.modules.map((m, i) => ({ module: i + 1, type: m.type, image: m.image, size: `${m.width}x${m.height}`, altChars: m.alt.length, aiPeople: m.aiPeople }))
    if (dryRun) return { name: spec.name, nameFree: true, plan, wouldClick: 'Save as draft' }
    await open(page, CONTENT_MANAGER)
    await page.waitForTimeout(8000)
    await page.getByText('Start creating A+ content', { exact: true }).first().click(); await page.waitForTimeout(8000)
    await page.getByText('Create Basic A+', { exact: true }).first().click(); await page.waitForTimeout(10_000)
    const nameInput = page.getByLabel('Content name').first()
    if (!(await nameInput.count())) throw new CmdError('form_changed', 'Content name field not found.')
    await nameInput.fill(spec.name)
    for (let i = 0; i < spec.modules.length; i++) await addModule(page, spec.modules[i], i + 1, out, log, (label, act) => commitAction(label, act))
    await dump('editor-filled')
    await page.getByText('Preview', { exact: true }).first().click(); await page.waitForTimeout(6000)
    await dump('preview-desktop')
    const mobile = page.getByText(/^Mobile$/).first()
    const mobileEnabled = (await mobile.count()) > 0 && await mobile.isEnabled().catch(() => false)
    if (mobileEnabled) { await mobile.click(); await page.waitForTimeout(5000); await dump('preview-mobile') }
    await page.getByText('Editor', { exact: true }).first().click().catch(() => {}); await page.waitForTimeout(2000)
    const saved = page.waitForResponse(r => ['POST', 'PUT'].includes(r.request().method()) && /aplus/i.test(r.url()), { timeout: 30_000 }).catch(() => null)
    await commit('Save as draft (A+)', page.getByRole('button', { name: 'Save as draft', exact: true }), { once })
    const r = await saved
    await page.waitForTimeout(6000)
    const errors = await errorText(page)
    await dump('after-save')
    const after = await findProject(page, spec.name)
    if (!after.found) throw new CmdError('readback_mismatch', 'Saved, but the project is not in the content-manager list.', errors)
    return { name: spec.name, plan, saveResponse: r ? { status: r.status(), path: new URL(r.url()).pathname } : null, errors: errors || null, mobilePreview: mobileEnabled ? 'captured' : 'toggle disabled', listRow: after.row, status: after.status, next: 'aplus:submit applies it to one ASIN.' }
  },
})
