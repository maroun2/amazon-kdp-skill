/**
 * kindle:content — Kindle content page: AI-content answers, DRM, manuscript (EPUB/DOCX/KPF) and
 * optional cover upload, KDP's "answers are accurate" confirmations, Save as Draft, read back.
 * Never publishes and never touches pricing. Uploads use the shared 20-per-hour upload ledger.
 * Dry run (default): fill the AI answers and DRM radio, check the upload control, upload nothing,
 * save nothing. --confirm: upload, save once, open the page again and compare.
 *   npm run kindle:content -- spec.json [--confirm] [--out DIR]
 * KDP does not let you change DRM after the eBook is published.
 */
import { uploadFile } from '../../server/src/uploadQuota.js'
import { type FileIdentity, identifyFile } from '../../server/src/uploadLedger.js'
import { kdpThrottle } from '../../server/src/kdpRateLimit.js'
import { type CommandDef, CmdError, runCommand, startedAs } from '../lib/command.js'
import { bodyText, section } from '../lib/page.js'
import type { Page } from 'playwright'
import { DRM_WARNING, openSetup, readBookshelfRow, readContent, validateKindle, type KindleSpec } from './kindle-lib.js'

async function fillAi(page: Page, ai: NonNullable<KindleSpec['ai']>) {
  if (ai === 'none') { await page.getByRole('radio', { name: 'No', exact: true }).first().click({ force: true }); return }
  await page.getByRole('radio', { name: 'Yes', exact: true }).first().click({ force: true }); await page.waitForTimeout(2000)
  for (const [kind, part] of [['text', ai.text], ['images', ai.images]] as const) {
    const select = page.locator(`#generative-ai-questionnaire-${kind}`)
    if (!part) { await select.selectOption({ label: 'None' }).catch(() => {}); continue }
    await select.selectOption({ label: part.amount }); await page.waitForTimeout(1500)
    const inputs = page.locator(`input[aria-labelledby="generative-ai-questionnaire-${kind}-tools-prompt"]`)
    if ((await inputs.count()) < part.tools.length) throw new CmdError('form_changed', `AI ${kind} tool inputs missing.`)
    for (let i = 0; i < part.tools.length; i++) {
      const input = inputs.nth(i)
      if ((await input.inputValue()) === part.tools[i]) continue
      await input.click(); await input.fill(''); await input.pressSequentially(part.tools[i], { delay: 40 })
      await page.keyboard.press('Tab'); await page.waitForTimeout(500)
    }
  }
  await page.locator('#generative-ai-questionnaire-translations').selectOption({ label: ai.translations }); await page.waitForTimeout(1000)
}

/** Answers on the page that differ from the wanted ones. */
async function aiMismatches(page: Page, want: NonNullable<KindleSpec['ai']>, shown: Awaited<ReturnType<typeof readContent>>['ai']): Promise<string[]> {
  if (want === 'none') return await page.getByRole('radio', { name: 'No', exact: true }).first().isChecked().catch(() => false) ? [] : ['the AI answer "No" is not shown']
  const pairs = [
    ['text', want.text?.amount ?? 'None', shown.text ?? 'None'], ['text tools', want.text?.tools.join(', ') ?? '', shown.textTools.join(', ')],
    ['images', want.images?.amount ?? 'None', shown.images ?? 'None'], ['image tools', want.images?.tools.join(', ') ?? '', shown.imageTools.join(', ')],
    ['translations', want.translations, shown.translations],
  ]
  return pairs.filter(([, a, b]) => a !== b).map(([name, a, b]) => `AI ${name}: wanted "${a}", page shows "${b}"`)
}

async function waitUpload(page: Page, from: string, to: string, what: string): Promise<string> {
  for (let i = 0; i < 90; i++) {
    const s = section(await bodyText(page), from, to)
    if (/error|failed|could not|unable|problem/i.test(s)) throw new CmdError('upload_rejected', `${what}: KDP reported a problem; the page was not saved.`, s.slice(0, 600))
    if (/uploaded successfully/i.test(s)) return s.replace(/\s+/g, ' ').slice(0, 400)
    await page.waitForTimeout(10_000)
  }
  throw new CmdError('upload_timeout', `${what}: no success message within 15 min; the page was not saved.`)
}

