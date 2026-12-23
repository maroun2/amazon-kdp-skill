import fs from 'node:fs'
import type { Page } from 'playwright'
import { type ApprovalIntent, canonicalJson, peekApproval, requestApproval } from './approvals.js'
import { NOT_CHECKED, onFreshPage, readSavedDraft, requireDetailsForm, waitForFormatStatus } from './bookState.js'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import {
  type KdpCategorySpec,
  updateCategoriesOnPage,
} from './kdpCategories.js'
import { completePrintContentOnPage, type KdpPrintContentSettings, needsUpload } from './kdpContentUpdate.js'
import { isPricingOpen, readSavedContentStatus } from './kdpContentWait.js'
import { createTitleOnPage, openSetupStep } from './kdpCreateTitle.js'
import { withKdpPage } from './kdpMetadata.js'
import {
  type KdpMetadataChanges,
  saveDetailsOnPage,
  savedDetailsMismatches,
  updateBookMetadataOnPage,
} from './kdpMetadataUpdate.js'
import {
  type KdpPricingChanges,
  openPricingPageWithRetry,
  pricingMismatches,
  readPricingForm,
  updateBookPricingOnPage,
  waitForPricingPageReady,
} from './kdpPricingUpdate.js'
import type { RecoveryAttempt } from './kdpRecovery.js'
import { dismissKdpOverlays } from './kdpUiHelpers.js'
import { collectPageErrors, setupTargetFromUrl } from './kdpWizard.js'
import type { KdpBookFormat } from './metadataStore.js'
import {
  DraftSaveUnavailableError,
  isGateError,
  OutcomeUnknownError,
  pressIrreversible,
  proveOutcome,
  requireDraftAccess,
  settlePage,
  WriteBlockedError,
} from './writeGate.js'

export type PublishContentSpec = {
  interiorPath?: string
  coverPath?: string
  printSettings?: KdpPrintContentSettings
}

export type PublishBookRequest = {
  format: KdpBookFormat
  /** Existing title; omit when create=true */
  titleId?: string
  /** Start a new draft on /en_US/create */
  create?: boolean
  /** Default true: nothing is saved, uploaded, created or published. */
  dryRun?: boolean
  /**
   * Publish at the end. Needs an existing titleId, pricing.listPriceUsd and an
   * approval for the draft exactly as KDP has it stored. So a live run first saves
   * what is still missing, then asks. A dry run asks only when nothing is missing.
   */
  publish?: boolean
  details?: KdpMetadataChanges
  categories?: KdpCategorySpec[]
  content?: PublishContentSpec
  pricing?: KdpPricingChanges
}

export type PublishStepResult = {
  step: string
  success: boolean
  detail?: unknown
  errors: string[]
}

export type PublishBookResult = {
  titleId: string | null
  format: KdpBookFormat
  dryRun: boolean
  /** True only when KDP confirmed it after the click. */
  published: boolean
  /** What still has to be approved before the live run can finish. */
  approvals?: Array<{ code: string; approved: boolean; summary: string }>
  steps: PublishStepResult[]
  errors: string[]
  /** Actions taken to recover from KDP blockers (also persisted in .kdp-session/recovery-learnings.json). */
  recoveryLog?: RecoveryAttempt[]
}

function hasMetadata(changes?: KdpMetadataChanges): boolean {
  if (!changes) return false
  return Object.keys(changes).length > 0
}

/** Refuse contradictory requests before anything opens. Returns the request with defaults applied. */
export function checkPublishRequest(request: PublishBookRequest): PublishBookRequest & { dryRun: boolean; publish: boolean; create: boolean } {
  const titleId = request.titleId?.trim() || undefined
  const checked = {
    ...request,
    titleId,
    dryRun: request.dryRun ?? true,
    publish: request.publish === true,
    create: request.create === true,
  }
  if (checked.create && titleId) {
    throw new KdpClientError('Pass either titleId or create=true, not both.')
  }
  if (!checked.create && !titleId) {
    throw new KdpClientError('titleId is required. To start a new draft pass create=true.')
  }
  if (checked.create && checked.publish) {
    throw new KdpClientError(
      'A new title cannot be published in the run that creates it: there is no titleId to approve yet. ' +
        'Create the draft first, then publish it by its titleId.',
    )
  }
  if (checked.publish && !request.pricing?.listPriceUsd) {
    throw new KdpClientError('publish needs pricing.listPriceUsd, so that the approved price can be checked on the page.')
  }
  for (const file of [request.content?.interiorPath, request.content?.coverPath]) {
    if (file && !fs.existsSync(file)) throw new KdpClientError(`File not found: ${file}`)
  }
  return checked
}

