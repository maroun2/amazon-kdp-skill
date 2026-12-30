/**
 * print:price — change only the Amazon.com list price of a live paperback. Every other marketplace
 * keeps the price it had when the page was opened, but as a fixed price (see print-lib.ts).
 * Dry run (default): fill the form, compare every row, stop before the button.
 * --confirm: press "Publish Your Paperback Book" once (once-ledger) and read the Bookshelf back.
 *   npm run print:price -- spec.json [--confirm] [--out DIR]
 */
import { CmdError, runCommand } from '../lib/command.js'
import { open } from '../lib/page.js'
import { BOOKSHELF } from '../kindle/kindle-lib.js'
import { PRICE_INPUTS, changePrice, validatePrintPrice, type PrintPriceSpec } from './print-lib.js'

await runCommand<PrintPriceSpec>({
  name: 'print:price', kind: 'write', browser: 'session', service: 'reports',
  usage: 'npm run print:price -- spec.json [--confirm] [--out DIR]',
  validate: validatePrintPrice,
  run: ctx => changePrice(ctx, {
    openShelf: async () => { await open(ctx.page, BOOKSHELF); await ctx.page.waitForTimeout(12_000) },
    openPricing: async () => {
      const { page, spec } = ctx
      await open(page, `https://kdp.amazon.com/en_US/title-setup/paperback/${spec.titleId}/pricing`)
      await page.locator(PRICE_INPUTS).first().waitFor({ state: 'visible', timeout: 90_000 }).catch(() => { throw new CmdError('page_not_ready', 'The paperback pricing page did not show its prices.') })
      await page.waitForTimeout(8000)
      if (!page.url().includes(`/paperback/${spec.titleId}/pricing`)) throw new CmdError('title_not_found', `KDP did not open the pricing page of ${spec.titleId}.`)
    },
  }),
})
