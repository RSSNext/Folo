import { UserRole } from "@follow/constants"
import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import { useQuery } from "@tanstack/react-query"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"

import { useIsInMASReview, useIsPaymentEnabled } from "~/atoms/server-configs"
import { followClient } from "~/lib/api-client"

import { openPlanPage } from "./plan-selection"

/**
 * Says why a feed a free account reads updates slowly: no paid account follows it, so the free
 * plan refreshes it only every few hours, which otherwise reads as a dead feed. Offers the plans,
 * which refresh every feed in real time.
 */
export const FreePlanRefreshNote = ({ feedId }: { feedId: string }) => {
  const { t } = useTranslation()
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const isInMASReview = useIsInMASReview()
  const isFree = role === UserRole.Free || role === UserRole.Trial

  const { data: hours } = useQuery({
    queryKey: ["billing", "feedRefresh", feedId],
    queryFn: async () => {
      const response = await followClient.request<{
        code: number
        data: { freePlanRefreshHours: number | null }
      }>(`/billing/feed-refresh?feedId=${encodeURIComponent(feedId)}`)
      return response.data.freePlanRefreshHours
    },
    enabled: isFree && isPaymentEnabled && !isInMASReview,
    staleTime: 10 * 60 * 1000,
    retry: false,
  })

  const visible = !!hours && isFree
  useEffect(() => {
    if (visible) tracker.paywallView({ source: "feed_refresh", role: role ?? undefined })
  }, [role, visible])

  if (!visible) return null

  return (
    <div className="mt-2 flex items-start gap-1.5 pl-10 text-callout text-text-secondary">
      <i className="i-mgc-time-cute-re mt-0.5 shrink-0" />
      <span>
        {t("feed_form.free_plan_refresh", { hours })}{" "}
        <button
          type="button"
          className="font-medium text-accent hover:underline"
          onClick={() => openPlanPage({ plan: "plus", source: "feed_refresh" })}
        >
          {t("feed_form.free_plan_refresh_cta")}
        </button>
      </span>
    </div>
  )
}