export async function publishBook(input: PublishBookRequest): Promise<PublishBookResult> {
  const request = checkPublishRequest(input)
  // A new title exists only after a write, so a dry run has no page to look at.
  if (request.create && request.dryRun) {
    return {
      titleId: null, format: request.format, dryRun: true, published: false, errors: [],
      steps: [{ step: 'create', success: true, detail: { skipped: true, reason: 'dryRun', checked: 'request only' }, errors: [] }],
    }
  }
  return withKdpPage(
    (page) => publishBookOnPage(page, request),
    { headless: false, access: request.dryRun ? 'read' : 'draft' },
  )
}

const PUBLISH_LABEL = /^(?:save and publish|publish|publish your (?:paperback|hardcover|kindle e-?book|e-?book)(?: book)?)$/i

/**
 * What a publish approval covers: everything KDP shows about the saved draft, and
 * the pricing on the open page, which is what the publish button there will send.
 */
export async function readPublishIntent(page: Page, titleId: string, format: KdpBookFormat): Promise<ApprovalIntent> {
  // First, so that a value which this page saves or corrects by itself is in what follows.
  await settlePage(page)
  const draft = await readSavedDraft(page, titleId, format)
  if (draft.bookshelfStatus === NOT_CHECKED) {
    throw new KdpClientError(`Not published: the Bookshelf shows no clear status for ${titleId} (${format}), so the result could not be checked.`)
  }
  // Last, so that nothing happens between this reading and the click.
  const target = setupTargetFromUrl(page.url())
  if (target?.titleId !== titleId || target.format !== format || target.step !== 'pricing') {
    throw new KdpClientError(`Not published: the open page is not the pricing page of ${titleId} (${format}).`)
  }
  return { action: 'publish', titleId, format, values: { ...draft, pricing: await readPricingForm(page) } }
}

/**
 * Pricing on the open page that a fresh page does not show, so it is not saved. The
 * publish request has to carry these values itself. For all others the saved draft is the proof.
 */
export async function unsavedPricing(page: Page, titleId: string, format: KdpBookFormat, intent: ApprovalIntent): Promise<string[]> {
  return onFreshPage(page, async (fresh) => {
    await openPricingPageWithRetry(fresh, format, titleId)
    return changedValues(await readPricingForm(fresh), intent.values.pricing)
  })
}

/** Names of the values that differ, e.g. "pricing.prices.USD". */
export function changedValues(a: unknown, b: unknown, name = ''): string[] {
  if (canonicalJson(a) === canonicalJson(b)) return []
  const plain = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  if (!plain(a) || !plain(b)) return [name]
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => changedValues(a[k], b[k], name ? `${name}.${k}` : k))
}

/** Wait for the Bookshelf to show that KDP took a publish click. `before` is the status it had. */
export const waitForPublished = (page: Page, titleId: string, format: KdpBookFormat, before: string) =>
  waitForFormatStatus(page, titleId, format,
    (now) => ['in review', 'publishing', 'live'].some((word) => now.status.includes(word) && !before.includes(word)),
    `"In review" or "Publishing" (it was "${before}")`)

/**
 * Publish a title. Reads the saved draft, asks for an approval of exactly that,
 * reads it again directly before the click and stops on any difference. Only when
 * the page has no draft save (typePricing) are the wanted prices typed and sent with
 * the publish click itself; the approval then covers the prices as typed.
 * Returns only when the Bookshelf shows that KDP took it.
 */
