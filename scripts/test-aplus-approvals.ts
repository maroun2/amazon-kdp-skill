/** Offline proof that every A+ content write needs an approval. See scripts/lib/commandProof.ts. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { closeAll, sessionDir, shell } from './lib/kdpFixture.js'
import { approvedRun, assertUnknown, proves, run, type Setup } from './lib/commandProof.js'

const { approveRequest } = await import('../server/src/approvals.js')
const aplusDraft = (await import('./aplus/aplus-draft.js')).command
const aplusSubmit = (await import('./aplus/aplus-submit.js')).command

after(closeAll)

const png = Buffer.alloc(33)
png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(970, 16); png.writeUInt32BE(600, 20)
type Project = { name: string; id: string; status: string }
const aplusManager = (projects: Project[]) => shell(`
  <button onclick="document.getElementById('a').hidden=false">Start creating A+ content</button>
  <div id="a" hidden><button onclick="document.getElementById('editor').hidden=false">Create Basic A+</button></div>
  ${projects.map((p) => `<div style="height:30px"><a href="/aplus/content/${p.id}/view">${p.name}</a> <span>1/2/2026</span> <span>${p.status}</span></div>`).join('')}
  <div id="editor" hidden><label>Content name <input name="name"></label>
    <button onclick="document.getElementById('types').hidden=false">Add Module</button>
    <div id="types" hidden><button onclick="document.getElementById('m').hidden=false">Standard Image Header With Text</button></div>
    <div id="m" hidden><button onclick="document.getElementById('pick').hidden=false">Click to add image</button></div>
    <div id="pick" hidden><button onclick="document.getElementById('up').hidden=false">click to select</button>
      <div id="up" hidden><button onclick="document.getElementById('file').click()">Upload image</button>
        <input type="file" id="file" style="display:none" onchange="send('upload-image').then(()=>{document.getElementById('details').hidden=false})"></div></div>
    <div id="details" hidden><p>Creative Assets : details</p>
      <input placeholder="Describe image for customers using screen reader applications.">
      <label><input type="checkbox">AI-generated people</label><button>Delete</button> <button>Add</button></div>
    <button>Preview</button> <button disabled>Mobile</button> <button>Editor</button>
    <button onclick="send('save-aplus')">Save as draft</button></div>`)
/** An image wide enough to count as a module, drawn here so that nothing is fetched. */
const picture = (alt: string) => `<img alt="${alt}" width="970" src="data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="970" height="600"><text>${alt}</text></svg>`)}">`
const aplusProject = (alts: string[], status = 'Draft') => shell(`<div>Status</div><div>${status}</div>${alts.map(picture).join('')}<button onclick="document.getElementById('asins').hidden=false">Edit</button>
  <div id="asins" hidden><button>Next: Apply ASINs</button><input type="text" aria-label="Search for ASINs">
    <p>B0EXAMPLE1 Example Book</p><p>Eligible</p><p>B0EXAMPLE1</p><input type="checkbox">
    <button onclick="send('apply-asin').then(()=>{document.getElementById('list').textContent='Applied ASINs (1) B0EXAMPLE1'})">Apply content</button>
    <p id="list">Applied ASINs (0)</p>
    <button>Next: Review &amp; submit</button>
    <button onclick="document.getElementById('dialog').hidden=false">Submit for approval</button></div>
  <div id="dialog" hidden style="position:fixed;top:10px;left:10px;background:#fff"><p>You are submitting your content to Amazon for review</p>
    <button>Cancel</button> <button onclick="send('submit-aplus')">Submit for approval</button></div>`)

/** Content manager with one draft. A submit changes its status unless `stuck`. */
function account({ name = 'Fixture A+', id = 'EXAMPLEPROJECT01', alts = ['First picture'], stuck = false, twice = false } = {}): Setup {
  const project = { name, id, status: 'Draft' }
  return {
    pages: {
      '/aplus/content-manager': () => aplusManager(twice ? [project, { ...project, id: 'EXAMPLEPROJECT99' }] : [project]),
      [`/${id}/view`]: () => aplusProject(alts, project.status),
    },
    onSend: (name) => { if (name === 'submit-aplus' && !stuck) project.status = 'Submitted' },
  }
}

