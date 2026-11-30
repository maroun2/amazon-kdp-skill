/**
 * ads:sp-auto-draft — fill the Sponsored Products create form for an automatic campaign and,
 * with --confirm, press "Save as draft" once. Never presses "Launch campaign".
 * Dry run (default): fill and verify the form, screenshot, save nothing.
 *   npm run ads:sp-auto-draft -- spec.json [--confirm] [--out DIR]
 * A draft keeps neither the ad format nor rules: ads:sp-auto-launch sets both again.
 */
import { CmdError, runCommand } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { watchDuplicateName, fillSpAutoForm, openCreateForm, resolveEntity, validateSpAuto, verifySpAutoForm, type SpAutoSpec } from './ads-lib.js'

await runCommand<SpAutoSpec>({
  name: 'ads:sp-auto-draft', kind: 'write', browser: 'session', service: 'ads',
  usage: 'npm run ads:sp-auto-draft -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1700, height: 1300 },
  validate: raw => {
    const s = validateSpAuto(raw)
    if (s.draftId) throw new CmdError('invalid_spec', '"draftId" belongs to ads:sp-auto-launch; this command creates a new draft.')
    return s
  },
  run: async ({ spec, page, log, dump, dryRun, commit }) => {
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
    if (dryRun) return { entityId, checks: verify.checks, wouldClick: 'Save as draft' }
    const saved = page.waitForResponse(r => ['POST', 'PUT'].includes(r.request().method()) && /draft/i.test(new URL(r.url()).pathname), { timeout: 30_000 }).catch(() => null)
    await commit('Save as draft', page.locator('#sspa_sp_save_as_draft'), { once })
    const r = await saved
    await page.waitForTimeout(8000)
    await dump('after-save')
    const draftId = page.url().match(/drafts\/(A[0-9A-Z]+)/)?.[1] ?? null
    return { entityId, checks: verify.checks, saveResponse: r ? { method: r.request().method(), path: new URL(r.url()).pathname, status: r.status() } : null, draftId, url: page.url(),
      next: draftId ? 'Run ads:sp-auto-launch with this draftId (it re-sets ad format and rules).' : 'Draft id not in the URL; read it from Campaign manager > Drafts.' }
  },
})
