/** Offline proof that every Amazon Ads write needs an approval. See scripts/lib/commandProof.ts. */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { closeAll, shell } from './lib/kdpFixture.js'
import { approvedRun, assertUnknown, proves, run, type Setup } from './lib/commandProof.js'

const { approveRequest } = await import('../server/src/approvals.js')
const adsDraft = (await import('./ads/ads-sp-auto-draft.js')).command
const adsLaunch = (await import('./ads/ads-sp-auto-launch.js')).command
const adsBids = (await import('./ads/ads-set-bids.js')).command
const adsStatus = (await import('./ads/ads-status.js')).command

after(closeAll)

const ENTITY = 'ENTITYEXAMPLE1'
const field = (label: string, value: string) => `<div><span>${label}</span> <input value="${value}"></div>`
const adsForm = (draft = '') => shell(`<h1>Sponsored Products</h1>
  <label><input type="radio" name="adFormatType" value="STANDARD_AD" checked>Standard ad</label>
  <input placeholder="Search by book title or ASIN"><p>1 products</p><p>ASIN: B0EXAMPLE1</p>
  <label><input type="radio" name="targetingType" value="AUTO" checked>Automatic targeting</label>
  <label><input type="radio" name="automaticTargetingType" value="DEFAULT" checked>Set default bid</label>
  ${field('Default bid', draft ? '0.61' : '')}
  <label><input type="radio" name="biddingStrategy" value="legacy" checked>Dynamic bids - down only</label>
  <input type="radio" name="bid-adjustments-shopper-cohort-bidding" value="NONE" checked>
  ${field('Top of search (first page)', draft ? '15' : '')}${field('Rest of search', draft ? '0' : '')}${field('Product pages', draft ? '0' : '')}
  <div><span>Campaign name</span> <input value="${draft}" onchange="fetch('/cb/create/duplicate-name',{method:'POST',body:'{}'})"></div>
  ${field('Ad group name', '')}${field('Daily budget', draft ? '12.00' : '')}${field('End', 'No end date')}<p>Choose a portfolio</p>
  <button id="sspa_sp_save_as_draft" onclick="send('ads-draft').then(()=>{location.href='/cm/draft-saved'})">Save as draft</button>
  <button id="sspa_sp_createCampaign" onclick="send('ads-launch').then(()=>{location.href='/cm/done'})">Launch campaign</button>`)
const campaign = (name: string, over = {}) => ({
  entityId: ENTITY, asin: 'B0EXAMPLE1', campaignName: name, dailyBudget: '12.00', defaultBid: '0.61', placements: { topOfSearch: 15 }, ...over,
})
const CAMPAIGN = 'A0EXAMPLE000000000001'
const GROUP = 'A0EXAMPLE000000000002'
const DRAFT_ID = 'A0EXAMPLE000000000003'
type Shown = { name?: string; budget?: string; bid?: string; asin?: string }
const adGroupPages = ({ bid = '0.61', asin = 'B0EXAMPLE1' }: Shown = {}): Setup['pages'] => ({
  [`/${GROUP}/settings`]: shell(`<div>Status:Delivering</div><div>Default bid</div><input name="normal" value="${bid}">`),
  [`/${GROUP}/targeting`]: shell(`<div>Close match <button>$${bid}</button></div>`), [`/${GROUP}/ads`]: shell(`<p>${asin}</p><p>Delivering</p>`),
})
const campaignPage = (name: string, budget: string) => shell(`<div>Campaign:${name}</div><div>Status:Delivering</div>
  <div>Type:Sponsored Products - Automatic targeting</div><div>Budget:$${budget} Daily</div><div>Total: 1</div>
  <a data-e2e-id="x-cell-adGroupName:link" href="/cm/sp/campaigns/${CAMPAIGN}/ad-groups/${GROUP}">group</a>
  <button>Bid adjustments</button><div>Top of search (first page) 15%</div><div>Rest of search 0%</div><div>Product pages 0%</div>`)
/** Where the page goes after a draft save and after a launch, and what the account then shows. */
const adsSetup = (name: string, { draftUrl = `/cb/sp/drafts/${DRAFT_ID}`, launchedUrl = `/cm/sp/campaigns/${CAMPAIGN}`, shown = {} as Shown } = {}): Setup => {
  const go = (url: string) => shell(`<script>location.replace('${url}')</script>`)
  return {
    pages: {
      '/cb/sp': adsForm(), '/cm/draft-saved': go(draftUrl), '/cm/done': go(launchedUrl), '/cm/campaigns': shell('Campaign created'),
      [`/drafts/${DRAFT_ID}`]: adsForm(shown.name ?? name),
      [`/campaigns/${CAMPAIGN}`]: campaignPage(shown.name ?? name, shown.budget ?? '12.00'), ...adGroupPages(shown),
    },
    posts: { '/cb/create/duplicate-name': '{"isUnique":true}' },
  }
}

const spec = (to: string) => ({ entityId: ENTITY, campaignId: CAMPAIGN, adGroupId: GROUP, defaultBid: to, targetingGroups: { closeMatch: to } })