export async function publishOnPage(
  page: Page,
  request: PublishBookRequest,
  options: { typePricing?: boolean } = {},
): Promise<{ status: string }> {
  const titleId = request.titleId ?? ''
  const { format, pricing } = request
  if (!pricing?.listPriceUsd) throw new KdpClientError('publish needs pricing.listPriceUsd.')
  await openPricingPageWithRetry(page, format, titleId)
  if (options.typePricing) await updateBookPricingOnPage(page, titleId, format, pricing, true, { skipOpen: true })

  const requirePricing = async (): Promise<void> => {
    await settlePage(page)
    const problems = [...await pricingMismatches(page, pricing), ...await collectPageErrors(page)]
    if (problems.length > 0) throw new KdpClientError(`Not published: ${problems.join('; ')}`)
  }
  await requirePricing()
  const intent = await readPublishIntent(page, titleId, format)
  await peekApproval(intent)

  await pressIrreversible(page, intent, {
    control: page.getByRole('button', { name: PUBLISH_LABEL }),
    label: PUBLISH_LABEL,
    precheck: async () => {
      await requirePricing()
      const now = await readPublishIntent(page, titleId, format)
      const changed = changedValues(intent.values, now.values)
      if (changed.length > 0) throw new KdpClientError(`Not published: the draft changed since it was read (${changed.join(', ')}).`)
      return { mustCarry: await unsavedPricing(page, titleId, format, now) }
    },
  })

  const before = String(intent.values.bookshelfStatus)
  return proveOutcome(`Publishing ${titleId} (${format})`, async () => {
    await page.waitForLoadState('networkidle', { timeout: 120_000 }).catch(() => {})
    await page.waitForTimeout(3000)
    const errors = await collectPageErrors(page).catch(() => [])
    const { status } = await waitForPublished(page, titleId, format, before)
      .catch((e: Error) => { throw new Error([e.message, ...errors].join('; ')) })
    return { status }
  }, page)
}

/** What a live run would still have to save before it could publish. */
async function pendingChanges(page: Page, request: PublishBookRequest, categoryNodes?: string[]): Promise<string[]> {
  const { format, details = {}, content, pricing } = request
  const titleId = request.titleId ?? ''
  const pending = await savedDetailsMismatches(page, titleId, format, details, categoryNodes)
  const saved = await readSavedContentStatus(page, titleId, format)
  for (const [kind, file] of [['interior', content?.interiorPath], ['cover', content?.coverPath]] as const) {
    if (file && await needsUpload(titleId, format, saved, kind, file)) pending.push(`${kind}: ${file} is not uploaded`)
  }
  if (!(await isPricingOpen(page, titleId, format))) return [...pending, 'pricing is locked until the files are processed and the print proof is approved']
  if (pricing) {
    pending.push(...await onFreshPage(page, async (fresh) => {
      await openPricingPageWithRetry(fresh, format, titleId)
      return pricingMismatches(fresh, pricing)
    }))
  }
  return pending
}

/**
 * The wizard itself, on an open page whose context has the write gate. A live run
 * leaves alone what KDP already has, and stops at the first step that fails.
 */
export async function publishBookOnPage(page: Page, input: PublishBookRequest): Promise<PublishBookResult> {
  const request = checkPublishRequest(input)
  if (!request.dryRun) requireDraftAccess(page, 'change a title')
  if (request.create && request.dryRun) throw new KdpClientError('A dry run cannot create a title.')

  const result: PublishBookResult = {
    titleId: request.titleId ?? null, format: request.format, dryRun: request.dryRun, published: false, steps: [], errors: [],
  }
  const step = async (name: string, run: () => Promise<unknown>): Promise<boolean> => {
    try {
      result.steps.push({ step: name, success: true, detail: await run(), errors: [] })
      return true
    } catch (e) {
      if (isGateError(e) || e instanceof KdpAuthError) throw e
      const message = e instanceof Error ? e.message : `${name} failed.`
      result.steps.push({ step: name, success: false, errors: [message] })
      result.errors.push(message)
      return false
    }
  }
  await (request.dryRun ? previewSteps(page, request, result, step) : liveSteps(page, request, result, step))
  if (request.publish && !request.dryRun && !result.published) {
    result.errors.push('Not published, and no approval was spent.')
  }
  return result
}

