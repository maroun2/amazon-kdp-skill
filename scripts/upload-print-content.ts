/** One modern print upload. No processing retries, preview approval, or publication. */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import type { Locator, Page } from 'playwright'
import { withKdpPage, setupPageUrl } from '../server/src/kdpMetadata.js'
import { fetchPrintSetupContent, type ParsedPrintContent } from '../server/src/kdpPrintContent.js'
import { kdpGoto } from '../server/src/kdpHttp.js'
import { kdpThrottle } from '../server/src/kdpRateLimit.js'
import { saveDraft } from '../server/src/kdpUiHelpers.js'
import type { KdpBookFormat } from '../server/src/metadataStore.js'
import { uploadFile } from '../server/src/uploadQuota.js'
import { expectSame, proveOutcome } from '../server/src/writeGate.js'

export function printUploadInput(page: Page, fileType: 'interior' | 'cover') {
  const button = page.getByRole('button',{name:fileType === 'interior' ? 'Upload manuscript' : 'Upload your cover file',exact:true})
  return {button,fileInput:button.locator('xpath=../..').locator('input[type="file"]')}
}

/** Headful Chromium on Linux needs a display, even for a saved-session upload. */
async function withUploadDisplay<T>(fn: () => Promise<T>): Promise<T> {
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return fn()
  const display = spawn('Xvfb',['-displayfd','3','-screen','0','1920x1080x24','-nolisten','tcp'],{stdio:['ignore','ignore','ignore','pipe']})
  try {
    const number = await new Promise<string>((resolve,reject)=>{
      const timer = setTimeout(()=>reject(Error('Xvfb did not become ready. Install Xvfb or provide DISPLAY.')),5000)
      let buffer = ''
      display.once('error',e=>{clearTimeout(timer);reject(e)})
      display.once('exit',code=>{clearTimeout(timer);reject(Error(`Xvfb exited (${code}).`))})
      display.stdio[3]?.on('data',chunk=>{
        buffer += chunk.toString()
        if (/^\d+\n/.test(buffer)) {clearTimeout(timer);resolve(buffer.trim())}
      })
    })
    process.env.DISPLAY = `:${number}`
    return await fn()
  } finally {
    delete process.env.DISPLAY
    display.kill('SIGTERM')
  }
}

type PrintSettings = Pick<ParsedPrintContent,'trimSize'|'bleed'|'inkAndPaper'>
const wrongSettings = (shown: PrintSettings, expected: PrintSettings): string[] => (['trimSize','bleed','inkAndPaper'] as const)
  .filter(key => shown[key] !== expected[key]).map(key => `Print setting mismatch: ${key}, got ${JSON.stringify(shown[key])}`)

/** Send the file once and save the draft. Returns only when KDP's own data names exactly this file. */
export async function sendPrintFile(page: Page, fileInput: Locator, spec: {
  titleId: string; format: KdpBookFormat; fileType: 'interior'|'cover'; filePath: string; expected: PrintSettings; confirmAiDisclosure?: boolean
}): Promise<ParsedPrintContent> {
  const { titleId, format, fileType, filePath, expected } = spec
  const assetType = fileType === 'interior' ? 'KDP_PRINT_BOOK_PUBLISHER_INTERIOR' : 'KDP_PRINT_BOOK_PUBLISHER_COVER'
  const before = await fetchPrintSetupContent(page, titleId, format)
  const shownNow = (fileType === 'interior' ? before?.interiorFileName : before?.coverFileName) ?? ''
  const transferred = page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname.endsWith(`/${assetType}`),{timeout:60000})
  transferred.catch(()=>{}) // awaited below, unless the upload does not start
  const { file } = await uploadFile(fileInput, filePath, fileType, titleId, format, shownNow)
  return proveOutcome(`Upload of ${file} to ${titleId} (${format})`, async () => {
    const transfer = await transferred
    if (!transfer.ok()) throw Error(`KDP file transfer failed (${transfer.status()})`)
    // Upload completion is distinct from background PDF processing. Let KDP finish
    // uploading bytes, then persist draft. Read content:status separately.
    await page.getByText(file,{exact:false}).first().waitFor({timeout:60000})
    if (spec.confirmAiDisclosure) {
      const confirmation = page.getByRole('checkbox',{name:'By clicking this, I confirm that my answers are accurate',exact:true})
      if (await confirmation.count() === 1 && await confirmation.getAttribute('aria-checked') === 'false') await confirmation.click()
    }
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent?.trim()==='Save as Draft'&&!b.disabled),null,{timeout:20000})
    await kdpThrottle()
    const savedResponse = page.waitForResponse(r => r.request().method()==='POST' && /save|setup-page/i.test(new URL(r.url()).pathname),{timeout:30000})
    savedResponse.catch(()=>{})
    await saveDraft(page, titleId, format)
    const response = await savedResponse
    if (!response.ok()) throw Error(`KDP draft save failed (${response.status()})`)
    const after = await fetchPrintSetupContent(page,titleId,format)
    if (!after) throw Error('KDP shows no print data')
    const shown = fileType === 'interior' ? after.interiorFileName : after.coverFileName
    expectSame([...(shown === file ? [] : [`KDP shows ${shown || 'no file'}`]), ...wrongSettings(after, expected)])
    return after
  })
}

