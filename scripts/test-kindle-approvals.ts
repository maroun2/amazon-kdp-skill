/** Offline proof that every Kindle write needs an approval. See scripts/lib/commandProof.ts. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { button, closeAll, sessionDir, shell } from './lib/kdpFixture.js'
import { approvedRun, assertUnknown, proves, run, type Setup } from './lib/commandProof.js'

const { approveRequest, listApprovals } = await import('../server/src/approvals.js')
const kindleContent = (await import('./kindle/kindle-content.js')).command
const kindlePricing = (await import('./kindle/kindle-pricing.js')).command
const kindlePublish = (await import('./kindle/kindle-publish.js')).command
const kindlePreview = (await import('./kindle/kindle-preview.js')).command
const { identifyFile, recordUploadedFile } = await import('../server/src/uploadLedger.js')

after(closeAll)

const KINDLE = 'KINDLETITLE1'
const market = (value: string) => `<table><tr><td>US <input name="data[digital][channels][amazon][US][price_vat_inclusive]" value="${value}"></td></tr></table>`
const kindlePricingPage = (price: string, buttons: string) => shell(`
  <input type="checkbox" name="data[is_select]-check">
  <input type="radio" name="data[digital][royalty_rate]-radio" value="70_PERCENT" checked>
  <select name="data[digital][home_marketplace]"><option value="US" selected>US</option></select>
  <label><input type="checkbox" name="data[digital][territory_rights][US]" checked>US</label>
  ${market(price)}${buttons}`)
const kindleContentPage = (file: string, drm: string) => shell(`
  <div>Manuscript</div><p id="state">${file ? `Manuscript "${file}" uploaded successfully` : 'No file yet'}</p>
  <input type="file" id="data-assets-interior-file-upload-AjaxInput" accept=".epub"
    onchange="send('upload-manuscript-'+this.files[0].name).then(()=>{document.getElementById('state').textContent='uploaded successfully'})">
  <button id="digital-preview-announce" onclick="send('launch-previewer')">Launch Previewer</button>
  <div>Digital Rights Management</div>
  <input type="radio" name="data[is_drm]-radio" value="true" ${drm === 'on' ? 'checked' : ''}>
  <input type="radio" name="data[is_drm]-radio" value="false" ${drm === 'off' ? 'checked' : ''}>
  <div>Kindle eBook Cover</div><div>AI-Generated Content</div>
  ${button('save', 'Save as Draft', 'save-content')}`)
const kindleShelf = (status = 'Draft') => shell(`<table><tr id="${KINDLE}"><td><div><span>Kindle eBook</span> <b>${status}</b></div></td>
  <td><a href="https://kdp.amazon.com/en_US/title-setup/kindle/${KINDLE}/details">Edit</a> ${'Fixture Book by A. Sample '.repeat(6)}</td></tr></table>`)
const kindleDetails = (keyword = 'first keyword') => shell(`<input name="data[title]" value="Fixture Book"><input name="data[keywords][0]" value="${keyword}">`)
const publishKindle = button('publish', 'Publish Your Kindle eBook', 'publish')
const pricing = (US: string) => ({ kdpSelect: false, royalty: '70', prices: { US } })

describe('Kindle commands', { concurrency: 3 }, () => {
  test('kindle:pricing', async () => {
    const setup = (): Setup => {
      let price = '6.66'
      return {
        pages: { '/pricing': () => kindlePricingPage(price, button('save', 'Save as Draft', 'save-pricing') + publishKindle) },
        onSend: (_name, body) => { price = body['data[digital][channels][amazon][US][price_vat_inclusive]'] },
      }
    }
    await proves(kindlePricing, { titleId: KINDLE, pricing: pricing('7.77') }, setup, ['save-pricing'],
      { other: { titleId: KINDLE, pricing: pricing('8.88') }, shows: /US price 6\.66 -> 7\.77/ })
  })

  test('kindle:pricing stops when the save button would publish, and keeps the approval', async () => {
    const setup = (): Setup => ({ pages: { '/pricing': kindlePricingPage('6.66', button('save', 'Save and Publish', 'publish')) } })
    const spec = { titleId: KINDLE, pricing: pricing('3.49') }
    const dry = await run(kindlePricing, spec, false, setup())
    await approveRequest(dry.report.approval!.code)
    const live = await run(kindlePricing, spec, true, setup())
    assert.equal(live.error?.code, 'write_blocked')
    assert.match(live.error.message, /Button reads "Save and Publish"/)
    assert.deepEqual(live.writes, [])
    assert.equal((await listApprovals()).find((r) => r.code === dry.report.approval!.code)?.usedAt, null)
  })

  test('kindle:content', async () => {
    const file = path.join(sessionDir, 'book.epub')
    const other = path.join(sessionDir, 'other', 'book.epub')
    await fs.writeFile(file, 'v1')
    await fs.mkdir(path.dirname(other))
    await fs.writeFile(other, 'v2')
    const setup = (): Setup => {
      let saved = false
      let uploaded = ''
      return {
        pages: { '/content': () => kindleContentPage(saved ? uploaded : '', saved ? 'off' : ''), '/bookshelf': kindleShelf() },
        onSend: (name) => { if (name.startsWith('upload-')) uploaded = name.replace('upload-manuscript-', ''); if (name === 'save-content') saved = true },
      }
    }
    await proves(kindleContent, { titleId: KINDLE, manuscript: file, drm: false }, setup, [`upload-manuscript-${(await identifyFile(file)).file}`, 'save-content'],
      { other: { titleId: KINDLE, manuscript: other, drm: false }, shows: /manuscript\.sha256: [0-9a-f]{64}\n\s+drm: off/ })
  })

  test('kindle:content: a manuscript name that KDP does not show, or shows differently, proves nothing', async () => {
    for (const [i, shown] of ['', 'fake.epub'].entries()) {
      const file = path.join(sessionDir, `quite-a-fake${i}.epub`)
      await fs.writeFile(file, `content ${i}`)
      let saved = false
      const live = await approvedRun(kindleContent, { titleId: KINDLE, manuscript: file, drm: false }, {
        pages: { '/content': () => kindleContentPage(saved ? shown : '', saved ? 'off' : ''), '/bookshelf': kindleShelf() },
        onSend: (name) => { if (name === 'save-content') saved = true },
      })
      assertUnknown(live, [`upload-manuscript-${(await identifyFile(file)).file}`, 'save-content'])
    }
  })

  test('kindle:pricing: a save that KDP does not keep is an unknown outcome', async () => {
    const setup: Setup = { pages: { '/pricing': kindlePricingPage('6.66', button('save', 'Save as Draft', 'save-pricing')) } }
    assertUnknown(await approvedRun(kindlePricing, { titleId: KINDLE, pricing: pricing('3.33') }, setup), ['save-pricing'])
  })

  test('another title whose id only contains the wanted one is refused', async () => {
    const other = `${kindlePricingPage('6.66', '')}<script>history.replaceState(null, '', location.pathname.replace('${KINDLE}', '${KINDLE}2'))</script>`
    const { error } = await run(kindlePricing, { titleId: KINDLE, pricing: pricing('3.34') }, false, { pages: { '/pricing': other } })
    assert.equal(error?.code, 'title_not_found')
    const shelf = kindleShelf('Live').replaceAll(KINDLE, `${KINDLE}2`)
    const publish = await run(kindlePublish, { titleId: KINDLE, drm: true, pricing: pricing('4.44') }, false, { pages: { ...publishPages('4.44').pages, '/bookshelf': shelf } })
    assert.match(publish.error?.message ?? '', /not (?:found )?on the Bookshelf/)
  })

  test('kindle:preview: launching the previewer needs --confirm, a plain run only reads', async () => {
    const { error, writes } = await run(kindlePreview, { titleId: KINDLE }, false, { pages: { '/content': kindleContentPage('live.epub', 'on') } })
    assert.equal(error, undefined, String(error?.stack))
    assert.deepEqual(writes, [])
    assert.equal(kindlePreview.kind, 'write')
    assert.equal('access' in kindlePreview, false, 'no command asks for draft access by itself')
  })

  /** One Kindle draft. Publishing changes its status unless `stuck`. */
  function publishPages(price: string, { keyword = 'first keyword', stuck = false, reopened = price, file = 'live.epub' } = {}): Setup {
    let status = 'Draft'
    let opened = 0
    return {
      pages: {
        '/details': kindleDetails(keyword), '/content': kindleContentPage(file, 'on'), '/bookshelf': () => kindleShelf(status),
        '/pricing': () => kindlePricingPage(opened++ ? reopened : price, button('save', 'Save as Draft', 'save-pricing') + publishKindle),
      },
      onSend: (name) => { if (name === 'publish' && !stuck) status = 'In review' },
    }
  }

  test('kindle:publish', async () => {
    const spec = { titleId: KINDLE, drm: true, pricing: pricing('7.77') }
    const live = await proves(kindlePublish, spec, () => publishPages('7.77'), ['publish'], { shows: /publish KINDLETITLE1 \(kindle\)[\s\S]*pricing\.prices\.US: 7\.77/ })
    assert.match(String(live.result.bookshelfStatus), /in review/i)
    assert.equal((await run(kindlePublish, spec, true, publishPages('7.77'))).error?.code, 'already_done')
  })

  test('kindle:publish: the approval shows the saved draft, and gaps as "not checked"', async () => {
    const spec = { titleId: KINDLE, drm: true, pricing: pricing('5.11') }
    const dry = await run(kindlePublish, spec, false, publishPages('5.11'))
    const { summary } = dry.report.approval!
    assert.match(summary, /details\.title: Fixture Book/)
    assert.match(summary, /first keyword/)
    assert.match(summary, /live\.epub/)
    assert.match(summary, /sha256: not checked/)
    assert.match(summary, /release[^\n]*: not checked/)
    assert.match(summary, /pricing\.prices\.UK: not checked/)
    await recordUploadedFile(KINDLE, 'kindle', 'interior', { file: 'known.epub', sha256: 'a'.repeat(64) })
    const known = await run(kindlePublish, spec, false, publishPages('5.11', { file: 'known.epub' }))
    assert.match(known.report.approval!.summary, /sha256: a{64}/)
  })

  test('kindle:publish: a draft or price that changed since the approval stops it', async () => {
    const spec = { titleId: KINDLE, drm: true, pricing: pricing('5.22') }
    const changed = await approvedRun(kindlePublish, spec, publishPages('5.22'), publishPages('5.22', { keyword: 'other keyword' }))
    assert.equal(changed.error?.code, 'approval_required')
    assert.deepEqual(changed.writes, [])
    let reads = 0
    const setup = publishPages('5.22')
    setup.pages['/details'] = () => kindleDetails(reads++ ? 'swapped keyword' : 'first keyword')
    const late = await run(kindlePublish, spec, true, setup)
    assert.match(late.error?.message ?? '', /changed since it was read \(keywords/)
    assert.deepEqual(late.writes, [])

    // The page shows another price when it is opened again: what is sent must be what was checked.
    const reopened = publishPages('5.22', { reopened: '0.99' })
    const send = reopened.onSend!
    const prices: string[] = []
    reopened.onSend = (name, body) => { prices.push(body['data[digital][channels][amazon][US][price_vat_inclusive]']); send(name, body) }
    await run(kindlePublish, spec, true, reopened)
    assert.ok(prices.every((price) => price === '5.22'), `sent ${prices}`)
  })

  test('kindle:publish: a price that changes during the click never leaves the browser', async () => {
    const spec = { titleId: KINDLE, drm: true, pricing: pricing('5.44') }
    const setup = publishPages('5.44')
    const page = setup.pages['/pricing'] as string | (() => string)
    setup.pages['/pricing'] = () => `${typeof page === 'string' ? page : page()}<script>
      addEventListener('mousedown', () => { document.querySelector('[name*="[US][price"]').value = '19.99' }, true)</script>`
    const live = await approvedRun(kindlePublish, spec, setup)
    assert.deepEqual(live.writes, [])
    assert.match(live.error?.message ?? '', /prices\.US 19\.99, approved is 5\.44/)
  })

  test('kindle:publish: no change on the Bookshelf is an unknown outcome', async () => {
    const spec = { titleId: KINDLE, drm: true, pricing: pricing('5.33') }
    assertUnknown(await approvedRun(kindlePublish, spec, publishPages('5.33', { stuck: true })), ['publish'])
    assert.equal((await run(kindlePublish, spec, true, publishPages('5.33'))).error?.code, 'already_done', 'never pressed again')
  })
})