export const command: CommandDef<KindleSpec> = {
  name: 'kindle:content', kind: 'write', browser: 'session', service: 'reports', headful: true,
  usage: 'npm run kindle:content -- spec.json [--confirm] [--out DIR]',
  validate: raw => {
    const s = validateKindle(raw)
    if (!s.manuscript && s.drm === null && !s.ai) throw new CmdError('invalid_spec', 'Nothing to do: give "manuscript", "cover", "drm" or "aiContent".')
    if (s.cover && !s.manuscript) throw new CmdError('invalid_spec', 'A cover upload needs the manuscript in the same run.')
    return s
  },
  run: async ({ spec, page, dump, dryRun, authorize, commit, commitAction, log }) => {
    await openSetup(page, spec.titleId, 'content')
    const before = await readContent(page)
    await dump('content-before')
    const warnings: string[] = []
    if (spec.drm !== null) {
      warnings.push(DRM_WARNING)
      const want = spec.drm ? 'on' : 'off'
      if (before.drmLocked && before.drm !== want) throw new CmdError('drm_locked', `DRM is ${before.drm} and locked (title published). It cannot be changed.`)
      if (before.drm !== want) {
        // KDP leaves the radios enabled on a published title; the Bookshelf status decides.
        const shelf = await readBookshelfRow(page, spec.titleId)
        if (shelf.found && shelf.status && !/draft/i.test(shelf.status)) throw new CmdError('drm_locked', `Title is ${shelf.status}; DRM (${before.drm}) cannot be changed after publishing.`)
        await openSetup(page, spec.titleId, 'content')
      }
      if (!before.drmLocked) {
        await page.locator(`input[name="data[is_drm]-radio"][value="${spec.drm}"]`).check({ force: true }); await page.waitForTimeout(1500)
        const consent = page.locator('#data-non-drm-download-consent')
        if (!spec.drm && await consent.count() && !(await consent.isChecked())) await consent.check({ force: true })
      }
    }
    if (spec.ai) await fillAi(page, spec.ai)
    if (spec.manuscript && before.manuscriptAccept && !/epub|docx|kpf/i.test(before.manuscriptAccept)) throw new CmdError('form_changed', `Manuscript input does not accept ${spec.manuscript.split('.').pop()}: ${before.manuscriptAccept}`)
    const filled = await readContent(page)
    await dump(dryRun ? 'content-filled-dry-run' : 'content-filled')
    if (spec.drm !== null && filled.drm !== (spec.drm ? 'on' : 'off')) throw new CmdError('form_mismatch', `DRM radio reads ${filled.drm} after setting it.`)
    const manuscript = spec.manuscript ? await identifyFile(spec.manuscript) : null
    const cover = spec.cover ? await identifyFile(spec.cover) : null
    await authorize({
      action: 'kindle-content', titleId: spec.titleId, format: 'kindle',
      values: {
        ...(manuscript ? { manuscript } : {}),
        ...(cover ? { cover } : {}),
        ...(spec.drm === null ? {} : { drm: spec.drm ? 'on' : 'off' }),
        ...(spec.ai ? { aiContent: spec.ai } : {}),
      },
    }, [...(spec.manuscript ? ['Upload manuscript'] : []), ...(spec.cover ? ['Upload cover'] : []), 'Save as Draft (content)'])
    if (dryRun) return { titleId: spec.titleId, warnings, before, filled, wouldUpload: [spec.manuscript, spec.cover].filter(Boolean), wouldClick: 'Save as Draft' }

    const upload = async (kind: 'interior' | 'cover', file: string, approved: FileIdentity) => {
      const sent = await uploadFile(page.locator(`#data-assets-${kind}-file-upload-AjaxInput`), file, kind, spec.titleId, 'kindle', '')
      if (sent.sha256 !== approved.sha256) throw new CmdError('file_changed', `${file} changed after it was approved; the page was not saved.`)
    }
    const uploads: Record<string, string> = {}
    if (spec.manuscript) {
      await kdpThrottle()
      await commitAction('Upload manuscript', () => upload('interior', spec.manuscript, manuscript!))
      uploads.manuscript = await waitUpload(page, 'Manuscript', 'Kindle eBook Cover', 'manuscript')
    }
    if (spec.cover) {
      await page.getByText('Upload a cover you already have').click(); await page.waitForTimeout(2000)
      await kdpThrottle()
      await commitAction('Upload cover', () => upload('cover', spec.cover, cover!))
      uploads.cover = await waitUpload(page, 'Kindle eBook Cover', 'AI-Generated Content', 'cover')
    }
    const boxes = page.getByRole('checkbox', { name: /confirm that my answers are accurate/i })
    for (let i = 0; i < await boxes.count(); i++) if (!(await boxes.nth(i).isChecked())) { await boxes.nth(i).click({ force: true }); await page.waitForTimeout(800) }
    await kdpThrottle()
    await commit('Save as Draft (content)', page.locator('#save-announce'), /^save as draft$/i)
    await page.waitForTimeout(15_000)
    await dump('content-after-save')
    await openSetup(page, spec.titleId, 'content')
    const after = await readContent(page)
    await dump('content-readback')
    log({ after: { drm: after.drm, manuscriptFile: after.manuscriptFile, alerts: after.alerts } })
    const problems = [
      ...(spec.drm !== null && after.drm !== (spec.drm ? 'on' : 'off') ? [`DRM reads ${after.drm}`] : []),
      ...(manuscript && after.manuscriptFile !== manuscript.file ? [`manuscript reads ${after.manuscriptFile ?? 'nothing'}, sent ${manuscript.file}`] : []),
      ...(cover && !after.cover.includes(cover.file) ? [`the cover ${cover.file} is not shown`] : []),
      ...(spec.ai ? await aiMismatches(page, spec.ai, after.ai) : []),
      ...after.alerts,
    ]
    if (problems.length) throw new CmdError('readback_mismatch', `the saved page differs: ${problems.join('; ')}`, after)
    return { titleId: spec.titleId, warnings, before, uploads, after, proof: 'the reopened content page shows the uploaded file names and answers', next: 'Walk the previewer (kindle:preview) before publishing.' }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
