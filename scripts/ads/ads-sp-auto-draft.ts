/**
 * ads:sp-auto-draft — fill the Sponsored Products create form for an automatic campaign and,
 * with --confirm, press "Save as draft" once. Never presses "Launch campaign". Done only when the
 * saved draft, opened again by its id, shows the values.
 * Dry run (default): fill and verify the form, screenshot, save nothing.
 *   npm run ads:sp-auto-draft -- spec.json [--confirm] [--out DIR]
 * A draft keeps neither the ad format nor rules: ads:sp-auto-launch sets both again.
 */
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { campaignIntent, watchDuplicateName, fillSpAutoForm, idFromUrl, requireForm, openCreateForm, requireDraftSaved, resolveEntity, validateSpAuto, verifySpAutoForm, type SpAutoSpec } from './ads-lib.js'

export const command: CommandDef<SpAutoSpec> = {
  name: 'ads:sp-auto-draft', kind: 'write', browser: 'session', service: 'ads',
  usage: 'npm run ads:sp-auto-draft -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1700, height: 1300 },
  validate: raw => {
    const s = validateSpAuto(raw)
    if (s.draftId) throw new CmdError('invalid_spec', '"draftId" belongs to ads:sp-auto-launch; this command creates a new draft.')
    return s
  },
  run: async ({ spec, page, log, dump, dryRun, authorize, commit }) => {
    const entityId = await resolveEntity(page, spec.entityId)
    const once = `ads-draft:${entityId}:${spec.asin}:${spec.campaignName}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `A draft for this ASIN and name was already saved at ${prior.at}. Use ads:sp-auto-launch with its draftId.`)
    const dup = watchDuplicateName(page)
    await openCreateForm(page, entityId, '')
    await fillSpAutoForm(page, spec, log)
    await page.waitForTimeout(3000)  // let the name check answer
    const verify = await verifySpAutoForm(page, spec, dup)
    await dump(dryRun ? 'form-filled-dry-run' : 'form-before-save')
    if (!verify.ok) throw new CmdError('form_mismatch', `Form does not match the spec: ${verify.failed.join(', ')}. Nothing saved.`, verify.checks)
    await authorize(campaignIntent('ads-draft', entityId, spec), ['Save as draft'])
    if (dryRun) return { entityId, checks: verify.checks, wouldClick: 'Save as draft' }
    await commit('Save as draft', page.locator('#sspa_sp_save_as_draft'), /^save as draft$/i, { once, precheck: () => requireForm(page, spec, dup) })
    const draftId = await idFromUrl(page, /\/drafts\/(A[0-9A-Z]+)/)
    await dump('after-save')
    if (!draftId) throw new CmdError('no_draft_id', 'Amazon showed no draft id; look in Campaign manager > Drafts')
    await requireDraftSaved(page, entityId, draftId, spec)
    await dump('draft-reopened')
    return { entityId, checks: verify.checks, draftId, proof: `draft ${draftId}, opened again, shows the values`, next: 'Run ads:sp-auto-launch with this draftId (it re-sets ad format and rules).' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
