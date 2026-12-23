import type { AddressInfo } from 'node:net'
import { app } from './app.js'
import { loadOrCreateApiToken } from './apiToken.js'
import { ALLOWED_ORIGINS, API_TOKEN, API_TOKEN_FILE, BIND_HOST, PORT } from './config.js'
import { assertSafeStart, setRuntimeToken } from './httpAuth.js'

assertSafeStart()

// Created here, not on import, so that loading the app in a test touches no files.
if (!API_TOKEN) setRuntimeToken((await loadOrCreateApiToken(API_TOKEN_FILE)).token)

const server = app.listen(PORT, BIND_HOST, () => {
  const { address, port } = server.address() as AddressInfo
  console.log(`KDP sync server listening on http://${address}:${port}, this machine only`)
  console.log(`  api token: required, from ${API_TOKEN ? 'KDP_API_TOKEN' : API_TOKEN_FILE}`)
  console.log(
    `  cross-origin: ${
      ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS.join(', ') : 'refused'
    }`,
  )
  console.log('  publish/unpublish/delete/archive/approve-proof: one-time approval required')
})
