/** Read-only readers shared by ads:status and the read-back step of the Ads write commands. */
import type { Page } from 'playwright'
import type { Ctx } from '../lib/command.js'
import { bodyText, open, waitText } from '../lib/page.js'
import {
  adGroupIdsOn, adGroupUrl, campaignUrl, parseCampaignHeader, readDefaultBid,
  readPlacements, readTargetingRows, STATES,
} from './ads-lib.js'

export async function readCampaignStatus(ctx: Pick<Ctx<unknown>, 'page' | 'log' | 'dump'>, entityId: string, campaignId: string, adGroupIds: string[] = []) {
  const { page, log, dump } = ctx
  await open(page, campaignUrl(entityId, campaignId))
  const text = await waitText(page, /Impressions[\s\S]*(Spend|Cost)/, 90_000, 'campaign page')
  await page.waitForTimeout(4000)
  const full = await bodyText(page)
  await dump('campaign', false)
  const name = full.split('\n').map(s => s.trim()).find((l, i, a) => i > 0 && /Sponsored Products/.test(a[i + 1] ?? '') && l.length < 130) ?? null
  const campaign = { campaignId, name, ...parseCampaignHeader(full) }
  log({ campaign: campaign.status, budget: campaign.dailyBudget, textLength: text.length })
  const ids = adGroupIds.length ? adGroupIds : await adGroupIdsOn(page, campaignId)
  const adGroups = []
  for (const g of ids.slice(0, 5)) adGroups.push(await readAdGroup(page, dump, entityId, campaignId, g))
  const placements = await readPlacements(page, entityId, campaignId)
  await dump('bid-adjustments', false)
  return { entityId, campaign, adGroups, placements }
}

export async function readAdGroup(page: Page, dump: Ctx<unknown>['dump'], e: string, c: string, g: string) {
  await open(page, adGroupUrl(e, c, g, 'settings'))
  await waitText(page, /Default bid/, 60_000, 'ad group settings')
  await page.waitForTimeout(2500)
  const defaultBid = await readDefaultBid(page)
  const settingsText = await bodyText(page)
  await dump(`adgroup-${g}-settings`, false)
  await open(page, adGroupUrl(e, c, g, 'targeting'))
  const tt = await waitText(page, /Close match|Loose match|Substitutes|Complements|Keyword|Product targeting|No targets/i, 60_000, 'ad group targeting')
  await page.waitForTimeout(3000)
  const targeting = await readTargetingRows(page)
  await dump(`adgroup-${g}-targeting`, false)
  await open(page, adGroupUrl(e, c, g, 'ads'))
  await waitText(page, /B0[A-Z0-9]{8}|\b\d{9}[\dX]\b|No ads/, 60_000, 'ad group ads')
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