describe('A+ commands', { concurrency: 2 }, () => {
  const image = path.join(sessionDir, 'module.png')
  const project = (name: string, alt: string) => ({ name, modules: [{ image, alt, aiPeople: true }] })
  const drafting = (name: string, saved: { alts: string[] } | null) => (): Setup => {
    const projects: Project[] = []
    return {
      pages: { '/aplus/content-manager': () => aplusManager(projects), '/EXAMPLEPROJECT02/view': () => aplusProject(saved?.alts ?? []) },
      onSend: (sent) => { if (sent === 'save-aplus' && saved) projects.push({ name, id: 'EXAMPLEPROJECT02', status: 'Draft' }) },
    }
  }

  test('aplus:draft', async () => {
    await fs.writeFile(image, png)
    await proves(aplusDraft, project('Fixture A+', 'A short text.'), drafting('Fixture A+', { alts: ['A short text.'] }), ['upload-image', 'save-aplus'],
      { other: project('Fixture A+', 'Another text.'), shows: /module1\.alt: A short text\./ })
  })
  test('aplus:draft: a project that is missing or lacks its pictures afterwards is an unknown outcome', async () => {
    await fs.writeFile(image, png)
    for (const [i, saved] of [null, { alts: [] }, { alts: ['Wrong text.'] }].entries()) {
      assertUnknown(await approvedRun(aplusDraft, project(`Lost A+ ${i}`, 'A text.'), drafting(`Lost A+ ${i}`, saved)()), ['upload-image', 'save-aplus'])
    }
  })
  const submit = { name: 'Fixture A+', asin: 'B0EXAMPLE1' }
  test('aplus:submit: the first click that opens the dialog is covered too', async () => {
    const live = await proves(aplusSubmit, submit, () => account(), ['apply-asin', 'submit-aplus'], { shows: /aplus-submit B0EXAMPLE1 \(aplus\)[\s\S]*Fixture A\+/ })
    assert.equal(live.committed.length, 3)
    assert.equal(live.result.status, 'Submitted')
  })
  test('aplus:submit: the approval holds for one project id and its content, not for a name', async () => {
    const name = 'Bound A+'
    const spec = { name, asin: 'B0EXAMPLE1' }
    const dry = await run(aplusSubmit, spec, false, account({ name, id: 'EXAMPLEPROJECT03' }))
    assert.equal(dry.error, undefined, String(dry.error?.stack))
    assert.match(dry.report.approval!.summary, /EXAMPLEPROJECT03/)
    assert.match(dry.report.approval!.summary, /First picture/)
    await approveRequest(dry.report.approval!.code)
    for (const other of [account({ name, id: 'EXAMPLEPROJECT04' }), account({ name, id: 'EXAMPLEPROJECT03', alts: ['Swapped picture'] })]) {
      const live = await run(aplusSubmit, spec, true, other)
      assert.equal(live.error?.code, 'approval_required', String(live.error?.stack ?? JSON.stringify(live.result)))
      assert.deepEqual(live.writes, [])
    }
    const twice = await run(aplusSubmit, spec, false, account({ name, id: 'EXAMPLEPROJECT05', twice: true }))
    assert.equal(twice.error?.code, 'name_ambiguous')
  })
  test('aplus:submit: content that changes between the approval and the last click stops it', async () => {
    const name = 'Late A+'
    const setup = account({ name, id: 'EXAMPLEPROJECT06' })
    let applied = false
    const view = setup.pages['/EXAMPLEPROJECT06/view'] as () => string
    setup.pages['/EXAMPLEPROJECT06/view'] = () => (applied ? view().replaceAll('First picture', 'Late swap') : view())
    const send = setup.onSend!
    setup.onSend = (name, body) => { if (name === 'apply-asin') applied = true; send(name, body) }
    const live = await approvedRun(aplusSubmit, { ...submit, name }, setup)
    assertUnknown(live, ['apply-asin'])
    assert.match(live.error.message, /content changed/)
  })
  test('aplus:submit: a project that is still a draft afterwards is an unknown outcome', async () => {
    assertUnknown(await approvedRun(aplusSubmit, { ...submit, name: 'Stuck A+' }, account({ name: 'Stuck A+', id: 'EXAMPLEPROJECT07', stuck: true })), ['apply-asin', 'submit-aplus'])
  })
})
