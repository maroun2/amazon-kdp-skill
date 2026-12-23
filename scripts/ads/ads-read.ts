/** Read-only readers shared by ads:status and the read-back step of the Ads write commands. */
import type { Page } from 'playwright'
import type { Ctx } from '../lib/command.js'
import { bodyText, open, waitText } from '../lib/page.js'
import {
  adGroupIdsOn, adGroupUrl, campaignUrl, parseCampaignHeader, readDefaultBid,
  readPlacements, readTargetingRows, requirePlace, STATES, type PlacementRow, type SpAutoSpec,
} from './ads-lib.js'

/** Header plus metric tiles: the Overview tab shows "Total cost" and "Purchases" tiles, the older page a metrics row and an ad-group table ("Total: N"). */
const CAMPAIGN_READY = /Status:[\s\S]*(?:Total cost\s*\n\s*(?:\$[\d.,]+|[-–—])\s*\n[\s\S]*Purchases\s*\n|Total: \d+)/

export async function readCampaignStatus(ctx: Pick<Ctx<unknown>, 'page' | 'log' | 'dump'>, entityId: string, campaignId: string, adGroupIds: string[] = []) {
  const { page, log, dump } = ctx
  const text = await openTab(page, campaignUrl(entityId, campaignId), CAMPAIGN_READY, 'campaign page')
  await page.waitForTimeout(4000)
  const full = await bodyText(page)
  await dump('campaign', false)
  const campaign = { campaignId, ...parseCampaignHeader(full) }
  log({ campaign: campaign.status, budget: campaign.dailyBudget, textLength: text.length })
  const ids = adGroupIds.length ? adGroupIds : await adGroupIdsOn(page, campaignId)
  const adGroups = []
  for (const g of ids.slice(0, 5)) adGroups.push(await readAdGroup(page, dump, entityId, campaignId, g))
  const placements = await readPlacements(page, entityId, campaignId)
  await dump('bid-adjustments', false)
  // Impressions and clicks are not tiles on the Overview tab; the Bid adjustments table (default range) carries them per placement ("—" in a count column means none, so it adds as 0).
  const rows: PlacementRow[] = 'rows' in placements ? placements.rows ?? [] : []
  const sum = (k: 'impressions' | 'clicks') => rows.length ? String(rows.reduce((n, r) => n + (r[k] ?? 0), 0)) : null
  const metrics = { ...campaign.metrics, Impressions: sum('impressions'), Clicks: sum('clicks') }
  const biddingStrategy = rows[0] && rows.every(r => r.strategy === rows[0].strategy) ? rows[0].strategy : null
  return { entityId, campaign: { ...campaign, biddingStrategy, metrics }, adGroups, placements }
}

/** Approved values that a launched campaign does not show, and those its pages do not tell. */
export function campaignDiff({ campaign, adGroups, placements }: Awaited<ReturnType<typeof readCampaignStatus>>, spec: SpAutoSpec) {
  const group = adGroups[0]
  const wanted: Array<[string, unknown, unknown]> = [
    ['name', spec.campaignName, campaign.name], ['daily budget', spec.dailyBudget, campaign.dailyBudget], ['targeting', 'automatic', campaign.targeting],
    ['ad groups', 1, adGroups.length], ['default bid', spec.defaultBid, group?.defaultBid], ['books', spec.asin, group?.ads.map(a => a.asin).join(', ')],
    ...Object.entries(spec.placements).map(([k, v]): [string, unknown, unknown] => [k, v, (placements.values as Record<string, number>)[k]]),
  ]
  const problems = wanted.filter(([, a, b]) => a !== b).map(([name, a, b]) => `${name}: wanted ${a}, shown ${b || b === 0 ? b : 'nothing'}`)
  const notShown: string[] = []
  if (!campaign.biddingStrategy) notShown.push('bidding strategy')
  else if (!/down only/i.test(campaign.biddingStrategy)) problems.push(`bidding strategy: ${campaign.biddingStrategy}`)
  if (!campaign.schedule) notShown.push('end date')
  else if (campaign.schedule.end !== 'No end date') problems.push(`end date: ${campaign.schedule.end}`)
  return { problems, notShown }
}

/** Open a page; Amazon sometimes renders "Sorry, something went wrong" for the data widgets, so retry the load (3 tries, still fails closed). */
export async function openTab(page: Page, url: string, ready: RegExp, what: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      await open(page, url)
      const text = await waitText(page, ready, 45_000, what)
      requirePlace(page, url)
      return text
    } catch (e) {
      // Only load failures retry; sign-in prompts and other errors propagate at once.
      const retryable = (e as { code?: string }).code === 'page_not_ready' || /net::ERR_/.test(String((e as Error).message))
      if (!retryable || attempt >= 2) throw e
    }
  }
}

export async function readAdGroup(page: Page, dump: Ctx<unknown>['dump'], e: string, c: string, g: string) {
  await open(page, adGroupUrl(e, c, g, 'settings'))
  await waitText(page, /Default bid/, 60_000, 'ad group settings')
  requirePlace(page, adGroupUrl(e, c, g, 'settings'))
  await page.waitForTimeout(2500)
  const defaultBid = await readDefaultBid(page)
  const settingsText = await bodyText(page)
  await dump(`adgroup-${g}-settings`, false)
  const tt = await openTab(page, adGroupUrl(e, c, g, 'targeting'), /Close match|Loose match|Substitutes|Complements|Keyword|Product targeting|No targets/i, 'ad group targeting')
  await page.waitForTimeout(3000)
  const targeting = await readTargetingRows(page)
  await dump(`adgroup-${g}-targeting`, false)
  await openTab(page, adGroupUrl(e, c, g, 'ads'), /B0[A-Z0-9]{8}|\b\d{9}[\dX]\b|No ads/, 'ad group ads')
  await page.waitForTimeout(3000)
  const adsText = await bodyText(page)
  await dump(`adgroup-${g}-ads`, false)
  const ads = [...new Set(adsText.match(/\bB0[A-Z0-9]{8}\b/g) ?? [])].map(asin => {
    const i = adsText.indexOf(asin)
    const near = adsText.slice(Math.max(0, i - 300), i + 400)
    return { asin, state: near.match(STATES)?.[1] ?? null }
  })
  return {
    adGroupId: g,
    state: settingsText.match(STATES)?.[1] ?? null,
    defaultBid,
    targetingGroups: targeting,
    targetingTextFound: tt.length > 0,
    ads,
  }
}