type RunStep = (name: string, run: () => Promise<unknown>) => Promise<boolean>

const hasContent = (request: PublishBookRequest): boolean =>
  Boolean(request.content?.interiorPath || request.content?.coverPath || Object.keys(request.content?.printSettings ?? {}).length)

/** Fill every form, save nothing. */
async function previewSteps(page: Page, request: PublishBookRequest, result: PublishBookResult, step: RunStep): Promise<void> {
  const { format, details, categories, pricing } = request
  const titleId = request.titleId ?? ''
  let categoryNodes: string[] | undefined
  await openSetupStep(page, format, titleId, 'details')
  if (hasMetadata(details)) {
    await step('details', async () => {
      const { filled, skipped } = await updateBookMetadataOnPage(page, titleId, format, details!, true, { skipOpen: true })
      return { filled, skipped }
    })
  }
  if (categories?.length) {
    await step('categories', async () => {
      const found = await updateCategoriesOnPage(page, titleId, format, categories,
        { isAdultContent: details?.isAdultContent, language: details?.language, dryRun: true })
      // Shown until the first category is saved; not a failure of this step.
      const problems = found.errors.filter((e) => !/Add at least one new category/i.test(e))
      if (problems.length > 0) throw new KdpClientError(problems.join('; '))
      categoryNodes = found.wantedNodeIds
      return { wantedNodeIds: categoryNodes }
    })
  }
  if (hasMetadata(details) || categories?.length) await step('save-details', async () => ({ skipped: true, reason: 'dryRun' }))
  if (hasContent(request)) await step('content', async () => ({ skipped: true, reason: 'dryRun' }))
  if (pricing) {
    await step('pricing', async () => {
      const { filled, skipped } = await updateBookPricingOnPage(page, titleId, format, pricing, true)
      return { filled, skipped }
    })
  }
  if (request.publish && result.errors.length === 0) {
    await step('publish', async () => {
      const pending = await pendingChanges(page, request, categoryNodes)
      if (pending.length > 0) {
        return { notSavedYet: pending, next: 'Run it live: that saves these, then asks for the approval of the saved draft.' }
      }
      await openPricingPageWithRetry(page, format, titleId)
      result.approvals = [await requestApproval(await readPublishIntent(page, titleId, format))]
      return { ready: true }
    })
  }
}

