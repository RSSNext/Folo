import { describe, expect, it } from 'vitest'

import config from './cloudflare.config'

describe('landing Worker config', () => {
  // A request that runs Worker code counts towards the account's daily allowance, one for a file does
  // not. With code behind the files, a wave of requests for missing pages could use the day's
  // allowance up for every other Worker.
  it.each(['production', 'dev'])('deploys files only in %s mode', (mode) => {
    const { worker } = config({ mode, isPreview: false })

    expect(worker).not.toHaveProperty('entrypoint')
    expect(worker.assets).toEqual({
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: '404-page',
    })
  })
})
