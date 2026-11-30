/**
 * ads:sp-auto-launch — open a saved draft (spec.draftId) or a fresh create form, set every spec
 * value in this session (a draft loses ad format and rules), verify the whole form, then with
 * --confirm press "Launch campaign" exactly once (once-ledger) and read the new campaign back.
 * Stops on any billing, payment or agreement prompt; never accepts one.
 *   npm run ads:sp-auto-launch -- spec.json [--confirm] [--out DIR]
 */
import { CmdError, runCommand } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { bodyText } from '../lib/page.js'
import { BILLING_PROMPT, watchDuplicateName, fillSpAutoForm, openCreateForm, resolveEntity, validateSpAuto, verifySpAutoForm, type SpAutoSpec } from './ads-lib.js'
import { readCampaignStatus } from './ads-read.js'

await runCommand<SpAutoSpec>({
  name: 'ads:sp-auto-launch', kind: 'write', browser: 'session', service: 'ads',
  usage: 'npm run ads:sp-auto-launch -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1700, height: 1300 },
  validate: raw => validateSpAuto(raw),
  run: async ctx => {
    const { spec, page, log, dump, dryRun, commit } = ctx
    const entityId = await resolveEntity(page, spec.entityId)
    const once = `ads-launch:${entityId}:${spec.asin}:${spec.campaignName}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `"Launch campaign" was already pressed for this ASIN and name at ${prior.at}. Run ads:status instead.`)
    const dup = watchDuplicateName(page)
    await openCreateForm(page, entityId, spec.draftId).catch(e => {
      if (spec.draftId && e.code === 'page_not_ready') throw new CmdError('draft_not_found', `Draft ${spec.draftId} did not open (launched or deleted?).`)
      throw e
    })
    if (spec.draftId && !(await bodyText(page)).includes(spec.asin)) throw new CmdError('draft_not_found', `Draft ${spec.draftId} does not hold ${spec.asin} (launched, deleted or another draft). Nothing changed.`)
    const formatOnLoad = await page.locator('input[name=adFormatType][value=STANDARD_AD]').isChecked().catch(() => null)
    log({ draft: spec.draftId || null, standardAdOnLoad: formatOnLoad })
    await fillSpAutoForm(page, spec, log)
    await page.waitForTimeout(3000)  // let the name check answer
    const verify = await verifySpAutoForm(page, spec, dup)
    await dump(dryRun ? 'prelaunch-dry-run' : 'prelaunch-form')
    if (!verify.ok) throw new CmdError('form_mismatch', `Pre-launch check failed: ${verify.failed.join(', ')}. Not launched.`, verify.checks)
    if (dryRun) return { entityId, draftId: spec.draftId || null, standardAdOnLoad: formatOnLoad, checks: verify.checks, wouldClick: 'Launch campaign' }
    await commit('Launch campaign', page.locator('#sspa_sp_createCampaign'), { once })
    let after = ''
    for (let i = 0; i < 30; i++) {
      await page.waitForTimeout(2000)
      after = await bodyText(page)
      if (BILLING_PROMPT.test(after)) { await dump('stop-billing'); throw new CmdError('billing_prompt', 'Billing/payment/agreement prompt after the launch click. Nothing accepted; a person must look.') }
      if (!/\/cb\/sp/.test(page.url()) || /campaign (was )?created|successfully/i.test(after)) break
    }
    await dump('after-launch')
    const campaignId = page.url().match(/campaigns\/(A[0-9A-Z]+)/)?.[1] ?? null
    const readback = campaignId ? await readCampaignStatus(ctx, entityId, campaignId) : null
    return { entityId, checks: verify.checks, afterUrl: page.url(), campaignId, readback,
      next: campaignId ? undefined : 'Campaign id not in the URL; find the campaign by name in Campaign manager, then run ads:status.' }
  },
})
