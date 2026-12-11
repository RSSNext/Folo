import { UserRole } from "@follow/constants"
import { useUserRole } from "@follow/store/user/hooks"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import { useTranslation } from "react-i18next"

import { useIsInMASReview, useIsPaymentEnabled, useServerConfigs } from "~/atoms/server-configs"

import { openPlanPage } from "./plan-selection"

/** At the end of a free account's timeline: how much history the free plan keeps */
export const TimelineRetentionNote = () => {
  const { t } = useTranslation()
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const isInMASReview = useIsInMASReview()
  const policy = (useServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY

  if (!policy || !isPaymentEnabled || isInMASReview) return null
  if (role !== UserRole.Free && role !== UserRole.Trial) return null

  return (
    <p className="px-4 pb-6 text-center text-xs leading-relaxed text-text-tertiary">
      {t("entry_list.free_retention_note", {
        freeDays: policy.freeTimelineRetentionDays,
        paidDays: policy.paidTimelineRetentionDays,
      })}{" "}
      <button
        type="button"
        className="cursor-button text-accent hover:opacity-80"
        onClick={() => openPlanPage({ source: "timeline_end" })}
      >
        {t("entry_list.free_retention_cta")}
      </button>
    </p>
  )
}
