import fs from 'node:fs'
import type { Page } from 'playwright'
import { type ApprovalIntent, peekApproval, peekApprovals, requestApproval } from './approvals.js'
import { KdpAuthError, KdpClientError } from './kdpClient.js'
import {
  type KdpCategorySpec,
  updateCategoriesOnPage,
} from './kdpCategories.js'
import { completePrintContentOnPage, type KdpPrintContentSettings } from './kdpContentUpdate.js'
import { proofIntent } from './kdpContentWait.js'
import {
  createTitleOnPage,
  openSetupStep,
  resolveTitleIdAfterSave,
  setReleaseNow,
} from './kdpCreateTitle.js'
import { withKdpPage } from './kdpMetadata.js'
import {
  type KdpMetadataChanges,
  type KdpMetadataUpdateResult,
  saveDetailsOnPage,
  updateBookMetadataOnPage,
} from './kdpMetadataUpdate.js'
import {
  type KdpPricingChanges,
  openPricingPageWithRetry,
  pricingMismatches,
  updateBookPricingOnPage,
  waitForPricingPageReady,
} from './kdpPricingUpdate.js'
import type { RecoveryAttempt } from './kdpRecovery.js'
import { dismissKdpOverlays, saveDraft } from './kdpUiHelpers.js'
import { collectPageErrors, setupTargetFromUrl, titleIdFromUrl } from './kdpWizard.js'
import type { KdpBookFormat } from './metadataStore.js'
import { identifyFile } from './uploadLedger.js'
import {
  DraftSaveUnavailableError,
  isGateError,
  pressIrreversible,
  requireDraftAccess,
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
   * approval for exactly these values. With dryRun it only asks for the approval.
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

const identify = (file?: string) => (file ? identifyFile(file) : Promise.resolve(null))

/** The exact set of values a publish approval covers. Files count by content, not by path. */
export async function publishIntent(request: PublishBookRequest): Promise<ApprovalIntent> {
  const { details, categories, content, pricing } = request
  return {
    action: 'publish',
    titleId: request.titleId ?? '',
    format: request.format,
    values: {
      details,
      categories,
      pricing,
      ...(content ? {
        interior: await identify(content.interiorPath),
        cover: await identify(content.coverPath),
        printSettings: content.printSettings,
      } : {}),
    },
  }
}

/** Every approval a live run of this request will spend, known before it starts. */
async function approvalsFor(request: PublishBookRequest): Promise<ApprovalIntent[]> {
  const intents = [await publishIntent(request)]
  const { interiorPath, coverPath } = request.content ?? {}
  // With one file missing here, the other name is only known on the content page.
  if (interiorPath && coverPath) {
    intents.push(proofIntent(request.titleId ?? '', request.format, {
      interior: await identifyFile(interiorPath), cover: await identifyFile(coverPath),
    }))
  }
  return intents
}

export async function publishBook(input: PublishBookRequest): Promise<PublishBookResult> {
  const request = checkPublishRequest(input)
  const { dryRun, publish } = request
  if (publish && !dryRun) await peekApprovals(await approvalsFor(request))

  // A new title exists only after a write, so a dry run has no page to look at.
  if (request.create && dryRun) {
    return {
      titleId: null, format: request.format, dryRun, published: false, errors: [],
      steps: [{ step: 'create', success: true, detail: { skipped: true, reason: 'dryRun', checked: 'request only' }, errors: [] }],
    }
  }

  const result = await withKdpPage(
    (page) => publishBookOnPage(page, request),
    { headless: false, access: dryRun ? 'read' : 'draft' },
  )
  if (publish && dryRun && result.errors.length === 0) {
    result.approvals = []
    for (const intent of await approvalsFor(request)) result.approvals.push(await requestApproval(intent))
  }
  return result
}

const PUBLISH_LABEL = /^(?:save and publish|publish|publish your (?:paperback|hardcover|kindle e-?book|e-?book)(?: book)?)$/i

/**
 * Publish a title. Reloads the pricing page first, so what is compared with the
 * approval is what KDP stored, not what this run typed. Only when the page has no
 * draft save (typePricing) are the approved prices typed again and sent with the
 * publish click itself.
 */
export async function publishOnPage(
  page: Page,
  request: PublishBookRequest,
  options: { typePricing?: boolean } = {},
): Promise<{ confirmed: boolean; errors: string[] }> {
  const titleId = request.titleId ?? ''
  const { format, pricing } = request
  // Before any page load: files are hashed again, so a swapped file no longer matches.
  const intent = await publishIntent(request)
  await peekApproval(intent)
  if (!pricing?.listPriceUsd) throw new KdpClientError('publish needs pricing.listPriceUsd.')
  await openPricingPageWithRetry(page, format, titleId)
  if (options.typePricing) await updateBookPricingOnPage(page, titleId, format, pricing, true, { skipOpen: true })

  await pressIrreversible(page, intent, {
    control: page.getByRole('button', { name: PUBLISH_LABEL }),
    label: PUBLISH_LABEL,
    precheck: async () => {
      const target = setupTargetFromUrl(page.url())
      if (target?.titleId !== titleId || target.format !== format || target.step !== 'pricing') {
        throw new KdpClientError(`Not published: the open page is not the pricing page of ${titleId} (${format}).`)
      }
      const problems = [...await pricingMismatches(page, pricing), ...await collectPageErrors(page)]
      if (problems.length > 0) throw new KdpClientError(`Not published: ${problems.join('; ')}`)
    },
  })

  await page.waitForLoadState('networkidle', { timeout: 120_000 }).catch(() => {})
  await page.waitForTimeout(3000)
  const errors: string[] = await collectPageErrors(page).catch(() => [])
  const text = await page.locator('body').innerText().catch(() => '')
  const accepted = /has been submitted|submitted for (?:review|publication)|successfully submitted|is now in review/i.test(text)
  if (errors.length > 0 || !accepted) {
    errors.push('Publish was clicked once, but KDP did not confirm it. Check the Bookshelf before trying again.')
  }
  return { confirmed: errors.length === 0, errors }
}

/** The wizard itself, on an open page whose context has the write gate. */
export async function publishBookOnPage(page: Page, input: PublishBookRequest): Promise<PublishBookResult> {
  const request = checkPublishRequest(input)
  const { format, dryRun } = request
  if (!dryRun) requireDraftAccess(page, 'change a title')
  if (request.create && dryRun) throw new KdpClientError('A dry run cannot create a title.')
  // Checked again at the click. Here it keeps a refused publish from saving anything first.
  if (request.publish && !dryRun) await peekApprovals(await approvalsFor(request))

  const steps: PublishStepResult[] = []
  const errors: string[] = []
  const recoveryLog: RecoveryAttempt[] = []
  let titleId = request.titleId ?? 'new'
  let onDetailsPage = false

  /** After a save KDP may land on another title. An existing one must never change. */
  const adoptTitleId = (found: string | null): void => {
    if (!found || found === titleId) return
    if (titleId !== 'new') {
      throw new WriteBlockedError(`KDP opened title ${found} instead of ${titleId}. Stopped.`)
    }
    titleId = found
  }

  if (request.create) {
    titleId = await createTitleOnPage(page, format)
    onDetailsPage = true
    await dismissKdpOverlays(page)
    steps.push({
      step: 'create',
      success: true,
      detail: { titleId, url: page.url() },
      errors: [],
    })
  } else {
    await openSetupStep(page, format, titleId, 'details')
    onDetailsPage = true
  }

  if (hasMetadata(request.details)) {
    try {
      const result = await updateBookMetadataOnPage(
        page,
        titleId,
        format,
        request.details!,
        true,
        { skipOpen: onDetailsPage },
      )
      onDetailsPage = true
      steps.push({
        step: 'details',
        success: result.filled.length > 0,
        detail: { filled: result.filled, skipped: result.skipped },
        errors: result.errors,
      })
      if (result.errors.length) errors.push(...result.errors)
    } catch (e) {
      if (isGateError(e)) throw e
      const msg = e instanceof Error ? e.message : 'Details step failed.'
      steps.push({ step: 'details', success: false, errors: [msg] })
      errors.push(msg)
      if (e instanceof KdpAuthError) throw e
    }
  }

  if (request.categories?.length) {
    try {
      const result = await updateCategoriesOnPage(
        page,
        titleId,
        format,
        request.categories,
        {
          isAdultContent: request.details?.isAdultContent ?? false,
          language: request.details?.language ?? 'English',
          dryRun,
        },
      )
      onDetailsPage = true
      // Shown until the first category is saved; not a failure of this step.
      const problems = result.errors.filter((e) => !/Add at least one new category/i.test(e))
      steps.push({
        step: 'categories',
        success: result.browseNodeIds.length > 0 || result.applied > 0,
        detail: { browseNodeIds: result.browseNodeIds, applied: result.applied },
        errors: problems,
      })
      errors.push(...problems)
    } catch (e) {
      if (isGateError(e)) throw e
      const msg = e instanceof Error ? e.message : 'Categories step failed.'
      steps.push({ step: 'categories', success: false, errors: [msg] })
      errors.push(msg)
    }
  }

  if (!dryRun) await setReleaseNow(page)

  if (!dryRun && (hasMetadata(request.details) || request.categories?.length)) {
    // Declared outside the branch: the post-save reconciliation below reads it.
    let saveResult: KdpMetadataUpdateResult | undefined
    try {
      if (hasMetadata(request.details)) {
        saveResult = await saveDetailsOnPage(
          page,
          titleId,
          format,
          request.details!,
          { categories: request.categories },
        )
        if (!saveResult.saved) {
          steps.push({
            step: 'save-details',
            success: false,
            detail: { titleId },
            errors: saveResult.errors,
          })
          errors.push(...saveResult.errors)
        } else {
          steps.push({
            step: 'save-details',
            success: true,
            detail: { titleId, book: saveResult.book },
            errors: [],
          })
        }
        if (saveResult.recoveryLog?.length) recoveryLog.push(...saveResult.recoveryLog)
      } else {
        await saveDraft(page)
        await page.waitForTimeout(3000)
        const pageErrors = await collectPageErrors(page)
        const gotId = titleIdFromUrl(page.url())
        adoptTitleId(gotId)
        const blocking = pageErrors.filter(
          (e) => !/language that was entered|release date is either in the past/i.test(e),
        )
        steps.push({
          step: 'save-details',
          success: blocking.length === 0 || !!gotId,
          detail: { titleId },
          errors: blocking,
        })
        if (blocking.length) errors.push(...blocking)
      }
      let resolved: string | null = null
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          resolved = await resolveTitleIdAfterSave(page, format)
          break
        } catch {
          await page.waitForTimeout(2000)
        }
      }
      adoptTitleId(resolved)
      const fromUrl = titleIdFromUrl(page.url())
      adoptTitleId(fromUrl)
      // A draft may go on when only the read-back differs. Publishing may not.
      if (!request.publish && saveResult && !saveResult.saved && saveResult.filled.length > 0) {
        const descLen = await page.evaluate(`(() => document.querySelector('input[name="data[print_book][description]"], input[name="data[hardcover_book][description]"], input[name="data[description]"]')?.value?.length || 0)()`) as number
        if (descLen > 50 || fromUrl) {
          steps[steps.length - 1] = {
            step: 'save-details',
            success: true,
            detail: { titleId: fromUrl || titleId, descLen },
            errors: [],
          }
          // indexOf may be -1, and splice(-1, 1) would drop an unrelated error.
          const index = errors.indexOf(saveResult.errors[0] ?? '')
          if (index >= 0) errors.splice(index, 1)
        }
      }
      onDetailsPage = false
    } catch (e) {
      if (isGateError(e)) throw e
      const pageErrors = await collectPageErrors(page)
      const msg = e instanceof Error ? e.message : 'Save details failed.'
      steps.push({
        step: 'save-details',
        success: false,
        errors: pageErrors.length ? pageErrors : [msg],
      })
      errors.push(...(pageErrors.length ? pageErrors : [msg]))
    }
  } else if (dryRun && onDetailsPage) {
    steps.push({
      step: 'save-details',
      success: true,
      detail: { skipped: true, reason: 'dryRun' },
      errors: [],
    })
  }

  const content = request.content
  const saveDetailsStep = steps.find((s) => s.step === 'save-details')
  const detailsFilled = steps.find((s) => s.step === 'details')?.success === true
  const isExistingDraft = Boolean(titleId && titleId !== 'new' && request.create !== true)
  const attemptedDetailsSave =
    hasMetadata(request.details) || (request.categories?.length ?? 0) > 0
  const detailsSaved =
    (!attemptedDetailsSave && isExistingDraft && !dryRun) ||
    saveDetailsStep?.success === true ||
    (isExistingDraft && !dryRun && detailsFilled)
  let proofPending: string | null = null
  let pricingGoesWithPublish = false
  if ((content?.interiorPath || content?.coverPath) && detailsSaved && !dryRun && titleId !== 'new') {
    try {
      const result = await completePrintContentOnPage(page, titleId, format, {
        interiorPath: content.interiorPath || '',
        coverPath: content.coverPath || '',
        printSettings: content.printSettings,
      })
      const contentOk =
        (!content.interiorPath || result.interiorUploaded) &&
        (!content.coverPath || result.coverUploaded)
      steps.push({
        step: 'content',
        success: contentOk,
        detail: {
          isbn: result.isbn,
          interiorUploaded: result.interiorUploaded,
          coverUploaded: result.coverUploaded,
          proof: result.proof.state,
        },
        errors: result.errors,
      })
      if (content.interiorPath && !result.interiorUploaded) {
        errors.push('Interior upload could not be verified.')
      }
      if (content.coverPath && !result.coverUploaded) {
        errors.push('Cover upload could not be verified.')
      }
      if (result.errors.length) errors.push(...result.errors)
      if (result.recoveryLog?.length) recoveryLog.push(...result.recoveryLog)
      if (result.proof.state === 'approval-required') proofPending = result.proof.detail
    } catch (e) {
      if (isGateError(e)) throw e
      const msg = e instanceof Error ? e.message : 'Content step failed.'
      steps.push({ step: 'content', success: false, errors: [msg] })
      errors.push(msg)
    }
  } else if ((content?.interiorPath || content?.coverPath) && dryRun) {
    steps.push({ step: 'content', success: true, detail: { dryRun: true }, errors: [] })
  }

  const contentStep = steps.find((s) => s.step === 'content')
  const contentSaved =
    !request.content?.interiorPath && !request.content?.coverPath
      ? true
      : contentStep?.success === true

  if (request.pricing && proofPending && !dryRun) {
    // KDP keeps pricing locked until the proof is approved; waiting would only time out.
    const msg = `Files are saved as a draft. Pricing was not set, because the print proof is not approved.\n${proofPending}`
    steps.push({ step: 'pricing', success: false, errors: [msg] })
    errors.push(msg)
  } else if (request.pricing && detailsSaved && contentSaved && !dryRun && titleId !== 'new') {
    const pricingReady = await waitForPricingPageReady(page, format, titleId, {
      timeoutMs: 600_000,
    })
    if (!pricingReady) {
      steps.push({
        step: 'pricing',
        success: false,
        errors: [
          'KDP pricing page did not become available — manuscript/cover may still be processing.',
        ],
      })
      errors.push(
        'KDP pricing page did not become available — manuscript/cover may still be processing.',
      )
    } else {
      try {
        const result = await updateBookPricingOnPage(
          page,
          titleId,
          format,
          request.pricing,
          false,
          { skipOpen: true },
        )
        steps.push({
          step: 'pricing',
          success: result.saved,
          detail: { filled: result.filled, saved: result.saved },
          errors: result.errors,
        })
        if (result.errors.length) errors.push(...result.errors)
        if (result.recoveryLog?.length) recoveryLog.push(...result.recoveryLog)
      } catch (e) {
        if (e instanceof DraftSaveUnavailableError && request.publish) {
          pricingGoesWithPublish = true
          steps.push({ step: 'pricing', success: true, detail: { saved: false, reason: 'sent with the publish click' }, errors: [] })
        } else {
          if (isGateError(e) && !(e instanceof DraftSaveUnavailableError)) throw e
          const msg = e instanceof Error ? e.message : 'Pricing step failed.'
          steps.push({ step: 'pricing', success: false, errors: [msg] })
          errors.push(msg)
        }
      }
    }
  } else if (request.pricing && dryRun) {
    try {
      const result = await updateBookPricingOnPage(
        page,
        titleId,
        format,
        request.pricing,
        true,
      )
      steps.push({
        step: 'pricing',
        success: result.filled.length > 0,
        detail: { filled: result.filled, saved: result.saved },
        errors: result.errors,
      })
      if (result.errors.length) errors.push(...result.errors)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Pricing step failed.'
      steps.push({ step: 'pricing', success: false, errors: [msg] })
      errors.push(msg)
    }
  }

  let published = false
  if (request.publish && !dryRun) {
    const unfinished = steps.filter((s) => !s.success).map((s) => s.step)
    const missing = [request.pricing && 'pricing', content && 'content', hasMetadata(request.details) && 'save-details']
      .filter((name) => name && !steps.some((s) => s.step === name))
    if (errors.length > 0 || unfinished.length > 0 || missing.length > 0) {
      const why = [...new Set([...unfinished, ...missing])].join(', ') || 'see errors'
      const msg = `Not published, and no approval was spent: earlier steps did not finish (${why}).`
      steps.push({ step: 'publish', success: false, errors: [msg] })
      errors.push(msg)
    } else {
      try {
        const outcome = await publishOnPage(page, request, { typePricing: pricingGoesWithPublish })
        published = outcome.confirmed
        steps.push({ step: 'publish', success: published, detail: { clicked: true }, errors: outcome.errors })
        errors.push(...outcome.errors)
      } catch (e) {
        if (isGateError(e)) throw e
        const msg = e instanceof Error ? e.message : 'Publish failed.'
        steps.push({ step: 'publish', success: false, errors: [msg] })
        errors.push(msg)
      }
    }
  }

  return {
    titleId: titleId === 'new' ? titleIdFromUrl(page.url()) : titleId,
    format,
    dryRun,
    published,
    steps,
    errors,
    recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined,
  }
}

export type CreateTitleResult = { dryRun: boolean; titleId: string | null; url: string | null }

/** Start a new draft. A dry run opens nothing: the create page has no step short of creating. */
export async function createTitle(
  format: KdpBookFormat,
  options: { dryRun?: boolean } = {},
): Promise<CreateTitleResult> {
  if (options.dryRun ?? true) return { dryRun: true, titleId: null, url: null }
  return withKdpPage(async (page) => {
    const titleId = await createTitleOnPage(page, format)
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
