/** Offline tests for the spec-driven Amazon commands: safety gates, spec validation, parsers. No browser. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Locator, Page } from 'playwright'
import { classifyRequest, COMMAND_GATE, decideMode, makeCommitter, parseFlags, recoveryStatus } from './lib/command.js'
import { claimOnce, onceStatus } from './lib/once.js'
import { afterLabel, imageSize, validateAplus } from './aplus/aplus-lib.js'
import { parseCampaignHeader, parseMetrics, parsePlacementsText, uniqueNameAnswer, validateBids, validateSpAuto } from './ads/ads-lib.js'
import { pricingDiff, validateKindle, type PricingState } from './kindle/kindle-lib.js'
import { interpretListing, parseAuthors, splitTitle, validateListingSpec, type RawListing } from './listing/listing-lib.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdp-cmd-test-'))
const png = (w: number, h: number) => {
  const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12)
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b
}

test('flags: read refuses --confirm, write is a dry run unless --confirm, both together refused', () => {
  assert.throws(() => decideMode('read', parseFlags(['s.json', '--confirm']).flags), /not accepted/)
  assert.deepEqual(decideMode('write', parseFlags(['s.json']).flags), { dryRun: true })
  assert.deepEqual(decideMode('write', parseFlags(['s.json', '--dry-run']).flags), { dryRun: true })
  assert.deepEqual(decideMode('write', parseFlags(['--', 's.json', '--confirm']).flags), { dryRun: false })
  assert.throws(() => decideMode('write', parseFlags(['s.json', '--confirm', '--dry-run']).flags), /contradictory/)
  assert.equal(parseFlags(['s.json', '--out', '/x']).flags.out, '/x')
  assert.throws(() => parseFlags(['a.json', 'b.json']), /Unexpected/)
})

test('commit gate: refuses in a dry run and without an approval; a once-key is claimed once', async () => {
  process.env.KDP_ONCE_DIR = tmp
  const clicks: string[] = []
  const page = {} as Page
  const act = async () => { clicks.push('x') }
  const dry = makeCommitter('t', page, true, [], () => {})
  await assert.rejects(dry.commitAction('Launch', act), /dry run/)
  // --confirm alone is not enough: without an approval nothing can be committed.
  const live = makeCommitter('t', page, false, [], () => {})
  await assert.rejects(live.commitAction('Launch', act), /without authorize/)
  await assert.rejects(live.commit('Launch', {} as Locator, /launch/), /without authorize/)
  assert.equal(clicks.length, 0)
  await claimOnce('kindle-publish:T1', 't')
  assert.ok(await onceStatus('kindle-publish:T1'))
  await assert.rejects(claimOnce('kindle-publish:T1', 'other'), (e: { code?: string }) => e.code === 'already_done')
  // Claims at the same moment wait for each other; for one key exactly one wins.
  await Promise.all(['a', 'b', 'c', 'd'].map(k => claimOnce(k, 't')))
  const race = await Promise.allSettled(Array.from({ length: 5 }, () => claimOnce('same', 't')))
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
})

test('session recovery keeps only the login:remote status word, never its URL', () => {
  const out = JSON.stringify({ status: 'input_needed', service: 'ads', url: 'https://desktop.example/vnc.html#secret', expires_at: 'x' }, null, 2)
  assert.equal(recoveryStatus(out), 'input_needed')
  assert.equal(recoveryStatus('{"status":"already_connected","service":"reports"}'), 'already_connected')
  assert.equal(recoveryStatus('garbage'), null)
})

test('request audit flags save/submit on KDP and Ads hosts, ignores GET and telemetry', () => {
  assert.equal(classifyRequest('GET', 'https://kdp.amazon.com/en_US/title-setup/kindle/X/save'), null)
  assert.equal(classifyRequest('POST', 'https://kdp.amazon.com/en_US/title-setup/kindle/X/save')?.suspicious, true)
  assert.equal(classifyRequest('POST', 'https://advertising.amazon.com/a9g-api-gateway/atlas/submit')?.suspicious, true)
  assert.equal(classifyRequest('POST', 'https://advertising.amazon.com/unagi/metrics/update')?.suspicious, false)
  assert.equal(classifyRequest('POST', 'https://www.amazon.com/portal-migration/hz/glow/address-change'), null)
  assert.equal(classifyRequest('POST', 'https://advertising.amazon.com/cb/create/duplicate-name')?.suspicious, false)
  assert.equal(classifyRequest('POST', 'https://advertising.amazon.com/cb/create/campaign')?.suspicious, true)
})

test('reads and dry runs may send exactly two known requests', () => {
  const passes = (method: string, url: string) => COMMAND_GATE.readsOnly!(method, url)
  assert.equal(passes('POST', 'https://advertising.amazon.com/cb/create/duplicate-name?x=1'), true)
  assert.equal(passes('POST', 'https://advertising.amazon.com/cb/create/sp/creative-preview'), true)
  for (const [method, url] of [
    ['PUT', 'https://advertising.amazon.com/cb/create/duplicate-name'],
    ['POST', 'https://advertising.amazon.com/cb/create/duplicate-name/x'],
    ['POST', 'https://kdp.amazon.com/cb/create/duplicate-name'],
    ['POST', 'https://advertising.amazon.com.example.org/cb/create/duplicate-name'],
    ['POST', 'https://advertising.amazon.com/cm/api/campaigns/query'],
    ['POST', 'https://advertising.amazon.com/unagi/metrics'],
  ]) assert.equal(passes(method, url), false, `${method} ${url}`)
})

test('A+ spec: alt text over 100 characters is refused, image size checked', () => {
  const ok = path.join(tmp, 'm1.png'); fs.writeFileSync(ok, png(970, 600))
  const small = path.join(tmp, 'm2.png'); fs.writeFileSync(small, png(600, 300))
  const mod = (o: object) => ({ name: 'Example A+', modules: [{ image: ok, alt: 'A short alt text.', aiPeople: false, ...o }] })
  assert.equal(validateAplus(mod({})).modules[0].width, 970)
  assert.equal(validateAplus(mod({ alt: 'x'.repeat(100) })).modules[0].alt.length, 100)
  assert.throws(() => validateAplus(mod({ alt: 'x'.repeat(101) })), /101 characters.*refused/)
  assert.throws(() => validateAplus(mod({ image: small })), /600x300/)
  assert.throws(() => validateAplus(mod({ aiPeople: undefined })), /aiPeople/)
  assert.throws(() => validateAplus({ name: 'x', modules: Array(6).fill(mod({}).modules[0]) }), /1-5/)
  assert.equal(afterLabel('Content Type\nEMC\nStatus\nApproved\nApplied ASINs\n1\nSubmitted On\n1/2/2030', 'Applied ASINs', /^\d+$/), '1')
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x02, 0x58, 0x03, 0xca, 3, 0, 0, 0])
  assert.deepEqual(imageSize(jpeg), { width: 970, height: 600, type: 'jpeg' })
})

test('Ads spec: only automatic, standard ad, down-only; allBids expands to all four groups', () => {
  const base = { asin: 'B0EXAMPLE1', campaignName: 'auto example', dailyBudget: '25.00', defaultBid: 1.5, placements: { topOfSearch: 20 } }
  const s = validateSpAuto(base)
  assert.equal(s.defaultBid, '1.50'); assert.equal(s.adGroupName, 'auto example'); assert.deepEqual(s.placements, { topOfSearch: 20, restOfSearch: 0, productPages: 0 })
  assert.throws(() => validateSpAuto({ ...base, adFormat: 'custom' }), /standard/)
  assert.throws(() => validateSpAuto({ ...base, biddingStrategy: 'up_and_down' }), /down_only/)
  assert.throws(() => validateSpAuto({ ...base, placements: { topOfSearch: 1000 } }), /0-900/)
  const b = validateBids({ campaignId: 'A00000000000EXAMPLE', allBids: '2.00', expectCurrent: { allBids: '1.50' } })
  assert.equal(b.defaultBid, '2.00'); assert.deepEqual(Object.values(b.groups), ['2.00', '2.00', '2.00', '2.00'])
  assert.equal(b.expectCurrent.groups['Close match'], '1.50')
  assert.throws(() => validateBids({ campaignId: 'A00000000000EXAMPLE' }), /Nothing to change/)
  assert.throws(() => validateBids({ campaignId: 'A00000000000EXAMPLE', targetingGroups: { exact: '0.5' } }), /Unknown targeting group/)
})

test('Ads parsers: campaign header, metrics, placements from Bid adjustments text', () => {
  const text = 'All Campaigns\nCampaign:auto example\nStatus:Delivering\nType:Sponsored Products - Automatic targeting\nCountry:United States\nSchedule:Jan 2, 2030 - No end date\nBudget:$25.00 Daily\nAd groups\nBid adjustments\nDate range\n\nJan 1 - Jan 7, 2030\n\nClicks\n0\nView details\nPurchases\n0\nView details\nPurchase rate\n0%\nView details\nSales\n$0.00\nView details\nCPC\n-\nView details\nTotal cost\n$0.00\n'
  const h = parseCampaignHeader(text)
  assert.equal(h.name, 'auto example'); assert.equal(h.status, 'Delivering'); assert.equal(h.dailyBudget, '25.00'); assert.equal(h.targeting, 'automatic'); assert.equal(h.country, 'United States')
  assert.deepEqual(h.schedule, { start: 'Jan 2, 2030', end: 'No end date' }); assert.equal(h.reportingRange, 'Jan 1 - Jan 7, 2030')
  assert.deepEqual(parseMetrics(text), { Clicks: '0', 'Total cost': '$0.00', CPC: null, Purchases: '0', 'Purchase rate': '0%', Sales: '$0.00' })
  assert.equal(uniqueNameAnswer([{ status: 200, body: '{"isUnique":false}' }]), false)
  assert.equal(uniqueNameAnswer([{ status: 200, body: '{"isUnique":false}' }, { status: 200, body: '{"isUnique":true}' }]), true)
  assert.equal(uniqueNameAnswer([]), null)
  assert.deepEqual(parsePlacementsText('Placements\nTop of search (first page)\n20%\nRest of search\n0%\nProduct pages\n0%'), { topOfSearch: 20, restOfSearch: 0, productPages: 0 })
})

test('Kindle spec and pricing diff', () => {
  assert.throws(() => validateKindle({ titleId: 'EXAMPLE0001', pricing: { kdpSelect: true, royalty: '70', prices: { US: '7.77' } } }), /KDP Select/)
  assert.throws(() => validateKindle({ titleId: 'EXAMPLE0001', pricing: { kdpSelect: false, royalty: '70', prices: { CA: '6.99' } } }), /primary marketplace US/)
  assert.throws(() => validateKindle({ titleId: 'EXAMPLE0001', preview: { maxPages: 5000 } }), /1-1500/)
  const s = validateKindle({ titleId: 'EXAMPLE0001', drm: false, pricing: { kdpSelect: false, royalty: '70', prices: { US: '7.77' } } })
  assert.equal(s.preview.device, 'Phone'); assert.equal(s.drm, false); assert.equal(s.republish, false)
  assert.equal(validateKindle({ titleId: 'EXAMPLE0001', republish: true }).republish, true)
  const state = { kdpSelect: false, royalty: '70_PERCENT', marketplace: 'US', territoriesAll: true, territoryCount: 3, rows: [{ market: 'US', price: '7.77', row: '' }], fileSize: '', publishButton: true, alerts: [] } as PricingState
  assert.deepEqual(pricingDiff(state, s.pricing!), [])
  assert.deepEqual(pricingDiff({ ...state, royalty: '35_PERCENT', rows: [{ market: 'US', price: '6.66', row: '' }] }, s.pricing!), ['royalty 35_PERCENT -> 70_PERCENT', 'US price 6.66 -> 7.77'])
})

const raw = (o: Partial<RawListing>): RawListing => ({
  http: 200, url: 'https://www.amazon.com/dp/B0EXAMPLE1', text: '', productTitle: 'Example Book: A Long Subtitle, With Commas',
  productSubtitle: null, byline: 'by Jane Example (Author), John Sample (Illustrator)  Format: Kindle Edition', prices: [' ', '$19.99'],
  swatches: [{ text: 'Kindle\n\n$7.77\nAvailable instantly', selected: true }, { text: 'Paperback\n\n$19.99', selected: false }],
  ratingsText: null, ratingTitle: null, aplus: { present: true, images: 5, text: 'From the Publisher' },
  addToCart: false, buyNow: false, oneClick: true, availability: null, deliverTo: 'Deliver to New York 10001', ...o })

test('listing: title split, authors, linked formats, selected price, logged-out reviews, A+', () => {
  assert.deepEqual(splitTitle('A: B: C'), { title: 'A', subtitle: 'B: C' })
  assert.deepEqual(parseAuthors('by Jane Example (Author), John Sample (Illustrator)'), ['Jane Example (Author)', 'John Sample (Illustrator)'])
  const r = interpretListing('B0EXAMPLE1', raw({ text: 'Sign in to see customer reviews.' }), '10001', { title: 'Example Book', author: 'Jane Example', prices: { B0EXAMPLE1: '7.77' } }) as Record<string, unknown>
  assert.equal(r.price, '$7.77'); assert.equal(r.format, 'Kindle Edition'); assert.equal(r.linkedFormats, true)
  assert.equal(r.reviewsSection, 'hidden_logged_out'); assert.equal(r.ratings, 'not_shown')
  assert.deepEqual(r.aplus, { shown: true, images: 5, heading: 'From the Publisher' })
  assert.equal(r.zipApplied, true); assert.equal(r.orderable, true)
  assert.deepEqual(r.checks, { title: true, author: true, price: true })
  const rated = interpretListing('B0EXAMPLE1', raw({ ratingsText: '1,204 ratings', ratingTitle: '4.6 out of 5 stars' }), '', {}) as Record<string, unknown>
  assert.equal(rated.ratings, 1204); assert.equal(rated.rating, 4.6); assert.equal(rated.reviewsSection, 'shown')
  const blocked = interpretListing('B0EXAMPLE1', raw({ productTitle: null, text: 'Enter the characters you see below' }), '10001', {}) as Record<string, unknown>
  assert.equal(blocked.status, 'blocked'); assert.equal(blocked.orderable, undefined)
  const ship = interpretListing('B0EXAMPLE1', raw({ addToCart: true, text: 'This item cannot be shipped to your selected delivery location.' }), '', {}) as Record<string, unknown>
  assert.equal(ship.orderable, false)
  assert.throws(() => validateListingSpec({ asins: ['nope'] }), /Invalid ASIN/)
})

test('command sources hold no book ids, account ids or machine paths', () => {
  const files: string[] = []
  const walk = (d: string) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.(ts|json|md)$/.test(f)) files.push(p) } }
  for (const d of ['ads', 'kindle', 'aplus', 'listing', 'lib']) walk(path.join(here, d))
  walk(path.join(here, '..', 'examples', 'specs'))
  files.push(path.join(here, '..', 'docs', 'COMMANDS.md'))
  const bad: string[] = []
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8')
    for (const m of t.matchAll(/\bB0[A-Z0-9]{8}\b|\bENTITY[A-Z0-9]{8,}\b|\bA0[0-9A-Z]{15,}\b|\/mnt\/|\/home\/[a-z]/g))
      if (!/EXAMPLE/.test(m[0])) bad.push(`${path.relative(here, f)}: ${m[0]}`)
  }
  assert.deepEqual(bad, [])
})
