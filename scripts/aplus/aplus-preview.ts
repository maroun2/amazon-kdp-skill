/**
 * aplus:preview — read-only: find an A+ project by name, read its list status, open it and
 * screenshot the desktop (and mobile, when the toggle is enabled) preview; count rendered images.
 * Never clicks Edit.
 *   npm run aplus:preview -- spec.json [--out DIR]          spec: { "name": "…" }
 */
import { CmdError, obj, runCommand, str } from '../lib/command.js'
import { bodyText } from '../lib/page.js'
import { findProject, previewImageCount } from './aplus-lib.js'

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
    const t = await bodyText(page)
    const applied = t.match(/Applied ASINs \((\d+)\)/)?.[1] ?? null
    const asins = [...new Set((t.split('Applied ASINs')[1] ?? '').match(/\bB0[A-Z0-9]{8}\b/g) ?? [])]
    const status = t.match(/Status\s*\n+\s*([^\n]+)/)?.[1] ?? p.status
    const mobile = page.getByText('Mobile', { exact: true }).first()
    let mobileShot: string | null = null
    if ((await mobile.count()) && await mobile.isEnabled().catch(() => false)) {
      const bb = await mobile.boundingBox()
      if (bb) { await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2); await page.waitForTimeout(5000); mobileShot = await dump('preview-mobile') }
    }
    return { name: spec.name, listStatus: p.status, status, listRow: p.row, previewImages: images, appliedCount: applied ? Number(applied) : null, appliedAsins: asins, desktopShot: desktop, mobileShot: mobileShot ?? 'toggle disabled or missing' }
  },
})
