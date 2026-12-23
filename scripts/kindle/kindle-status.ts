/**
 * kindle:status — read-only: content page (manuscript, cover, DRM, AI answers, previewer verdict),
 * pricing page (KDP Select, royalty, marketplace, territories, every marketplace price) and the
 * Bookshelf row (status, price, ASIN). Saves nothing.
 *   npm run kindle:status -- spec.json [--out DIR]      spec: { "titleId": "…" }
 */
import { type CommandDef, runCommand, startedAs } from '../lib/command.js'
import { openSetup, readBookshelfRow, readContent, readPricing, validateKindle, DRM_WARNING, type KindleSpec } from './kindle-lib.js'

export const command: CommandDef<KindleSpec> = {
  name: 'kindle:status', kind: 'read', browser: 'session', service: 'reports',
  usage: 'npm run kindle:status -- spec.json [--out DIR]',
  validate: raw => validateKindle(raw),
  run: async ({ spec, page, dump }) => {
    await openSetup(page, spec.titleId, 'content')
    const content = await readContent(page)
    await dump('content')
    await openSetup(page, spec.titleId, 'pricing')
    const pricing = await readPricing(page)
    await dump('pricing')
    const bookshelf = await readBookshelfRow(page, spec.titleId)
    await dump('bookshelf', false)
    return { titleId: spec.titleId, content, pricing, bookshelf, drmNote: DRM_WARNING }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
