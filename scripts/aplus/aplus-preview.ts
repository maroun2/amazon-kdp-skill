/**
 * aplus:preview — read-only: find an A+ project by name, read its list status, open it and
 * screenshot the desktop (and mobile, when the toggle is enabled) preview; count rendered images.
 * Never clicks Edit.
 *   npm run aplus:preview -- spec.json [--out DIR]          spec: { "name": "…" }
 */
import { type CommandDef, CmdError, obj, runCommand, startedAs, str } from '../lib/command.js'
import { afterLabel, deepText, findProject, PROJECT_STATUS, readOpenProject, toggleDisabled } from './aplus-lib.js'

export const command: CommandDef<{ name: string }> = {
  name: 'aplus:preview', kind: 'read', browser: 'session', service: 'reports',
  usage: 'npm run aplus:preview -- spec.json [--out DIR]',
  viewport: { width: 1500, height: 1100 },
  validate: raw => ({ name: str(obj(raw), 'name') }),
  run: async ({ spec, page, dump }) => {
    const p = await findProject(page, spec.name)
    await dump('content-manager', false)
    if (!p.found) throw new CmdError('not_found', `No A+ project named "${spec.name}".`)
    await p.link.click()
    await page.waitForTimeout(9000)
    const desktop = await dump('preview-desktop')
    const { id, content } = await readOpenProject(page)
    const deep = await deepText(page)
    const status = afterLabel(deep, 'Status', PROJECT_STATUS) ?? p.status
    const applied = afterLabel(deep, 'Applied ASINs', /^\d+$/)
    const submitted = afterLabel(deep, 'Submitted On', /^\d{1,2}\/\d{1,2}\/\d{4}$/)
    const mobileDisabled = await toggleDisabled(page, 'Mobile')
    let mobileShot: string | null = null
    if (mobileDisabled === false) {
      await page.getByText('Mobile', { exact: true }).first().click(); await page.waitForTimeout(5000); mobileShot = await dump('preview-mobile')
    }
    return { name: spec.name, projectId: id, listStatus: p.status, status, listRow: p.row, images: content.images, appliedAsins: applied ? Number(applied) : null, submittedOn: submitted, desktopShot: desktop, mobileShot: mobileShot ?? (mobileDisabled ? 'Mobile toggle disabled' : 'Mobile toggle missing') }
  },
}

if (startedAs(import.meta.url)) await runCommand(command)
