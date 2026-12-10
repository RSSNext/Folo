import { useUserRole, useWhoami } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { useIsInMASReview, useServerConfigs } from "~/atoms/server-configs"
import { useBillingStatus } from "~/queries/billing"

import { openPlanPage } from "./plan-selection"

const DAY = 24 * 60 * 60 * 1000
/** The notice that the first week ended shows for this long after it did */
const GRACE_NOTICE_DAYS = 14
const dismissedKey = (userId: string, notice: string) =>
  `folo:plan-notice-dismissed:${notice}:${userId}`

const isDismissed = (userId: string, notice: string) => {
  try {
    return localStorage.getItem(dismissedKey(userId, notice)) === "1"
  } catch {
    return false
  }
}

/**
 * A notice above the subscription list for what the plan just changed: a paid plan that ended
 * because its payment didn't go through, or a new free account's first week with real-time
 * updates that just ended.
 */
export const PlanNotice = () => {
  const { t } = useTranslation()
  const userId = useWhoami()?.id
  const role = useUserRole()
  const isInMASReview = useIsInMASReview()
  const policy = (useServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY
  const { data: status } = useBillingStatus()
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({})

  const graceEndsAt = status?.freeTierGraceEndsAt
    ? new Date(status.freeTierGraceEndsAt).getTime()
    : null
  const now = Date.now()
  const notice = (() => {
    if (!userId || isInMASReview || !status) return null
    if (status.unpaidRenewal) return "unpaid_renewal"
    if (graceEndsAt && graceEndsAt <= now && now - graceEndsAt < GRACE_NOTICE_DAYS * DAY)
      return "grace_ended"
    return null
  })()
  const visible = !!notice && !!userId && !dismissed[notice] && !isDismissed(userId, notice)

  useEffect(() => {
    if (visible && notice) tracker.paywallView({ source: notice, role: role ?? undefined })
  }, [notice, role, visible])

  if (!visible || !notice || !userId) return null

  const dismiss = () => {
    try {
      localStorage.setItem(dismissedKey(userId, notice), "1")
    } catch {
      // Dismissed for this session only
    }
    setDismissed((current) => ({ ...current, [notice]: true }))
  }

  const planName = status?.unpaidRenewal
    ? status.unpaidRenewal.plan.charAt(0).toUpperCase() + status.unpaidRenewal.plan.slice(1)
    : "Plus"
  const message =
    notice === "unpaid_renewal"
      ? t("plan_notice.unpaid_renewal", { plan: planName })
      : t("plan_notice.grace_ended", { hours: policy?.freeOnlyFeedRefreshIntervalHours ?? 12 })
  const action =
    notice === "unpaid_renewal"
      ? t("plan_notice.unpaid_renewal_cta")
      : status?.trialEligible
        ? t("plan_notice.try_free", { plan: "Plus" })
        : t("plan_notice.see_plans")

  return (
    <div className="mx-2 my-1 flex items-start gap-2 rounded-md border border-orange/30 bg-orange/10 px-2 py-2 text-xs leading-snug text-text">
      <button
        type="button"
        className="flex-1 text-left"
        onClick={() => {
          openPlanPage({ plan: notice === "unpaid_renewal" ? undefined : "plus", source: notice })
        }}
      >
        <span className="text-text-secondary">{message}</span>{" "}
        <span className="font-medium text-accent">{action}</span>
      </button>
      <button
        type="button"
        aria-label={t("plan_notice.dismiss")}
        className="shrink-0 text-text-tertiary hover:text-text-secondary"
        onClick={dismiss}
      >
        <i className="i-mgc-close-cute-re" />
      </button>
    </div>
  )
}
