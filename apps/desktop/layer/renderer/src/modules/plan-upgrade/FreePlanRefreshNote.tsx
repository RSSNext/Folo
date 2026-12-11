import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipTrigger,
} from "@follow/components/ui/tooltip/index.jsx"
import { UserRole } from "@follow/constants"
import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import { useQuery } from "@tanstack/react-query"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"

import { useIsInMASReview, useIsPaymentEnabled, useServerConfigs } from "~/atoms/server-configs"
import { followClient } from "~/lib/api-client"

import { openPlanPage } from "./plan-selection"

/**
 * An item of a feed's info row saying the free plan updates the feed only every few hours, as no
 * paid account follows it, which otherwise reads as a dead feed. Links to Plus, which updates it
 * every hour or two.
 */
export const FreePlanRefreshNote = ({ feedId }: { feedId: string }) => {
  const { t } = useTranslation()
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const isInMASReview = useIsInMASReview()
  const isFree = role === UserRole.Free || role === UserRole.Trial
  const plusRefreshHours = (useServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY?.paidFeedRefreshHours[UserRole.Plus] ?? { min: 1, max: 2 }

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
    <div className="flex items-center gap-1.5">
      <i className="i-mgc-time-cute-re" />
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <span className="cursor-default">{t("feed_form.free_plan_refresh", { hours })}</span>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent className="max-w-72">
            {t("feed_form.free_plan_refresh_reason", { hours, ...plusRefreshHours })}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
      <span className="text-text-quaternary">·</span>
      <button
        type="button"
        className="font-medium text-accent hover:underline"
        onClick={() => openPlanPage({ plan: "plus", source: "feed_refresh" })}
      >
        {t("feed_form.free_plan_refresh_cta")}
      </button>
    </div>
  )
}
