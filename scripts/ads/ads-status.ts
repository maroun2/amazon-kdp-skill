/**
 * ads:status — read-only Sponsored Products campaign status: campaign state, budget, strategy,
 * metrics; each ad group's default bid, targeting-group bids and states, ads and their states;
 * placements from the Bid adjustments tab. Clicks only navigation tabs.
 *   npm run ads:status -- spec.json [--out DIR]
 * Spec: { "campaignId": "A0…", "entityId"?: "ENTITY…", "adGroupIds"?: ["A0…"] }
 */
import { type CommandDef, obj, runCommand, startedAs, specError, str } from '../lib/command.js'
import { AG_ID_RE, ENTITY_RE, ID_RE, resolveEntity } from './ads-lib.js'
import { readCampaignStatus } from './ads-read.js'

type StatusSpec = { campaignId: string; entityId: string; adGroupIds: string[] }

export const command: CommandDef<StatusSpec> = {
  name: 'ads:status', kind: 'read', browser: 'session', service: 'ads',
  usage: 'npm run ads:status -- spec.json [--out DIR]',
  viewport: { width: 1700, height: 1300 },
  validate: raw => {
    const o = obj(raw)
    const ids = o.adGroupIds === undefined ? [] : o.adGroupIds
    if (!Array.isArray(ids) || ids.some(x => typeof x !== 'string' || !AG_ID_RE.test(x))) throw specError('"adGroupIds" must be a list of ad group ids.')
    return { campaignId: str(o, 'campaignId', ID_RE), entityId: str(o, 'entityId', ENTITY_RE, true), adGroupIds: ids as string[] }
  },
  run: async ctx => {
    const entityId = await resolveEntity(ctx.page, ctx.spec.entityId)
    return readCampaignStatus(ctx, entityId, ctx.spec.campaignId, ctx.spec.adGroupIds)
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