function bidsSetup(start = '0.55', keeps = true): Setup {
  const bids = { cell: start, normal: start }
  const settings = () => shell(`<div>Status:Delivering</div><div>Default bid</div><input name="normal" value="${bids.normal}"><button onclick="send('save-default')">Save</button>`)
  const targeting = () => shell(`<div style="height:30px"><span>Close match</span> <span>Delivering</span>
    <button onclick="document.getElementById('edit').hidden=false">$${bids.cell}</button> <span>$9.99</span></div>
    <div id="edit" hidden><input id="cell-bid:input" name="cell">
      <button onclick="const v=document.getElementById('cell-bid:input').value;send('save-cell').then(()=>{document.querySelector('button').textContent='$'+v})">Save</button></div>`)
  return {
    pages: {
      [`/${GROUP}/settings`]: settings, [`/${GROUP}/targeting`]: targeting, [`/${GROUP}/ads`]: shell('<p>B0EXAMPLE1</p><p>Delivering</p>'),
      [`/campaigns/${CAMPAIGN}`]: shell('<div>Status:Delivering</div><div>Total: 1</div><button>Bid adjustments</button><div>Top of search (first page) 10%</div>'),
    },
    onSend: (name, body) => { if (!keeps) return; if (name === 'save-cell') bids.cell = body.cell; if (name === 'save-default') bids.normal = body.normal },
  }
}

describe('Ads commands', { concurrency: 3 }, () => {
  test('ads:sp-auto-draft', async () => {
    await proves(adsDraft, campaign('draft one'), () => adsSetup('draft one'), ['ads-draft'], { other: campaign('draft one', { dailyBudget: '90.00' }), shows: /ads-draft B0EXAMPLE1 \(ads\)[\s\S]*dailyBudgetUsd: 12\.00/ })
  })
  test('ads:sp-auto-launch', async () => {
    const live = await proves(adsLaunch, campaign('launch one'), () => adsSetup('launch one'), ['ads-launch'], { other: campaign('launch one', { defaultBid: '4.00' }), shows: /defaultBidUsd: 0\.61/ })
    assert.deepEqual(live.committed, ['Launch campaign'])
    assert.equal((await run(adsLaunch, campaign('launch one'), true, adsSetup('launch one'))).error?.code, 'already_done')
  })
  test('ads:set-bids: one approval covers the listed cells, and lapses when a bid changed meanwhile', async () => {
    await proves(adsBids, spec('0.61'), () => bidsSetup(), ['save-cell', 'save-default'], { other: spec('0.70'), shows: /bidsUsd\.Close match: 0\.55 -> 0\.61/ })
    const dry = await run(adsBids, spec('0.66'), false, bidsSetup())
    await approveRequest(dry.report.approval!.code)
    const moved = await run(adsBids, spec('0.66'), true, bidsSetup('0.58'))
    assert.equal(moved.error?.code, 'approval_required')
    assert.deepEqual(moved.writes, [])
  })
  test('ads:sp-auto-draft: no draft id, or a draft that shows something else, is an unknown outcome', async () => {
    assertUnknown(await approvedRun(adsDraft, campaign('draft two'), adsSetup('draft two', { draftUrl: '/cm/campaigns' })), ['ads-draft'])
    assertUnknown(await approvedRun(adsDraft, campaign('draft three'), adsSetup('draft three', { shown: { name: 'another draft' } })), ['ads-draft'])
  })
  test('ads:sp-auto-launch: no campaign id, or a campaign with another budget, bid or book, is an unknown outcome', async () => {
    const cases: Array<Parameters<typeof adsSetup>[1]> = [{ launchedUrl: '/cm/campaigns' }, { shown: { budget: '120.00' } }, { shown: { bid: '6.10' } }, { shown: { asin: 'B0EXAMPLE2' } }]
    await Promise.all(cases.map(async (is, i) => {
      const name = `launch unknown ${i}`
      assertUnknown(await approvedRun(adsLaunch, campaign(name), adsSetup(name, is)), ['ads-launch'])
      assert.equal((await run(adsLaunch, campaign(name), true, adsSetup(name))).error?.code, 'already_done', 'never pressed again')
    }))
  })
  test('ads:set-bids: a bid that only the open page shows proves nothing, and the next one is not tried', async () => {
    assertUnknown(await approvedRun(adsBids, spec('0.77'), bidsSetup('0.55', false)), ['save-cell'])
  })
  test('ads:status: only listed requests pass, the rest is blocked and reported', async () => {
    const setup = bidsSetup()
    setup.pages[`/campaigns/${CAMPAIGN}`] = `${setup.pages[`/campaigns/${CAMPAIGN}`]}<script>
      for (const p of ['/cb/create/duplicate-name', '/cm/api/campaigns/query', '/cm/api/campaigns/update']) fetch(p, { method: 'POST' }).catch(() => {})</script>`
    const { error, report, writes, all } = await run(adsStatus, { entityId: ENTITY, campaignId: CAMPAIGN, adGroupIds: [GROUP] }, false, setup)
    assert.equal(error, undefined, String(error?.stack))
    assert.deepEqual(writes, [])
    assert.deepEqual([...new Set(all)], ['/cb/create/duplicate-name'])
    assert.deepEqual(report.blockedRequests, ['POST advertising.amazon.com/cm/api/campaigns/query', 'POST advertising.amazon.com/cm/api/campaigns/update'])
  })
})
