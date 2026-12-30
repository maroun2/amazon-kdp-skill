/** Offline tests for the spec-driven Amazon commands: safety gates, spec validation, parsers. No browser. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CmdError, classifyRequest, decideMode, failure, makeCommitter, parseFlags, recoveryStatus } from './lib/command.js'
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

test('commit gate: refuses in a dry run, claims once-key before the click, never twice', async () => {
  process.env.KDP_ONCE_DIR = tmp
  const clicks: string[] = []
  const dry = makeCommitter('t', true, [], () => {})
  await assert.rejects(dry.commitAction('Launch', async () => { clicks.push('x') }), /dry run/)
  assert.equal(clicks.length, 0)
  const committed: string[] = []
  const live = makeCommitter('t', false, committed, () => {})
  await live.commitAction('Publish', async () => { clicks.push('publish') }, { once: 'kindle-publish:T1' })
  assert.deepEqual(clicks, ['publish'])
  assert.ok(await onceStatus('kindle-publish:T1'))
  await assert.rejects(live.commitAction('Publish', async () => { clicks.push('again') }, { once: 'kindle-publish:T1' }), /already clicked/)
  await assert.rejects(claimOnce('kindle-publish:T1', 'other'), (e: { code?: string }) => e.code === 'already_done')
  assert.deepEqual(clicks, ['publish'])
  assert.deepEqual(committed, ['Publish'])
})

test('after a click an outside error is outcome_unknown, never "not done"', () => {
  const auth = Object.assign(new Error('Session expired.'), { code: 'auth_required' })
  assert.equal(failure(auth, []).code, 'auth_required')
  assert.equal(failure(auth, ['Publish']).code, 'outcome_unknown')
  assert.match(failure(new Error('Timeout'), ['Publish']).error, /Pressed: Publish.*do not run this again/)
  assert.equal(failure(new CmdError('readback_mismatch', 'x'), ['Save']).code, 'readback_mismatch')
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
  assert.equal(afterLabel('Content Type\nEMC\nStatus\nApproved\nApplied ASINs\n1\nSubmitted On\n11/28/2026', 'Applied ASINs', /^\d+$/), '1')
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x02, 0x58, 0x03, 0xca, 3, 0, 0, 0])
  assert.deepEqual(imageSize(jpeg), { width: 970, height: 600, type: 'jpeg' })
})

test('Ads spec: only automatic, standard ad, down-only; allBids expands to all four groups', () => {
  const base = { asin: 'B0EXAMPLE1', campaignName: 'auto example', dailyBudget: '10.15', defaultBid: 0.3, placements: { topOfSearch: 10 } }
  const s = validateSpAuto(base)
  assert.equal(s.defaultBid, '0.30'); assert.equal(s.adGroupName, 'auto example'); assert.deepEqual(s.placements, { topOfSearch: 10, restOfSearch: 0, productPages: 0 })
  assert.throws(() => validateSpAuto({ ...base, adFormat: 'custom' }), /standard/)
  assert.throws(() => validateSpAuto({ ...base, biddingStrategy: 'up_and_down' }), /down_only/)
  assert.throws(() => validateSpAuto({ ...base, placements: { topOfSearch: 1000 } }), /0-900/)
  const b = validateBids({ campaignId: 'A00000000000EXAMPLE', allBids: '0.40', expectCurrent: { allBids: '0.30' } })
  assert.equal(b.defaultBid, '0.40'); assert.deepEqual(Object.values(b.groups), ['0.40', '0.40', '0.40', '0.40'])
  assert.equal(b.expectCurrent.groups['Close match'], '0.30')
  assert.throws(() => validateBids({ campaignId: 'A00000000000EXAMPLE' }), /Nothing to change/)
  assert.throws(() => validateBids({ campaignId: 'A00000000000EXAMPLE', targetingGroups: { exact: '0.5' } }), /Unknown targeting group/)
})

test('Ads parsers: campaign header, metrics, placements from Bid adjustments text', () => {
  const text = 'All Campaigns\nCampaign:auto example\nStatus:Delivering\nType:Sponsored Products - Automatic targeting\nCountry:United States\nSchedule:Nov 28, 2026 - No end date\nBudget:$10.15 Daily\nAd groups\nBid adjustments\nDate range\n\nNov 23 - Nov 29, 2026\n\nClicks\n0\nView details\nPurchases\n0\nView details\nPurchase rate\n0%\nView details\nSales\n$0.00\nView details\nCPC\n-\nView details\nTotal cost\n$0.00\n'
  const h = parseCampaignHeader(text)
  assert.equal(h.name, 'auto example'); assert.equal(h.status, 'Delivering'); assert.equal(h.dailyBudget, '10.15'); assert.equal(h.targeting, 'automatic'); assert.equal(h.country, 'United States')
  assert.deepEqual(h.schedule, { start: 'Nov 28, 2026', end: 'No end date' }); assert.equal(h.reportingRange, 'Nov 23 - Nov 29, 2026')
  assert.deepEqual(parseMetrics(text), { Clicks: '0', 'Total cost': '$0.00', CPC: null, Purchases: '0', 'Purchase rate': '0%', Sales: '$0.00' })
  assert.equal(uniqueNameAnswer([{ status: 200, body: '{"isUnique":false}' }]), false)
  assert.equal(uniqueNameAnswer([{ status: 200, body: '{"isUnique":false}' }, { status: 200, body: '{"isUnique":true}' }]), true)
  assert.equal(uniqueNameAnswer([]), null)
  assert.deepEqual(parsePlacementsText('Placements\nTop of search (first page)\n10%\nRest of search\n0%\nProduct pages\n0%'), { topOfSearch: 10, restOfSearch: 0, productPages: 0 })
})

test('Kindle spec and pricing diff', () => {
  assert.throws(() => validateKindle({ titleId: 'EXAMPLE0001', pricing: { kdpSelect: true, royalty: '70', prices: { US: '4.99' } } }), /KDP Select/)
  assert.throws(() => validateKindle({ titleId: 'EXAMPLE0001', pricing: { kdpSelect: false, royalty: '70', prices: { CA: '6.99' } } }), /primary marketplace US/)
  assert.throws(() => validateKindle({ titleId: 'EXAMPLE0001', preview: { maxPages: 5000 } }), /1-1500/)
  const s = validateKindle({ titleId: 'EXAMPLE0001', drm: false, pricing: { kdpSelect: false, royalty: '70', prices: { US: '4.99' } } })
  assert.equal(s.preview.device, 'Phone'); assert.equal(s.drm, false); assert.equal(s.republish, false)
  assert.equal(validateKindle({ titleId: 'EXAMPLE0001', republish: true }).republish, true)
  const state = { kdpSelect: false, royalty: '70_PERCENT', marketplace: 'US', territoriesAll: true, territoryCount: 245, rows: [{ market: 'US', price: '4.99', row: '' }], fileSize: '', publishButton: true, alerts: [] } as PricingState
  assert.deepEqual(pricingDiff(state, s.pricing!), [])
  assert.deepEqual(pricingDiff({ ...state, royalty: '35_PERCENT', rows: [{ market: 'US', price: '2.99', row: '' }] }, s.pricing!), ['royalty 35_PERCENT -> 70_PERCENT', 'US price 2.99 -> 4.99'])
})

const raw = (o: Partial<RawListing>): RawListing => ({
  http: 200, url: 'https://www.amazon.com/dp/B0EXAMPLE1', text: '', productTitle: 'Example Book: A Long Subtitle, With Commas',
  productSubtitle: null, byline: 'by Jane Example (Author), John Sample (Illustrator)  Format: Kindle Edition', prices: [' ', '$16.99'],
  swatches: [{ text: 'Kindle\n\n$4.99\nAvailable instantly', selected: true }, { text: 'Paperback\n\n$16.99', selected: false }],
  ratingsText: null, ratingTitle: null, aplus: { present: true, images: 5, text: 'From the Publisher' },
  addToCart: false, buyNow: false, oneClick: true, availability: null, deliverTo: 'Deliver to New York 10001', ...o })

test('listing: title split, authors, linked formats, selected price, logged-out reviews, A+', () => {
  assert.deepEqual(splitTitle('A: B: C'), { title: 'A', subtitle: 'B: C' })
  assert.deepEqual(parseAuthors('by Jane Example (Author), John Sample (Illustrator)'), ['Jane Example (Author)', 'John Sample (Illustrator)'])
  const r = interpretListing('B0EXAMPLE1', raw({ text: 'Sign in to see customer reviews.' }), '10001', { title: 'Example Book', author: 'Jane Example', prices: { B0EXAMPLE1: '4.99' } }) as Record<string, unknown>
  assert.equal(r.price, '$4.99'); assert.equal(r.format, 'Kindle Edition'); assert.equal(r.linkedFormats, true)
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
  const walk = (d: string) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.(ts|json|md|txt|html)$/.test(f)) files.push(p) } }
  for (const d of ['ads', 'print', 'fixtures', 'kindle', 'aplus', 'listing', 'lib']) walk(path.join(here, d))
  walk(path.join(here, '..', 'examples', 'specs'))
  files.push(path.join(here, '..', 'docs', 'COMMANDS.md'))
  const bad: string[] = []
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8')
    for (const m of t.matchAll(/\bB0[A-Z0-9]{8}\b|\bENTITY[A-Z0-9]{8,}\b|\bA0[0-9A-Z]{15,}\b|\/mnt\/|\/home\/[a-z]/g))
      if (!/EXAMPLE|B0EXAMPLE|B0XXXXXXXX/.test(m[0])) bad.push(`${path.relative(here, f)}: ${m[0]}`)
    for (const m of t.matchAll(/"titleId":\s*"([^"…]+)"|[\w.+-]+@[\w-]+\.[a-z]{2,}/g))
      if (!/EXAMPLE|XXXX|example\./.test(m[0])) bad.push(`${path.relative(here, f)}: ${m[0]}`)
  }
  assert.deepEqual(bad, [])
})
