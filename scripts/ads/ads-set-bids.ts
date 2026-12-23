/**
 * ads:set-bids — change an ad group's default bid and its automatic targeting-group bids to the
 * spec values. Rows are matched by group name; suggested bids are never applied. Each cell is
 * saved once and read back from the page opened again before the next; any mismatch stops the run
 * (no retries, no Enter fallback). The address of the page has to name the approved campaign, ad
 * group and account before each edit, at each Save and when the result is read. Budget, strategy and placements are only read, before and after.
 * Dry run (default): read current values and print the planned diff; opens no editor.
 *   npm run ads:set-bids -- spec.json [--confirm] [--out DIR]
 */
import type { Locator } from 'playwright'
import { type CommandDef, CmdError, runCommand, startedAs, uniqueVisible } from '../lib/command.js'
import { inputAfter } from '../lib/page.js'
import { adGroupIdsOn, adGroupUrl, campaignUrl, readDefaultBid, readTargetingRows, requirePlace, resolveEntity, toMoney, validateBids, type BidsSpec, type GroupName } from './ads-lib.js'
import { openTab, readCampaignStatus } from './ads-read.js'

export const command: CommandDef<BidsSpec> = {
  name: 'ads:set-bids', kind: 'write', browser: 'session', service: 'ads',
  usage: 'npm run ads:set-bids -- spec.json [--confirm] [--out DIR]',
  viewport: { width: 1700, height: 1300 },
  validate: validateBids,
  run: async ctx => {
    const { spec, page, log, dump, dryRun, authorize, commit } = ctx
    const e = await resolveEntity(page, spec.entityId)
    let g = spec.adGroupId
    if (!g) {
      await openTab(page, campaignUrl(e, spec.campaignId, 'ad-groups'), /Status:[\s\S]*Total: \d+/, 'campaign ad-group table')
      await page.waitForTimeout(3000)
      const ids = await adGroupIdsOn(page, spec.campaignId)
      if (ids.length !== 1) throw new CmdError('adgroup_ambiguous', `Campaign has ${ids.length} ad groups; put "adGroupId" in the spec.`, ids)
      g = ids[0]
    }
    const readTargeting = async () => {
      await openTab(page, adGroupUrl(e, spec.campaignId, g, 'targeting'), /Close match|Loose match|Substitutes|Complements/, 'targeting tab')
      await page.waitForTimeout(3000)
      const rows = await readTargetingRows(page)
      requirePlace(page, adGroupUrl(e, spec.campaignId, g, 'targeting'), true)
      return rows
    }
    const readSettings = async () => {
      await openTab(page, adGroupUrl(e, spec.campaignId, g, 'settings'), /Default bid/, 'ad group settings')
      await page.waitForTimeout(2500)
      const bid = await readDefaultBid(page)
      requirePlace(page, adGroupUrl(e, spec.campaignId, g, 'settings'), true)
      return bid
    }
    // The last look before Save: still this ad group, and the field holds the approved bid.
    const ready = (input: Locator, to: string) => async () => {
      requirePlace(page, adGroupUrl(e, spec.campaignId, g), true)
      const now = await input.inputValue().catch(() => '')
      if (toMoney(now) !== to) throw new CmdError('form_changed', `The bid field shows ${now || 'nothing'} instead of ${to}.`)
    }
    const beforeRows = await readTargeting()
    const beforeDefault = await readSettings()
    await dump('settings-before', false)
    const before = { defaultBid: beforeDefault, groups: Object.fromEntries(beforeRows.map(r => [r.group, r.bid])) as Record<string, string | null> }
    // guard: the account must hold what the spec expects before anything changes
    const mism: string[] = []
    if (spec.expectCurrent.defaultBid && before.defaultBid !== spec.expectCurrent.defaultBid) mism.push(`default ${before.defaultBid} != ${spec.expectCurrent.defaultBid}`)
    for (const [n, v] of Object.entries(spec.expectCurrent.groups)) if (before.groups[n] !== v) mism.push(`${n} ${before.groups[n]} != ${v}`)
    for (const n of Object.keys(spec.groups)) if (!(n in before.groups)) mism.push(`${n} row not found`)
    const plan = [
      ...(spec.defaultBid && spec.defaultBid !== before.defaultBid ? [{ target: 'Ad group default bid', from: before.defaultBid, to: spec.defaultBid }] : []),
      ...Object.entries(spec.groups).filter(([n, v]) => before.groups[n] !== v).map(([n, v]) => ({ target: n, from: before.groups[n] ?? null, to: v })),
    ]
    log({ before, plan })
    if (mism.length) throw new CmdError('current_mismatch', `Account does not hold the expected current bids: ${mism.join('; ')}. Nothing changed.`, before)
    // The approval names each cell with its old and new bid, so it lapses when a bid changes meanwhile.
    const write = (target: string) => `Save ${target}`
    if (plan.length) {
      await authorize({
        action: 'ads-bids', titleId: spec.campaignId, format: 'ads',
        values: { entityId: e, adGroupId: g, bidsUsd: Object.fromEntries(plan.map(p => [p.target, `${p.from ?? '?'} -> ${p.to}`])) },
      }, plan.map(p => write(p.target)))
    }
    if (dryRun || !plan.length) return { entityId: e, adGroupId: g, before, plan, changed: [] }

    const changed: Array<{ target: string; to: string; readBack: string | null }> = []
    for (const [name, to] of Object.entries(spec.groups) as [GroupName, string][]) {
      if (before.groups[name] === to) continue
      await readTargeting()
      const rows = await readTargetingRows(page)   // tags the row's bid button with data-kdp-row
      if (rows.find(r => r.group === name)?.bid !== before.groups[name]) throw new CmdError('current_mismatch', `${name} changed since it was read.`)
      const button = page.locator(`button[data-kdp-row="${name}"]`)
      const cell = await uniqueVisible(button).catch(err => { throw new CmdError('control_not_unique', `${name}: bid button: ${err.message}`) })
      await cell.click(); await page.waitForTimeout(1200)
      const input = await uniqueVisible(page.locator('input[id$=":input"][id*="cell-bid"], input[aria-label*="bid" i]:focus')).catch(err => { throw new CmdError('control_not_unique', `${name}: bid input: ${err.message}`) })
      await input.fill(to)
      await commit(write(name), page.getByRole('button', { name: 'Save', exact: true }), /^save$/i, { precheck: ready(input, to) })
      await page.waitForTimeout(3500)
      const now = (await readTargeting()).find(r => r.group === name)?.bid ?? null
      changed.push({ target: name, to, readBack: now })
      log({ saved: name, to, readBack: now })
      if (now !== to) { await dump('stop-cell'); throw new CmdError('readback_mismatch', `${name} shows ${now} after saving ${to}. Stopped; no retry.`, changed) }
    }
    if (spec.defaultBid && before.defaultBid !== spec.defaultBid) {
      await readSettings()
      const input = inputAfter(page, 'Default bid')
      if (toMoney(await input.inputValue().catch(() => '')) !== before.defaultBid) throw new CmdError('form_changed', 'Default bid input not found or changed since it was read.')
      await input.fill(spec.defaultBid); await page.waitForTimeout(1000)
      await commit(write('Ad group default bid'), page.getByRole('button', { name: 'Save', exact: true }), /^save$/i, { precheck: ready(input, spec.defaultBid) })
      await page.waitForTimeout(4000)
      const now = await readSettings()
      changed.push({ target: 'Ad group default bid', to: spec.defaultBid, readBack: now })
      if (now !== spec.defaultBid) { await dump('stop-default'); throw new CmdError('readback_mismatch', `Default bid shows ${now} after saving ${spec.defaultBid}.`, changed) }
    }
    const readback = await readCampaignStatus(ctx, e, spec.campaignId, [g])
    return { entityId: e, adGroupId: g, before, plan, changed, readback, proof: `each reopened page shows the new bid: ${changed.map(c => `${c.target} ${c.readBack}`).join(', ')}` }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
