/**
 * kindle:publish — publish a Kindle eBook once. Pre-checks the pricing page against spec.pricing
 * and the content page (manuscript processed, no alerts, DRM decided). The approval covers the draft
 * as KDP has it stored; it is read again directly before the click, and any difference stops the run.
 * With --confirm presses "Publish Your Kindle eBook" exactly once (once-ledger per title id and spec).
 * Done only when the Bookshelf status changed.
 * Dry run (default): pre-checks and button lookup only.
 *   npm run kindle:publish -- spec.json [--confirm] [--out DIR]
 */
import { createHash } from 'node:crypto'
import type { Page } from 'playwright'
import { NOT_CHECKED, onFreshPage, identifyShownFile, readSavedDraft } from '../../server/src/bookState.js'
import { changedValues, waitForPublished } from '../../server/src/kdpPublish.js'
import { identifyFile } from '../../server/src/uploadLedger.js'
import { settlePage } from '../../server/src/writeGate.js'
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { DRM_WARNING, openSetup, pricingDiff, readBookshelfRow, readContent, readPricing, validateKindle, type KindleSpec } from './kindle-lib.js'

/**
 * What publishing would make live: the stored draft, read in another tab, and the pricing on the
 * open page, which is what its button sends. The pricing comes last, so nothing happens after it.
 */
async function readKindleDraft(page: Page, titleId: string) {
  const draft = await readSavedDraft(page, titleId, 'kindle')
  const content = await onFreshPage(page, async fresh => { await openSetup(fresh, titleId, 'content'); return readContent(fresh) })
  // First, so that a price which this page corrects or saves by itself is what is read.
  await settlePage(page)
  return {
    ...draft,
    content: {
      ...draft.content,
      ...(content.manuscriptFile ? { interior: await identifyShownFile(titleId, 'kindle', 'interior', content.manuscriptFile) } : {}),
      coverShown: content.cover || NOT_CHECKED, drm: content.drm, aiContent: content.ai,
    },
    pricing: pricingValues(await readPricing(page)),
  }
}

const pricingValues = (pricing: Awaited<ReturnType<typeof readPricing>>) => ({
  royalty: pricing.royalty ?? NOT_CHECKED, marketplace: pricing.marketplace ?? NOT_CHECKED, kdpSelect: pricing.kdpSelect ?? NOT_CHECKED,
  territories: pricing.territoriesAll ? 'worldwide' : NOT_CHECKED,
  prices: Object.fromEntries(pricing.rows.map(r => [r.market, r.price || NOT_CHECKED])),
})

