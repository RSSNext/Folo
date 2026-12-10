import { useIsLoggedIn } from "@follow/store/user/hooks"
import type { BillingStatus } from "@follow/utils/upgrade"
import { useQuery } from "@tanstack/react-query"

import { useIsPaymentEnabled } from "~/atoms/server-configs"
import { followClient } from "~/lib/api-client"

export const billingStatusQueryKey = ["billingStatus"] as const

/**
 * What the plan pitch needs to know about the account: the trial, an unpaid renewal, the free
 * plan's first week and a yearly switch. Undefined while it loads, or when the server is too old
 * to answer, which the pitch takes as nothing known.
 */
export const useBillingStatus = () => {
  const isLoggedIn = useIsLoggedIn()
  const isPaymentEnabled = useIsPaymentEnabled()
  return useQuery({
    queryKey: billingStatusQueryKey,
    queryFn: async () => {
      const response = await followClient.request<{ code: number; data: BillingStatus }>(
        "/billing/status",
      )
      return response.data
    },
    enabled: isLoggedIn && isPaymentEnabled,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
}
