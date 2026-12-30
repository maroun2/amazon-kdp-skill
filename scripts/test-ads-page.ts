/** ads:status against text samples of the campaign Overview and Bid adjustments tabs. Offline, no browser. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { parseCampaignHeader, parsePlacementRows } from './ads/ads-lib.js'
import { CAMPAIGN_READY } from './ads/ads-read.js'

const sample = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

test('the Overview tab counts as loaded although it has no ad-group table', () => {
  const text = sample('ads-campaign-overview.txt')
  assert.ok(!/Total: \d+/.test(text))
  assert.match(text, CAMPAIGN_READY)
  assert.match('Status:Paused\nTotal cost\n—\nSales\n—\nPurchases\n—\n', CAMPAIGN_READY)
  assert.match('Status:Delivering\nClicks\n0\nTotal: 1', CAMPAIGN_READY)
})

test('a half-loaded campaign page is not ready', () => {
  const text = sample('ads-campaign-overview.txt')
  assert.doesNotMatch(text.slice(0, text.indexOf('Performance')), CAMPAIGN_READY)
  assert.doesNotMatch(text.replaceAll('$1.11', 'Loading'), CAMPAIGN_READY)
})

test('header, date range and tiles are read from the Overview tab', () => {
  const h = parseCampaignHeader(sample('ads-campaign-overview.txt'))
  assert.equal(h.name, 'example campaign'); assert.equal(h.status, 'Delivering'); assert.equal(h.dailyBudget, '3.00')
  assert.equal(h.reportingRange, 'Jan 5, 2030 - Jan 31, 2030')
  assert.deepEqual(h.metrics, { 'Total cost': '$1.11', Purchases: '3', Sales: '$22.22', ACOS: '5.00%' })
})

test('placement rows carry impressions and clicks; a dash is null', () => {
  const rows = parsePlacementRows(sample('ads-bid-adjustments.txt'))
  assert.deepEqual(rows.map(r => [r.impressions, r.clicks, r.cost, r.purchases]), [[100, 4, '$0.40', '1'], [2000, 5, '$0.50', null], [300, null, null, null]])
  assert.ok(rows.every(r => r.strategy === 'Dynamic bidding (down only)'))
})
