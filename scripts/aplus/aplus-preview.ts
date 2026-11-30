/**
 * aplus:preview — read-only: find an A+ project by name, read its list status, open it and
 * screenshot the desktop (and mobile, when the toggle is enabled) preview; count rendered images.
 * Never clicks Edit.
 *   npm run aplus:preview -- spec.json [--out DIR]          spec: { "name": "…" }
 */
import { CmdError, obj, runCommand, str } from '../lib/command.js'
import { afterLabel, deepText, findProject, previewImageCount, toggleDisabled } from './aplus-lib.js'

await runCommand<{ name: string }>({
  name: 'aplus:preview', kind: 'read', browser: 'session', service: 'reports',
  usage: 'npm run aplus:preview -- spec.json [--out DIR]',
  viewport: { width: 1500, height: 1100 },
  validate: raw => ({ name: str(obj(raw), 'name') }),
  run: async ({ spec, page, dump }) => {
    const p = await findProject(page, spec.name)
    await dump('content-manager', false)
    if (!p.found) throw new CmdError('not_found', `No A+ project named "${spec.name}".`)
    await page.getByText(spec.name, { exact: true }).first().click()
    await page.waitForTimeout(9000)
    const desktop = await dump('preview-desktop')
    const images = await previewImageCount(page)
    const deep = await deepText(page)
    const status = afterLabel(deep, 'Status', /^(Draft|Submitted|Approved|Rejected|Published|In review|Not approved|Approval pending|Needs action)$/) ?? p.status
    const applied = afterLabel(deep, 'Applied ASINs', /^\d+$/)
    const submitted = afterLabel(deep, 'Submitted On', /^\d{1,2}\/\d{1,2}\/\d{4}$/)
    const mobileDisabled = await toggleDisabled(page, 'Mobile')
    let mobileShot: string | null = null
    if (mobileDisabled === false) {
      await page.getByText('Mobile', { exact: true }).first().click(); await page.waitForTimeout(5000); mobileShot = await dump('preview-mobile')
    }
    return { name: spec.name, listStatus: p.status, status, listRow: p.row, previewImages: images, appliedAsins: applied ? Number(applied) : null, submittedOn: submitted, desktopShot: desktop, mobileShot: mobileShot ?? (mobileDisabled ? 'Mobile toggle disabled' : 'Mobile toggle missing') }
  },
})
