/**
 * ads:sp-auto-launch — open a saved draft (spec.draftId) or a fresh create form, set every spec
 * value in this session (a draft loses ad format and rules), verify the whole form, then with
 * --confirm press "Launch campaign" exactly once (once-ledger). Done only when the new campaign's
 * own pages show the values.
 * Stops on any billing, payment or agreement prompt; never accepts one.
 *   npm run ads:sp-auto-launch -- spec.json [--confirm] [--out DIR]
 */
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { bodyText } from '../lib/page.js'
import { BILLING_PROMPT, campaignIntent, watchDuplicateName, fillSpAutoForm, idFromUrl, requireForm, openCreateForm, resolveEntity, validateSpAuto, verifySpAutoForm, type SpAutoSpec } from './ads-lib.js'
import { campaignDiff, readCampaignStatus } from './ads-read.js'

export const command: CommandDef<SpAutoSpec> = {
  name: 'ads:sp-auto-launch', kind: 'write', browser: 'session', service: 'ads',
  usage: 'npm run ads:sp-auto-launch -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1700, height: 1300 },
  validate: raw => validateSpAuto(raw),
  run: async ctx => {
    const { spec, page, log, dump, dryRun, authorize, commit } = ctx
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
    await authorize(campaignIntent('ads-launch', entityId, spec), ['Launch campaign'])
    if (dryRun) return { entityId, draftId: spec.draftId || null, standardAdOnLoad: formatOnLoad, checks: verify.checks, wouldClick: 'Launch campaign' }
    await commit('Launch campaign', page.locator('#sspa_sp_createCampaign'), /^launch campaign$/i, { once, precheck: () => requireForm(page, spec, dup) })
    const campaignId = await idFromUrl(page, /\/campaigns\/(A[0-9A-Z]+)/)
    await dump('after-launch')
    if (!campaignId) {
      const billing = BILLING_PROMPT.test(await bodyText(page)) ? 'Amazon shows a billing, payment or agreement prompt, nothing was accepted; ' : ''
      throw new CmdError('no_campaign_id', `${billing}Amazon showed no campaign id; look for the name in Campaign manager`)
    }
    const readback = await readCampaignStatus(ctx, entityId, campaignId)
    const { problems, notShown } = campaignDiff(readback, spec)
    if (problems.length) throw new CmdError('readback_mismatch', `campaign ${campaignId} differs: ${problems.join('; ')}`, readback)
    return { entityId, checks: verify.checks, campaignId, readback, notShown, proof: `campaign ${campaignId} shows the name, budget, bid, placements and book` }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
