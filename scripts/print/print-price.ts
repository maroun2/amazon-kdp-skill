/**
 * print:price — change only the Amazon.com list price of a live paperback. Every other marketplace
 * keeps the price it had when the page was opened, but as a fixed price (see print-lib.ts).
 * Dry run (default): fill the form, compare every row, stop before the button.
 * --confirm: press "Publish Your Paperback Book" once (once-ledger) and read the Bookshelf back.
 *   npm run print:price -- spec.json [--confirm] [--out DIR]
 */
import { CmdError, runCommand, uniqueVisible } from '../lib/command.js'
import { onceStatus } from '../lib/once.js'
import { bodyText, open, visibleAlerts } from '../lib/page.js'
import { BOOKSHELF } from '../kindle/kindle-lib.js'
import { PRICE_INPUTS, PUBLISH_BUTTON, fillPrimaryPrice, onceKey, pageProblems, parseShelf, readPrintPricing, requireLive, validatePrintPrice, waitSubmitted, type PrintPriceSpec } from './print-lib.js'

await runCommand<PrintPriceSpec>({
  name: 'print:price', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run print:price -- spec.json [--confirm] [--out DIR]',
  validate: validatePrintPrice,
  run: async ({ spec, page, dump, dryRun, commit, log }) => {
    const once = onceKey(spec)
    const prior = await onceStatus(once)
    if (prior) throw new CmdError('already_done', `This price change was already sent at ${prior.at}. Read the Bookshelf; never send it again.`)
    const readShelf = async () => {
      await open(page, BOOKSHELF)
      await page.waitForTimeout(12_000)
      return parseShelf(await bodyText(page), spec.asin)
    }
    const shelfBefore = await readShelf()
    log({ shelfBefore })
    requireLive(shelfBefore)

    await open(page, `https://kdp.amazon.com/en_US/title-setup/paperback/${spec.titleId}/pricing`)
    await page.locator(PRICE_INPUTS).first().waitFor({ state: 'visible', timeout: 90_000 }).catch(() => { throw new CmdError('page_not_ready', 'The paperback pricing page did not show its prices.') })
    await page.waitForTimeout(8000)
    if (!page.url().includes(`/paperback/${spec.titleId}/pricing`)) throw new CmdError('title_not_found', `KDP did not open the pricing page of ${spec.titleId}.`)
    const before = await readPrintPricing(page)
    await dump('1-before')
    const wrong = pageProblems(before, spec)
    if (wrong.length) throw new CmdError('current_mismatch', `Nothing changed: ${wrong.join('; ')}`, before.rows)

    const { recalculated, filled, problems } = await fillPrimaryPrice(page, before, spec.to, undefined, () => dump('2-new-price-only'))
    await dump('3-filled')
    log({ recalculated, problems })
    if (problems.length) throw new CmdError('form_mismatch', `Nothing sent: ${problems.join('; ')}`, filled.rows)
    const button = page.getByRole('button', { name: PUBLISH_BUTTON, exact: true })
    await uniqueVisible(button)
    const result = { titleId: spec.titleId, shelfBefore, before: before.rows.map(r => `${r.market} ${r.price}`), recalculated, filled: filled.rows }
    if (dryRun) return { ...result, wouldClick: PUBLISH_BUTTON }

    await commit(PUBLISH_BUTTON, button, { once })
    // From here on an error must never read as "nothing happened".
    const submitted = await waitSubmitted(page).catch(() => false)
    const alerts = await visibleAlerts(page).catch(() => [])
    await dump('4-after-publish').catch(() => {})
    const shelfAfter = await readShelf().catch(e => ({ error: String((e as Error).message) }))
    await dump('5-bookshelf').catch(() => {})
    if (!submitted) throw new CmdError('outcome_unknown', 'The publish button was pressed once, but KDP did not confirm it. Look at 4-after-publish and the Bookshelf; do not run this again.', { ...result, alerts, shelfAfter })
    return { ...result, submitted, shelfAfter, next: 'KDP can take up to 72 hours. The pricing page is closed until then; read all marketplace prices again when the title is plain "Live".' }
  },
})
