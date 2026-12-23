/**
 * aplus:draft — create a Basic A+ project from the spec: one "Standard Image Header With Text"
 * module per image, alt text (max 100 characters, longer is refused), "AI-generated people" flag,
 * then "Save as draft" once and screenshot the desktop and mobile previews. Done only when the saved
 * project, opened again, shows all pictures.
 * Dry run (default): validate images and alt text, check the project name is free. Uploads
 * nothing: every upload lands in Creative Assets even when the project is not saved.
 *   npm run aplus:draft -- spec.json [--confirm] [--out DIR]
 */
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { identifyFile } from '../../server/src/uploadLedger.js'
import { addModule, CONTENT_MANAGER, errorText, findProject, readProject, toggleDisabled, uploadWrite, validateAplus, type AplusSpec } from './aplus-lib.js'
import { open } from '../lib/page.js'

export const command: CommandDef<AplusSpec> = {
  name: 'aplus:draft', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run aplus:draft -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1500, height: 1100 },
  validate: validateAplus,
  run: async ({ spec, page, dump, dryRun, authorize, commit, blocked, log, out }) => {
    const once = `aplus-draft:${spec.name}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `A draft named "${spec.name}" was already saved at ${prior.at}. Use aplus:preview / aplus:submit.`)
    const existing = await findProject(page, spec.name)
    await dump('content-manager', false)
    if (existing.found) throw new CmdError('name_taken', `An A+ project named "${spec.name}" already exists (${existing.status}). Pick another name or submit that one.`, existing.row)
    const plan = spec.modules.map((m, i) => ({ module: i + 1, type: m.type, image: m.image, size: `${m.width}x${m.height}`, altChars: m.alt.length, aiPeople: m.aiPeople }))
    const modules: Record<string, unknown> = {}
    const hashes: string[] = []
    for (const [i, m] of spec.modules.entries()) {
      const image = await identifyFile(m.image)
      hashes.push(image.sha256)
      modules[`module${i + 1}`] = { type: m.type, image, alt: m.alt, aiPeople: m.aiPeople }
    }
    await authorize({ action: 'aplus-draft', titleId: spec.name, format: 'aplus', values: modules },
      [...spec.modules.map((_, i) => uploadWrite(i + 1)), 'Save as draft (A+)'])
    // A list that could not load everything does not prove that the name is free.
    const nameFree = blocked().length ? 'unknown: the page wanted to send requests a dry run blocks' : true
    if (dryRun) return { name: spec.name, nameFree, plan, wouldClick: 'Save as draft' }
    await open(page, CONTENT_MANAGER)
    await page.waitForTimeout(8000)
    await page.getByText('Start creating A+ content', { exact: true }).first().click(); await page.waitForTimeout(8000)
    await page.getByText('Create Basic A+', { exact: true }).first().click(); await page.waitForTimeout(10_000)
    const nameInput = page.getByLabel('Content name').first()
    if (!(await nameInput.count())) throw new CmdError('form_changed', 'Content name field not found.')
    await nameInput.fill(spec.name)
    for (let i = 0; i < spec.modules.length; i++) await addModule(page, spec.modules[i], i + 1, out, log, hashes[i], (write, control, button) => commit(write, control, button))
    await dump('editor-filled')
    await page.getByText('Preview', { exact: true }).first().click(); await page.waitForTimeout(6000)
    await dump('preview-desktop')
    const mobileEnabled = (await toggleDisabled(page, 'Mobile')) === false
    if (mobileEnabled) { await page.getByText('Mobile', { exact: true }).first().click(); await page.waitForTimeout(5000); await dump('preview-mobile') }
    await page.getByText('Editor', { exact: true }).first().click().catch(() => {}); await page.waitForTimeout(2000)
    await commit('Save as draft (A+)', page.getByRole('button', { name: 'Save as draft', exact: true }), /^save as draft$/i, { once })
    await page.waitForTimeout(6000)
    const errors = await errorText(page)
    await dump('after-save')
    const after = await readProject(page, spec.name).catch(e => { throw new CmdError(e.code ?? 'readback_failed', [e.message, errors].filter(Boolean).join(' Amazon shows: ')) })
    const { images } = after.content
    if (images.length < spec.modules.length) throw new CmdError('readback_mismatch', `the saved project shows ${images.length} pictures instead of ${spec.modules.length}`, after)
    const altShown = images.some(i => i.alt)
    if (altShown && spec.modules.some(m => !images.some(i => i.alt === m.alt))) throw new CmdError('readback_mismatch', 'the saved project shows other alt texts', after)
    return { name: spec.name, plan, projectId: after.id, status: after.status, notShown: altShown ? [] : ['alt texts'], errors: errors || null, mobilePreview: mobileEnabled ? 'captured' : 'toggle disabled',
      proof: `project ${after.id}, opened again, shows ${images.length} pictures`, next: 'aplus:submit applies it to one ASIN.' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