export const command: CommandDef<KindleSpec> = {
  name: 'kindle:publish', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run kindle:publish -- spec.json [--confirm] [--out DIR]',
  validate: raw => {
    const s = validateKindle(raw)
    if (!s.pricing) throw new CmdError('invalid_spec', '"pricing" is required: publishing re-checks the page against it.')
    if (s.drm === null) throw new CmdError('invalid_spec', `"drm" is required: ${DRM_WARNING}`)
    return s
  },
  run: async ({ spec, page, dump, dryRun, authorize, commit, log }) => {
    // One publish per title and spec: a later republish (new price, new file) has a new key.
    const once = `kindle-publish:${spec.titleId}:${createHash('sha256').update(JSON.stringify([spec.pricing, spec.drm, spec.manuscript])).digest('hex').slice(0, 12)}`
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `Publish was already pressed for ${spec.titleId} with this spec at ${prior.at}. Run kindle:status.`)
    await openSetup(page, spec.titleId, 'content')
    const content = await readContent(page)
    await dump('precheck-content')
    const blockers: string[] = []
    if (content.converting) blockers.push('manuscript still converting')
    if (!content.manuscriptFile) blockers.push('no processed manuscript on the content page')
    if (content.drm !== (spec.drm ? 'on' : 'off')) blockers.push(`DRM is ${content.drm}, spec says ${spec.drm ? 'on' : 'off'}`)
    if (content.confirmBoxes.some(c => !c)) blockers.push('"answers are accurate" box unticked (save content first)')
    blockers.push(...content.alerts.map(a => `content alert: ${a}`))
    // The once-ledger only knows clicks made here: a title published any other way is caught by its Bookshelf status.
    const shelf = await readBookshelfRow(page, spec.titleId)
    if (shelf.found && shelf.status && !/draft/i.test(shelf.status) && !spec.republish)
      blockers.push(`title is already ${shelf.status} on the Bookshelf; set "republish": true only to publish a change to a live title`)
    if (!shelf.found) blockers.push('title not found on the Bookshelf')
    else if (!shelf.status) blockers.push('the Bookshelf shows no clear status, so the result could not be checked')
    // This page stays open until the click.
    await openSetup(page, spec.titleId, 'pricing')
    const pricing = await readPricing(page)
    await dump('precheck-pricing')
    blockers.push(...pricingDiff(pricing, spec.pricing!).map(d => `pricing differs: ${d}`))
    blockers.push(...pricing.alerts.map(a => `pricing alert: ${a}`))
    const button = page.getByRole('button', { name: 'Publish Your Kindle eBook', exact: true })
    const visible = []
    for (let i = 0; i < await button.count(); i++) if (await button.nth(i).isVisible()) visible.push(i)
    if (visible.length !== 1) blockers.push(`expected one visible "Publish Your Kindle eBook" button, found ${visible.length}`)
    log({ blockers })
    const precheck = { bookshelfStatus: shelf.found ? shelf.status : null, manuscriptFile: content.manuscriptFile, drm: content.drm, preview: content.preview.slice(0, 200), pricing: { royalty: pricing.royalty, marketplace: pricing.marketplace, kdpSelect: pricing.kdpSelect, territoriesAll: pricing.territoriesAll, rows: pricing.rows.map(r => `${r.market} ${r.price}`) } }
    if (blockers.length) throw new CmdError('precheck_failed', `Not publishing: ${blockers.join('; ')}`, precheck)
    const draft = await readKindleDraft(page, spec.titleId)
    if (spec.manuscript) {
      const shown = draft.content.interior as { sha256?: string }
      if ((await identifyFile(spec.manuscript)).sha256 !== shown.sha256)
        throw new CmdError('precheck_failed', 'Not publishing: the manuscript in the spec is not the file kindle:content uploaded last. Upload it first, or drop "manuscript" from the spec.', precheck)
    }
    await authorize({ action: 'publish', titleId: spec.titleId, format: 'kindle', values: { ...draft, republish: spec.republish } }, ['Publish Your Kindle eBook'])
    if (dryRun) return { titleId: spec.titleId, precheck, warnings: [DRM_WARNING], wouldClick: 'Publish Your Kindle eBook' }
    await commit('Publish Your Kindle eBook', button, /^publish your kindle ebook$/i, {
      once,
      precheck: async () => {
        const changed = changedValues(draft, await readKindleDraft(page, spec.titleId))
        if (changed.length) throw new CmdError('draft_changed', `Not published: the draft changed since it was read (${changed.join(', ')}).`)
        // What a fresh page does not show is not saved, so the request itself has to carry it.
        const saved = await onFreshPage(page, async fresh => { await openSetup(fresh, spec.titleId, 'pricing'); return pricingValues(await readPricing(fresh)) })
        return { mustCarry: changedValues(saved, draft.pricing) }
      },
    })
    await page.waitForTimeout(20_000)
    await dump('after-publish')
    const { status } = await waitForPublished(page, spec.titleId, 'kindle', draft.bookshelfStatus)
    return { titleId: spec.titleId, precheck, bookshelfStatus: status, proof: `the Bookshelf status changed from "${draft.bookshelfStatus}" to "${status}"`,
      next: 'KDP review can take up to 72 hours; then run kindle:status and listing:check.' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
