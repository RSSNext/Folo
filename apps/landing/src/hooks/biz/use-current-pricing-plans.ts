'use client'
import * as React from 'react'

import type { PricingPlan } from '~/lib/pricing-data'
import { fetchPricingPlans } from '~/lib/pricing-data'

/**
 * The page is a file with the plans of its build, so the browser asks for the current ones. When the
 * API does not answer, the page keeps those it came with.
 */
export const useCurrentPricingPlans = (plansOfBuild: PricingPlan[]) => {
  const [plans, setPlans] = React.useState(plansOfBuild)

  React.useEffect(() => {
    let cancelled = false

    const load = async () => {
      const currentPlans = await fetchPricingPlans()
      if (currentPlans && !cancelled) setPlans(currentPlans)
    }

    void load()

    return () => {
      cancelled = true
    }
  }, [])

  return plans
}
