import type { Locator, Page } from 'playwright'
import { type ApprovalIntent, peekApproval } from './approvals.js'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import { kdpGoto } from './kdpHttp.js'
import { withKdpPage } from './kdpMetadata.js'
import type { KdpBookFormat } from './metadataStore.js'
import { confirmIrreversible, type IrreversibleGrant, pressIrreversible, requireDraftAccess } from './writeGate.js'

const BOOKSHELF_URL = 'https://kdp.amazon.com/en_US/bookshelf'

export type KdpTitleActionResult = {
  titleId: string
  format: KdpBookFormat
  action: 'unpublish' | 'delete' | 'archive'
  success: boolean
  errors: string[]
}

const intentFor = (action: KdpTitleActionResult['action'], titleId: string, format: KdpBookFormat): ApprovalIntent =>
  ({ action, titleId, format, values: {} })

const failed = (
  action: KdpTitleActionResult['action'], titleId: string, format: KdpBookFormat, message: string,
): KdpTitleActionResult => ({ titleId, format, action, success: false, errors: [message] })

/** Buttons that finish the action, looked for inside the open dialog only. */
const CONFIRM_LABEL: Record<KdpTitleActionResult['action'], RegExp> = {
  unpublish: /^(?:ok|yes|confirm|unpublish(?: (?:paperback|hardcover|e-?book))?)$/i,
  delete: /^(?:ok|yes|confirm|delete(?: (?:paperback|hardcover|e-?book|title))?)$/i,
  archive: /^(?:ok|yes|confirm|archive(?: title)?)$/i,
}
const DIALOG = '[role=dialog]:visible, [role=alertdialog]:visible, .a-popover:visible, .a-modal:visible'

async function openBookshelf(page: Page): Promise<void> {
  await kdpGoto(page, BOOKSHELF_URL, { waitUntil: 'networkidle', timeout: 120_000 })
  if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
}

/** The Bookshelf row(s) carrying this title's id. A row found only by link must be unique. */
async function findTitleRow(page: Page, titleId: string): Promise<Locator> {
  if (!/^[A-Z0-9]{10,14}$/i.test(titleId)) throw new KdpClientError(`"${titleId}" is not a KDP title id.`)
  const byId = page.locator(`tr[id="${titleId}"]`)
  if ((await byId.count()) > 0) return byId
  const row = page.locator(`tr:has(a[href*="/${titleId}/"])`)
  const count = await row.count()
  if (count !== 1) {
    throw new KdpClientError(`Expected one Bookshelf row for ${titleId}, found ${count}. Nothing was clicked.`)
  }
  return row
}

/** Press the button in the confirmation dialog that the first click opened. */
async function confirmInDialog(
  page: Page, grant: IrreversibleGrant, action: KdpTitleActionResult['action'],
): Promise<boolean> {
  const label = CONFIRM_LABEL[action]
  const button = page.locator('#delete-title-ok-announce:visible')
    .or(page.locator(DIALOG).getByRole('button', { name: label }))
  const appeared = await button.first().waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)
  if (!appeared) return false
  await confirmIrreversible(page, grant, { control: button, label })
  await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {})
  await page.waitForTimeout(3000)
  return true
}

const NOT_CONFIRMED = 'KDP showed no confirmation dialog after the click, so the outcome is unknown. Check the Bookshelf before trying again.'

const UNPUBLISH_LABEL: Record<KdpBookFormat, RegExp> = {
  kindle: /^Unpublish eBook$/i,
  hardcover: /^Unpublish hardcover$/i,
  paperback: /^Unpublish paperback$/i,
}

export async function unpublishTitleOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
): Promise<KdpTitleActionResult> {
  requireDraftAccess(page, 'unpublish a title')
  const intent = intentFor('unpublish', titleId, format)
  await peekApproval(intent)
  await openBookshelf(page)
  const label = UNPUBLISH_LABEL[format]
  const link = (await findTitleRow(page, titleId)).getByText(label)
  if (!(await isShown(link))) await openFormatActionsPopover(page, titleId)
  if (!(await isShown(link))) return failed('unpublish', titleId, format, `Could not find ${label} in the row of ${titleId}.`)

  const grant = await pressIrreversible(page, intent, { control: link, label })
  if (!(await confirmInDialog(page, grant, 'unpublish'))) return failed('unpublish', titleId, format, NOT_CONFIRMED)

  await openBookshelf(page)
  if (await isShown((await findTitleRow(page, titleId)).getByText(label))) {
    return failed('unpublish', titleId, format, 'Confirmed, but the Bookshelf still offers unpublish. KDP may need a few minutes; check there before trying again.')
  }
  return { titleId, format, action: 'unpublish', success: true, errors: [] }
}

const isShown = (locator: Locator): Promise<boolean> => locator.first().isVisible().catch(() => false)

/**
 * Format-level actions (Delete Paperback, Download manuscript, …) live in an
 * ellipsis "other actions" popover inside the row's actions cell — not in the
 * "Manage title" itemset menu. Open it so the action links become visible.
 */
