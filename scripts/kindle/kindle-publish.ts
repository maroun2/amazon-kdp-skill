/**
 * kindle:publish — publish a Kindle eBook once. Pre-checks the pricing page against spec.pricing
 * and the content page (manuscript processed, no alerts, DRM decided), then with --confirm presses
 * "Publish Your Kindle eBook" exactly once (once-ledger per title id and spec) and reads the Bookshelf row.
 * Dry run (default): pre-checks and button lookup only.
 *   npm run kindle:publish -- spec.json [--confirm] [--out DIR]
 */
import { createHash } from 'node:crypto'
import { CmdError, runCommand } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { bodyText, visibleAlerts } from '../lib/page.js'
import { DRM_WARNING, openSetup, pricingDiff, readBookshelfRow, readContent, readPricing, validateKindle, type KindleSpec } from './kindle-lib.js'

await runCommand<KindleSpec>({
  name: 'kindle:publish', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run kindle:publish -- spec.json [--confirm] [--out DIR]',
  validate: raw => {
    const s = validateKindle(raw)
    if (!s.pricing) throw new CmdError('invalid_spec', '"pricing" is required: publishing re-checks the page against it.')
    if (s.drm === null) throw new CmdError('invalid_spec', `"drm" is required: ${DRM_WARNING}`)
    return s
  },
  run: async ({ spec, page, dump, dryRun, commit, log }) => {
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
    await openSetup(page, spec.titleId, 'pricing')
    const pricing = await readPricing(page)
    await dump('precheck-pricing')
    blockers.push(...pricingDiff(pricing, spec.pricing!).map(d => `pricing differs: ${d}`))
    blockers.push(...pricing.alerts.map(a => `pricing alert: ${a}`))
    // The once-ledger only knows clicks made here: a title published any other way is caught by its Bookshelf status.
    const shelf = await readBookshelfRow(page, spec.titleId)
    if (shelf.found && shelf.status && !/draft/i.test(shelf.status) && !spec.republish)
      blockers.push(`title is already ${shelf.status} on the Bookshelf; set "republish": true only to publish a change to a live title`)
    if (!shelf.found) blockers.push('title not found on the Bookshelf')
    await openSetup(page, spec.titleId, 'pricing')
    const button = page.getByRole('button', { name: 'Publish Your Kindle eBook', exact: true })
    const visible = []
    for (let i = 0; i < await button.count(); i++) if (await button.nth(i).isVisible()) visible.push(i)
    if (visible.length !== 1) blockers.push(`expected one visible "Publish Your Kindle eBook" button, found ${visible.length}`)
    log({ blockers })
    const precheck = { bookshelfStatus: shelf.found ? shelf.status : null, manuscriptFile: content.manuscriptFile, drm: content.drm, preview: content.preview.slice(0, 200), pricing: { royalty: pricing.royalty, marketplace: pricing.marketplace, kdpSelect: pricing.kdpSelect, territoriesAll: pricing.territoriesAll, rows: pricing.rows.map(r => `${r.market} ${r.price}`) } }
    if (blockers.length) throw new CmdError('precheck_failed', `Not publishing: ${blockers.join('; ')}`, precheck)
    if (dryRun) return { titleId: spec.titleId, precheck, warnings: [DRM_WARNING], wouldClick: 'Publish Your Kindle eBook' }
    await commit('Publish Your Kindle eBook', button, { once })
    let confirmation = ''
    for (let i = 0; i < 18; i++) {
      await page.waitForTimeout(10_000)
      const alerts = await visibleAlerts(page)
      confirmation = (await bodyText(page)).replace(/\s+/g, ' ').match(/Your Kindle eBook has been submitted[^]{0,300}/)?.[0] ?? ''
      if (confirmation || alerts.length || !page.url().includes('/pricing')) break
    }
    await dump('after-publish')
    await page.waitForTimeout(20_000)
    const bookshelf = await readBookshelfRow(page, spec.titleId)
    await dump('bookshelf-after', false)
    return { titleId: spec.titleId, precheck, confirmation: confirmation || null, bookshelf, next: 'KDP review can take up to 72 hours; then run kindle:status and listing:check.' }
  },
})
