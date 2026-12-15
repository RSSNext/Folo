import { afterEach, describe, expect, it, vi } from 'vitest'

import { LANDING_METRICS, TRUSTED_RESEARCH_INSTITUTIONS } from './landing-data'

describe('TRUSTED_RESEARCH_INSTITUTIONS', () => {
  it('keeps the QS-sorted top 10 institutions stable', () => {
    expect(TRUSTED_RESEARCH_INSTITUTIONS).toHaveLength(10)
    expect(TRUSTED_RESEARCH_INSTITUTIONS.map((item) => item.name)).toEqual([
      'MIT',
      'Stanford',
      'Oxford',
      'Harvard',
      'Cambridge',
      'NUS',
      'UCL',
      'NTU Singapore',
      'Peking University',
      'UPenn',
    ])
  })
})

describe('landing data request deadlines', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('renders the fallback hero when the trending request stalls', async () => {
    vi.useFakeTimers()
    vi.stubEnv('NODE_ENV', 'production')
    vi.resetModules()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, options: RequestInit) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => {
                reject(new DOMException('Request aborted', 'AbortError'))
              },
              { once: true },
            )
          }),
      ),
    )

    const data = await import('./landing-data')
    const result = data.getHeroTimelineItems('en')
    await vi.advanceTimersByTimeAsync(5000)

    const heroItems = await result
    expect(heroItems.length).toBeGreaterThanOrEqual(8)
    expect(heroItems[0]).toMatchObject({
      title: 'OpenAI News',
      href: 'https://openai.com/news',
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the deadline after a successful response', async () => {
    vi.useFakeTimers()
    vi.stubEnv('NODE_ENV', 'production')
    vi.resetModules()
    const data = await import('./landing-data')
    const feeds = Array.from({ length: 8 }, (_, index) => ({
      feed: {
        title: `Feed ${index}`,
        siteUrl: `https://site${index}.example.com`,
        url: `https://site${index}.example.com/feed`,
      },
      analytics: { subscriptionCount: 100 - index },
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 0, data: feeds })),
    )

    const heroItems = await data.getHeroTimelineItems('en')
    expect(heroItems.map((item) => item.title)).toEqual(
      feeds.map((entry) => entry.feed.title),
    )
    expect(fetch).toHaveBeenCalledWith(
      'https://api.folo.is/trending/feeds?range=30d&limit=40&language=eng',
      expect.anything(),
    )
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('LANDING_METRICS', () => {
  it('keeps the fixed production snapshot', () => {
    expect(LANDING_METRICS).toEqual({ feeds: 1267577, entries: 300849952 })
  })
})