async function liveSteps(page: Page, request: PublishBookRequest, result: PublishBookResult, step: RunStep): Promise<void> {
  const { format, details = {}, categories, content, pricing } = request
  let titleId = request.titleId ?? 'new'
  let unproven = false
  const log = (attempts?: RecoveryAttempt[]): void => {
    if (attempts?.length) result.recoveryLog = [...result.recoveryLog ?? [], ...attempts]
  }

  if (request.create) {
    const created = await step('create', async () => {
      titleId = await createProvenTitle(page, format)
      await dismissKdpOverlays(page)
      unproven = titleId === 'new'
      return { titleId, url: page.url() }
    })
    if (!created) return
  }

  if (hasMetadata(details) || categories?.length) {
    const saved = await step('save-details', async () => {
      if (titleId !== 'new') {
        await openSetupStep(page, format, titleId, 'details')
        const nodes = categories?.length
          ? (await updateCategoriesOnPage(page, titleId, format, categories,
            { isAdultContent: details.isAdultContent, language: details.language, dryRun: true })).wantedNodeIds
          : undefined
        const complete = !categories?.length || nodes?.length === categories.length
        if (complete && (await savedDetailsMismatches(page, titleId, format, details, nodes)).length === 0) return { unchanged: true }
        await openSetupStep(page, format, titleId, 'details')
      }
      const outcome = await saveDetailsOnPage(page, titleId, format, details, { categories })
      log(outcome.recoveryLog)
      if (titleId !== 'new' && outcome.titleId !== titleId) throw new WriteBlockedError(`KDP opened title ${outcome.titleId} instead of ${titleId}. Stopped.`)
      titleId = outcome.titleId
      if (unproven) await proveCreated(page, format, titleId)
      return { titleId, filled: outcome.filled }
    })
    if (!saved) return
  }
  if (titleId === 'new') {
    throw new OutcomeUnknownError(`Creating a ${format} title`, 'KDP has not shown an id for it')
  }
  result.titleId = titleId

  let proofPending: string | null = null
  if (hasContent(request)) {
    const saved = await step('content', async () => {
      const outcome = await completePrintContentOnPage(page, titleId, format, {
        interiorPath: content?.interiorPath ?? '', coverPath: content?.coverPath ?? '', printSettings: content?.printSettings,
      })
      log(outcome.recoveryLog)
      if (outcome.proof.state === 'approval-required') proofPending = outcome.proof.detail
      return { changed: outcome.changed, isbn: outcome.isbn, proof: outcome.proof.state }
    })
    if (!saved) return
  }

  let typePricing = false
  if (pricing) {
    const saved = await step('pricing', async () => {
      // KDP keeps pricing locked until the proof is approved; waiting would only time out.
      if (proofPending) throw new KdpClientError(`Files are saved as a draft. Pricing was not set, because the print proof is not approved.\n${proofPending}`)
      if (!(await waitForPricingPageReady(page, format, titleId, { timeoutMs: 600_000 }))) {
        throw new KdpClientError('KDP pricing page did not become available: manuscript or cover may still be processing.')
      }
      if ((await pricingMismatches(page, pricing)).length === 0) return { unchanged: true }
      try {
        return { filled: (await updateBookPricingOnPage(page, titleId, format, pricing, false, { skipOpen: true })).filled }
      } catch (e) {
        if (!(e instanceof DraftSaveUnavailableError) || !request.publish) throw e
        typePricing = true
        return { saved: false, reason: 'sent with the publish click' }
      }
    })
    if (!saved) return
  }

  if (request.publish) {
    await step('publish', async () => {
      const { status } = await publishOnPage(page, request, { typePricing })
      result.published = true
      return { status }
    })
  }
}

/** A new title is there when a page loaded for that shows its details form, not when an address names it. */
const proveCreated = (page: Page, format: KdpBookFormat, titleId: string): Promise<void> =>
  proveOutcome(`Creating the ${format} title ${titleId}`, () => onFreshPage(page, (fresh) => requireDetailsForm(fresh, titleId, format)))

/** Returns 'new' while KDP has not given the title an id; then there is nothing to prove yet. */
async function createProvenTitle(page: Page, format: KdpBookFormat): Promise<string> {
  const titleId = await createTitleOnPage(page, format)
  if (titleId !== 'new') await proveCreated(page, format, titleId)
  return titleId
}

export type CreateTitleResult = { dryRun: boolean; titleId: string | null; url: string | null }

/** Start a new draft. A dry run opens nothing: the create page has no step short of creating. */
export async function createTitle(
  format: KdpBookFormat,
  options: { dryRun?: boolean } = {},
): Promise<CreateTitleResult> {
  if (options.dryRun ?? true) return { dryRun: true, titleId: null, url: null }
  return withKdpPage(async (page) => {
    const titleId = await createProvenTitle(page, format)
    if (titleId === 'new') throw new OutcomeUnknownError(`Creating a ${format} title`, 'KDP has not shown an id for it')
    return { dryRun: false, titleId, url: page.url() }
  }, { access: 'draft' })
}

export async function updateCategories(
  titleId: string,
  format: KdpBookFormat,
  categories: KdpCategorySpec[],
  options: { isAdultContent?: boolean; language?: string; dryRun?: boolean } = {},
) {
  const dryRun = options.dryRun ?? true
  return withKdpPage(async (page) =>
    updateCategoriesOnPage(page, titleId, format, categories, { ...options, dryRun, persist: true }),
    { access: dryRun ? 'read' : 'draft' },
  )
}
