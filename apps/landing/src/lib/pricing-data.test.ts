import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('pricing plans', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.resetModules()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  const answerWith = (answer: () => Response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer()),
    )
    return import('./pricing-data')
  }

  it('gives the current plans to the build and to the browser', async () => {
    const plans = [{ name: 'Basic', priceInDollars: 5 }]
    const { fetchPricingPlans, getPricingPlans } = await answerWith(() =>
      Response.json({ code: 0, data: { PAYMENT_PLAN_LIST: plans } }),
    )

    expect(await fetchPricingPlans()).toEqual(plans)
    expect(await getPricingPlans()).toEqual(plans)
  })

  // The browser then keeps the plans that the page came with, which are newer than the fallback
  it.each([
    ['an error', () => new Response('', { status: 503 })],
    ['no plans', () => Response.json({ data: { PAYMENT_PLAN_LIST: [] } })],
  ])('tells the browser nothing after %s', async (_, answer) => {
    const { fetchPricingPlans, getPricingPlans } = await answerWith(answer)

    expect(await fetchPricingPlans()).toBeNull()
    expect((await getPricingPlans()).map((plan) => plan.name)).toEqual([
      'Free',
      'Basic',
      'Plus',
      'Pro',
    ])
  })
})
