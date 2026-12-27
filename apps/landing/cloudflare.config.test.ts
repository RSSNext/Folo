import { describe, expect, it } from 'vitest'

import config from './cloudflare.config'

describe('landing Worker config', () => {
  // Without the flag, the pages' fetches to api.folo.is (same zone) skip the API Worker and fail.
  it.each(['production', 'dev'])(
    'sends same-zone fetches through the front door in %s mode',
    (mode) => {
      expect(
        config({ mode, isPreview: false }).worker.compatibilityFlags,
      ).toContain('global_fetch_strictly_public')
    },
  )
})