async function main() {
  const [specPath] = process.argv.slice(2).filter(x => !x.startsWith('--'))
  if (!specPath) throw Error('Usage: upload:print-content -- spec.json [--dry-run]')
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
  const { titleId, format, fileType, filePath, expected } = spec
  if (!/^[A-Z0-9]{10,14}$/.test(titleId) || !['paperback','hardcover'].includes(format) ||
      !['interior','cover'].includes(fileType) || !path.isAbsolute(filePath) || !fs.existsSync(filePath) ||
      path.extname(filePath).toLowerCase() !== '.pdf' || !expected?.trimSize || typeof expected.bleed !== 'boolean' || !expected.inkAndPaper)
    throw Error('Invalid spec: require existing absolute PDF, print title/format/type and expected print settings.')
  if (fs.statSync(filePath).size > 650_000_000) throw Error('PDF exceeds KDP file limit.')
  const dryRun = process.argv.includes('--dry-run')
  await withUploadDisplay(() => withKdpPage(async page => {
    page.setDefaultTimeout(30000)
    const before = await fetchPrintSetupContent(page, titleId, format)
    if (!before) throw Error('Modern print setup unavailable; use legacy upload endpoint.')
    const wrong = wrongSettings(before, expected)
    if (wrong.length > 0) throw Error(wrong.join('; '))
    await kdpGoto(page, setupPageUrl(format,titleId,'content'), {waitUntil:'domcontentloaded',timeout:30000})
    if (/\/ap\/|signin|captcha|robotcheck/i.test(page.url()) || await page.locator('#captchacharacters').count()) throw Error('Authentication or CAPTCHA requires user handoff.')
    const {button,fileInput} = printUploadInput(page,fileType)
    await button.waitFor({state:'visible'})
    if (/\/ap\/|signin|captcha/i.test(page.url())) throw Error('Authentication or CAPTCHA requires user handoff.')
    // Bound to nearest common parent, never generic first PDF input.
    if (await fileInput.count() !== 1 || !(await button.isEnabled())) throw Error('Upload control unavailable or ambiguous.')
    const accept = await fileInput.getAttribute('accept')
    if (!accept?.includes('.pdf')) throw Error('Selected upload control does not accept PDF files.')
    if (expected.coverFinish && !(await page.locator(`#cover-finish-${expected.coverFinish}`).isChecked())) throw Error('Cover finish mismatch.')
    if (typeof expected.hasPublisherBarcode === 'boolean' && (await page.locator('#publisher-barcode').getAttribute('aria-checked') === 'true') !== expected.hasPublisherBarcode) throw Error('Barcode setting mismatch.')
    console.log(JSON.stringify({dryRun,titleId,format,fileType,fileName:path.basename(filePath),accept,settings:before}))
    if (dryRun) return
    if (spec.aiImages) {
      const imageSelect = page.getByRole('combobox').filter({hasText:/AI-generated images/})
      if (!(await imageSelect.innerText()).includes(spec.aiImages)) {
        await imageSelect.click()
        await page.getByRole('option',{name:spec.aiImages,exact:true}).click()
      }
    }
    page.on('response',r=>{
      const u = new URL(r.url())
      if (/upload|asset|save|setup-page/i.test(u.pathname) && r.request().method() !== 'GET')
        console.log(JSON.stringify({requestPath:u.pathname,status:r.status(),method:r.request().method()}))
    })
    await kdpThrottle()
    console.log(JSON.stringify({after:await sendPrintFile(page,fileInput,spec)}))
  },{headless:false,access:dryRun?'read':'draft'}))
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href)
  main().catch(e=>{console.error(e instanceof Error?e.message:String(e));process.exitCode=1})