async function openFormatActionsPopover(page: Page, titleId: string): Promise<boolean> {
  const trigger = page
    .locator(`span[id$="${titleId}-other-actions"] a.a-popover-trigger, span[id$="${titleId}-other-actions"]`)
    .first()
  if (await trigger.isVisible({ timeout: 3000 }).catch(() => false)) {
    await trigger.click({ timeout: 10_000 }).catch(() => {})
    await page.waitForTimeout(1500)
    return true
  }
  // Fallback: any visible popover trigger inside the row's actions cell.
  const cellTriggers = page.locator(
    `td[id="${titleId}-actions"] span.a-declarative[data-action="a-popover"] a.a-popover-trigger`,
  )
  const count = await cellTriggers.count().catch(() => 0)
  for (let i = 0; i < count; i++) {
    const t = cellTriggers.nth(i)
    if (await t.isVisible().catch(() => false)) {
      await t.click({ timeout: 10_000 }).catch(() => {})
      await page.waitForTimeout(1500)
      return true
    }
  }
  return false
}

const DELETE_PREFIX: Record<KdpBookFormat, string> = {
  kindle: 'kindle_delete', hardcover: 'hardcover_delete', paperback: 'print_delete',
}
const DELETE_LABEL: Record<KdpBookFormat, RegExp> = {
  kindle: /^delete (?:kindle )?(?:e-?book|title|draft)$/i,
  hardcover: /^delete (?:hardcover|title|draft)$/i,
  paperback: /^delete (?:paperback|title|draft)$/i,
}

export async function deleteTitleOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
): Promise<KdpTitleActionResult> {
  requireDraftAccess(page, 'delete a title')
  const intent = intentFor('delete', titleId, format)
  await peekApproval(intent)
  await openBookshelf(page)
  const row = await findTitleRow(page, titleId)
  const prefix = DELETE_PREFIX[format]

  // Delete links are hidden inside the row's "other actions" ellipsis popover.
  await openFormatActionsPopover(page, titleId)
  // KDP may render the popover outside the row. Such a link counts only when its
  // own id names this title; an open popover of another book must not match.
  const link = row.locator(`a[id^="${prefix}-"]:visible`)
    .or(page.locator(`a[id^="${prefix}-"][id*="${titleId}"]:visible`))
  if (!(await isShown(link))) return failed('delete', titleId, format, `Could not find the delete action of ${titleId} on the Bookshelf.`)

  const grant = await pressIrreversible(page, intent, { control: link, label: DELETE_LABEL[format] })
  if (!(await confirmInDialog(page, grant, 'delete'))) return failed('delete', titleId, format, NOT_CONFIRMED)

  // Verify the format row is actually gone instead of blindly reporting success.
  await openBookshelf(page)
  const stillThere = await page.locator(`tr[id="${titleId}"] a[id^="${prefix}-"]`).count()
  if (stillThere > 0) {
    return failed('delete', titleId, format, 'Delete was confirmed but the title is still on the Bookshelf. It may require manual deletion.')
  }
  return { titleId, format, action: 'delete', success: true, errors: [] }
}

export async function archiveTitleOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
): Promise<KdpTitleActionResult> {
  requireDraftAccess(page, 'archive a title')
  const intent = intentFor('archive', titleId, format)
  await peekApproval(intent)
  await openBookshelf(page)
  const label = /^Archive title$/i
  const link = (await findTitleRow(page, titleId)).getByText(label)
  if (!(await isShown(link))) return failed('archive', titleId, format, `Could not find "Archive title" in the row of ${titleId}.`)

  const grant = await pressIrreversible(page, intent, { control: link, label })
  if (!(await confirmInDialog(page, grant, 'archive'))) return failed('archive', titleId, format, NOT_CONFIRMED)

  await openBookshelf(page)
  if ((await page.locator(`tr[id="${titleId}"]`).count()) > 0) {
    return failed('archive', titleId, format, 'Archive was confirmed but the title is still on the Bookshelf. Check there before trying again.')
  }
  return { titleId, format, action: 'archive', success: true, errors: [] }
}

/** Fail before a browser opens when there is no approval; the click checks again. */
async function runTitleAction(
  action: KdpTitleActionResult['action'],
  titleId: string,
  format: KdpBookFormat,
  onPage: typeof deleteTitleOnPage,
): Promise<KdpTitleActionResult> {
  await peekApproval(intentFor(action, titleId, format))
  return withKdpPage((page) => onPage(page, titleId, format), { access: 'draft' })
}

export const unpublishTitle = (titleId: string, format: KdpBookFormat) =>
  runTitleAction('unpublish', titleId, format, unpublishTitleOnPage)
export const deleteTitle = (titleId: string, format: KdpBookFormat) =>
  runTitleAction('delete', titleId, format, deleteTitleOnPage)
export const archiveTitle = (titleId: string, format: KdpBookFormat) =>
  runTitleAction('archive', titleId, format, archiveTitleOnPage)
