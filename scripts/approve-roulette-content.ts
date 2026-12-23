/** Kept for its title id. scripts/approve-proof.ts does this for any title. */
import { withKdpPage } from '../server/src/kdpMetadata.js'
import { openContentPage } from '../server/src/kdpContentUpdate.js'
import { approvePrintProof, readContentFileStatus } from '../server/src/kdpContentWait.js'

const titleId = 'WA2HX4P3E60'

await withKdpPage(
  async (page) => {
    await openContentPage(page, 'paperback', titleId)
    console.log('Before:', await readContentFileStatus(page))
    await approvePrintProof(page)
    console.log('Back on:', page.url())
  },
  { headless: false, access: 'draft' },
)
