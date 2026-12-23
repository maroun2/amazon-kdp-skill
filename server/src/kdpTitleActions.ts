import type { Locator, Page } from 'playwright'
import { type ApprovalIntent, peekApproval } from './approvals.js'
import { type FormatStatus, readFormatStatus, waitForFormatStatus, walkBookshelf } from './bookState.js'
import { KdpClientError } from './kdpClient.js'
import { withKdpPage } from './kdpMetadata.js'
import type { KdpBookFormat } from './metadataStore.js'
import { confirmIrreversible, pressIrreversible, proveOutcome, requireDraftAccess } from './writeGate.js'

type Action = 'unpublish' | 'delete' | 'archive'

/** success is true only when the Bookshelf showed the change. An unproven one throws OutcomeUnknownError. */
export type KdpTitleActionResult = {
  titleId: string
  format: KdpBookFormat
  action: Action
  success: boolean
  errors: string[]
}

const intentFor = (action: Action, titleId: string, format: KdpBookFormat): ApprovalIntent =>
  ({ action, titleId, format, values: {} })

/** Stopped before any click. */
const failed = (action: Action, titleId: string, format: KdpBookFormat, message: string): KdpTitleActionResult =>
  ({ titleId, format, action, success: false, errors: [message] })

/** Buttons that finish the action, looked for inside the open dialog only. */
const CONFIRM_LABEL: Record<Action, RegExp> = {
  unpublish: /^(?:ok|yes|confirm|unpublish(?: (?:paperback|hardcover|e-?book))?)$/i,
  delete: /^(?:ok|yes|confirm|delete(?: (?:paperback|hardcover|e-?book|title))?)$/i,
  archive: /^(?:ok|yes|confirm|archive(?: title)?)$/i,
}
const DIALOG = '[role=dialog]:visible, [role=alertdialog]:visible, .a-popover:visible, .a-modal:visible'

/** The Bookshelf row(s) carrying this title's id. A row found only by link must be unique. */
async function findTitleRow(page: Page, titleId: string): Promise<Locator> {
  if (!(await walkBookshelf(page, titleId)).found) {
    throw new KdpClientError(`${titleId} was not found on the Bookshelf. Nothing was clicked.`)
  }
  const byId = page.locator(`tr[id="${titleId}"]`)
  if ((await byId.count()) > 0) return byId
  const row = page.locator(`tr:has(a[href*="/${titleId}/"])`)
  const count = await row.count()
  if (count !== 1) {
    throw new KdpClientError(`Expected one Bookshelf row for ${titleId}, found ${count}. Nothing was clicked.`)
  }
  return row
}

/** Click, confirm in the dialog this click opened, then read the Bookshelf until it shows the change. */
async function pressAndProve(
  page: Page, intent: ApprovalIntent, control: Locator, label: RegExp,
  accept: (now: FormatStatus) => boolean, wanted: string,
): Promise<KdpTitleActionResult> {
  const action = intent.action as Action
  const format = intent.format as KdpBookFormat
  const { titleId } = intent
  const inDialog = page.locator(DIALOG).getByRole('button', { name: CONFIRM_LABEL[action] })
  const grant = await pressIrreversible(page, intent, {
    control,
    label,
    confirm: {
      control: action === 'delete' ? page.locator('#delete-title-ok-announce').or(inDialog) : inDialog,
      label: CONFIRM_LABEL[action],
    },
  })
  await proveOutcome(`${action} ${titleId} (${format})`, async () => {
    await confirmIrreversible(page, grant)
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {})
    await page.waitForTimeout(3000)
    await waitForFormatStatus(page, titleId, format, accept, wanted)
  }, page)
  return { titleId, format, action, success: true, errors: [] }
}

/**
 * A missing title proves something only when the whole list was read and still has
 * every other title that was there before.
 */
const goneFrom = (before: Set<string>, titleId: string) => ({ onShelf, shelf }: FormatStatus): boolean =>
  !onShelf && shelf.complete && [...before].every((id) => id === titleId || shelf.ids.has(id))

/** All title ids on the Bookshelf now. Walks the whole list, because no title has this id. */
async function allTitles(page: Page): Promise<Set<string>> {
  const { ids, complete } = await walkBookshelf(page, '0000000000')
  if (!complete) throw new KdpClientError('The Bookshelf could not be read to its end, so the result could not be checked. Nothing was clicked.')
  return ids
}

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
  const label = UNPUBLISH_LABEL[format]
  const link = (await findTitleRow(page, titleId)).getByText(label)
  if (!(await isShown(link))) await openFormatActionsPopover(page, titleId)
  if (!(await isShown(link))) return failed('unpublish', titleId, format, `Could not find ${label} in the row of ${titleId}.`)

  return pressAndProve(page, intent, link, label, (now) => now.status === 'unpublished', 'the status "Unpublished"')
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
  const before = await allTitles(page)
  const { shown } = await readFormatStatus(page, titleId, format)
  const row = await findTitleRow(page, titleId)
  const prefix = DELETE_PREFIX[format]

  // Delete links are hidden inside the row's "other actions" ellipsis popover.
  await openFormatActionsPopover(page, titleId)
  // KDP may render the popover outside the row. Such a link counts only when its
  // own id names this title; an open popover of another book must not match.
  const link = row.locator(`a[id^="${prefix}-"]:visible`)
    .or(page.locator(`a[id^="${prefix}-"][id*="${titleId}"]:visible`))
  if (!(await isShown(link))) return failed('delete', titleId, format, `Could not find the delete action of ${titleId} on the Bookshelf.`)

  const gone = goneFrom(before, titleId)
  // The row stays when the title has another format. Then this format must be gone from it.
  return pressAndProve(page, intent, link, DELETE_LABEL[format],
    (now) => gone(now) || (shown && !now.shown && now.others.length > 0), 'the title to be gone')
}

export async function archiveTitleOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
): Promise<KdpTitleActionResult> {
  requireDraftAccess(page, 'archive a title')
  const intent = intentFor('archive', titleId, format)
  await peekApproval(intent)
  const before = await allTitles(page)
  const label = /^Archive title$/i
  const link = (await findTitleRow(page, titleId)).getByText(label)
  if (!(await isShown(link))) return failed('archive', titleId, format, `Could not find "Archive title" in the row of ${titleId}.`)

  return pressAndProve(page, intent, link, label, goneFrom(before, titleId), 'the title to be gone')
}

/** Fail before a browser opens when there is no approval; the click checks again. */
async function runTitleAction(
  action: Action,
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
