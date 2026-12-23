/**
 * kindle:pricing — set Kindle pricing from spec.pricing: KDP Select off, worldwide rights,
 * primary marketplace, 35/70 % royalty, marketplace prices (others keep KDP's conversion).
 * Dry run (default): fill the form, read it back, print the diff, save nothing.
 * --confirm: press "Save as Draft" once and read the page again. A live title's price change
 * takes effect only after it is published again (kindle:publish).
 *   npm run kindle:pricing -- spec.json [--confirm] [--out DIR]
 */
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { openSetup, pricingDiff, readPricing, validateKindle, type KindleSpec } from './kindle-lib.js'

export const command: CommandDef<KindleSpec> = {
  name: 'kindle:pricing', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run kindle:pricing -- spec.json [--confirm] [--out DIR]',
  validate: raw => { const s = validateKindle(raw); if (!s.pricing) throw new CmdError('invalid_spec', '"pricing" is required.'); return s },
  run: async ({ spec, page, dump, dryRun, authorize, commit, log }) => {
    const want = spec.pricing!
    await openSetup(page, spec.titleId, 'pricing')
    const before = await readPricing(page)
    const diffBefore = pricingDiff(before, want)
    log({ diffBefore })
    if (before.kdpSelect) throw new CmdError('kdp_select_enrolled', 'KDP Select is ticked on the page; un-enrolling is not automated. Nothing changed.')
    if (!diffBefore.length) return { titleId: spec.titleId, before, diff: [], note: 'Pricing already matches the spec; nothing to save.' }
    if (!before.territoriesAll) await page.getByText('All territories (worldwide rights)', { exact: false }).first().click({ timeout: 8000 })
    if (before.marketplace !== want.marketplace) await page.locator('select[name="data[digital][home_marketplace]"]').selectOption(want.marketplace)
    await page.locator(`input[name="data[digital][royalty_rate]-radio"][value="${want.royalty}_PERCENT"]`).check({ force: true })
    await page.waitForTimeout(2000)
    for (const [m, p] of Object.entries(want.prices)) {
      const input = page.locator(`input[name="data[digital][channels][amazon][${m}][price_vat_inclusive]"]`)
      if ((await input.count()) !== 1) throw new CmdError('form_changed', `Price input for ${m} not found.`)
      await input.click(); await input.fill(''); await input.pressSequentially(p, { delay: 60 }); await input.press('Tab')
      await page.waitForTimeout(3000)
    }
    await page.waitForTimeout(3000)
    const filled = await readPricing(page)
    const diffFilled = pricingDiff(filled, want)
    await dump(dryRun ? 'pricing-filled-dry-run' : 'pricing-before-save')
    if (diffFilled.length) throw new CmdError('form_mismatch', `Form does not match the spec after filling: ${diffFilled.join('; ')}. Nothing saved.`, filled)
    if (filled.alerts.length) throw new CmdError('kdp_alert', `KDP shows alerts: ${filled.alerts.join(' | ')}. Nothing saved.`)
    await authorize({ action: 'kindle-pricing', titleId: spec.titleId, format: 'kindle', values: { pricing: want, changes: diffBefore } }, ['Save as Draft (pricing)'])
    if (dryRun) return { titleId: spec.titleId, before, diff: diffBefore, filled, wouldClick: 'Save as Draft' }
    await commit('Save as Draft (pricing)', page.locator('#save-announce'), /^save as draft$/i)
    await page.waitForTimeout(15_000)
    await openSetup(page, spec.titleId, 'pricing')
    const after = await readPricing(page)
    await dump('pricing-after')
    const left = pricingDiff(after, want)
    if (left.length) throw new CmdError('readback_mismatch', `the reopened page shows different values: ${left.join('; ')}`, after)
    return { titleId: spec.titleId, before, diff: diffBefore, after, proof: 'the reopened pricing page shows the wanted values' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
