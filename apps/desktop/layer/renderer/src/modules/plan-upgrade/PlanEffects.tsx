import { Button } from "@follow/components/ui/button/index.js"
import { isFreeRole } from "@follow/constants"
import type { SummaryLimit } from "@follow/store/summary/store"
import { setSummaryLimit, useSummaryStore } from "@follow/store/summary/store"
import {
  setFreeTranslationAllowance,
  setTranslationRefusalHandler,
} from "@follow/store/translation/store"
import { useHasFreeTranslationTrial, useUserRole, useWhoami } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import type { PaymentPlan } from "~/atoms/server-configs"
import { getServerConfigs, useIsPaymentEnabled } from "~/atoms/server-configs"
import { billingStatusQueryKey, useBillingStatus } from "~/queries/billing"

import { checkoutMemory } from "./checkout-memory"
import { presentUpgradeRequired } from "./present-upgrade"
import { carryOverTranslationTrial } from "./translation-trial"

const UNLIMITED = Number.MAX_SAFE_INTEGER
const lastRoleKey = (userId: string) => `folo:last-plan-role:${userId}`
const translationLimitNoticeKey = (userId: string) => `folo:translation-limit-notice:${userId}`
const summaryLimitKey = (userId: string) => `folo:summary-limit:${userId}`

const readSummaryLimit = (userId: string): SummaryLimit | null => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(summaryLimitKey(userId)) ?? "null")
    if (
      typeof saved === "object" &&
      saved !== null &&
      "day" in saved &&
      typeof saved.day === "string" &&
      "requirement" in saved &&
      typeof saved.requirement === "object" &&
      saved.requirement !== null
    ) {
      return saved as SummaryLimit
    }
  } catch {
    // Unreadable storage counts as no limit
  }
  return null
}

const tierOf = (role: string | null | undefined) =>
  getServerConfigs()?.PAYMENT_PLAN_LIST.find((plan) => plan.role === role)?.tier ?? 0

const PurchaseSuccessContent = ({ plan, dismiss }: { plan: PaymentPlan; dismiss: () => void }) => {
  const { t } = useTranslation("settings")
  const policy = (getServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY
  const limit = plan.limit as Record<string, unknown>
  const format = (value: unknown) =>
    typeof value === "number"
      ? value >= UNLIMITED
        ? t("rsshub.table.unlimited")
        : new Intl.NumberFormat().format(value)
      : ""
  const items = [
    "MAX_SUBSCRIPTIONS",
    "MAX_RSSHUB_SUBSCRIPTIONS",
    "MAX_AI_ENTRY_SUMMARY_PER_DAY",
    "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
  ]
    .filter((key) => typeof limit[key] === "number" && (limit[key] as number) > 0)
    .map(
      (key) =>
        `${t(`plan.features.${key}` as "plan.features.MAX_SUBSCRIPTIONS")}: ${format(limit[key])}`,
    )
  if (policy) {
    const refreshHours = policy.paidFeedRefreshHours[plan.role]
    items.unshift(
      ...(refreshHours
        ? [
            `${t("plan.policy.refresh")}: ${t("plan.policy.refresh_range", { min: refreshHours.min, max: refreshHours.max })}`,
          ]
        : []),
      `${t("plan.policy.timeline")}: ${t("plan.policy.days", { days: policy.paidTimelineRetentionDays })}`,
    )
  }

  return (
    <div className="flex w-[400px] max-w-full flex-col gap-4 p-1">
      <div className="space-y-2">
        <h2 className="flex items-center gap-2 text-base font-semibold text-text">
          <i className="i-mgc-celebrate-cute-re text-accent" />
          {t("plan.success.title", { plan: plan.name })}
        </h2>
        <p className="text-sm text-text-secondary">{t("plan.success.unlocked")}</p>
        <ul className="list-inside list-disc space-y-1 text-sm text-text-secondary">
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      <div className="flex justify-end">
        <Button onClick={dismiss}>{t("plan.success.cta")}</Button>
      </div>
    </div>
  )
}

/**
 * A plan that went up, however it was bought (Stripe's checkout, a store, another device), gets a
 * welcome listing what it unlocked, wherever the user is when the app notices.
 */
export const PlanEffects = () => {
  const userId = useWhoami()?.id
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const queryClient = useQueryClient()
  const { data: billingStatus } = useBillingStatus()

  const { t } = useTranslation("settings")

  useEffect(() => {
    setFreeTranslationAllowance(billingStatus?.freeTranslationAllowance)
  }, [billingStatus?.freeTranslationAllowance])

  // A used-up summary quota holds until the UTC day ends, across reloads too: a page load opens
  // an article, and the AI panel asks for its summary
  useEffect(() => {
    if (!userId) return
    setSummaryLimit(readSummaryLimit(userId))
    return useSummaryStore.subscribe((state, previous) => {
      if (state.limit === previous.limit) return
      try {
        if (state.limit) {
          localStorage.setItem(summaryLimitKey(userId), JSON.stringify(state.limit))
        } else {
          localStorage.removeItem(summaryLimitKey(userId))
        }
      } catch {
        // Without storage it holds for the session
      }
    })
  }, [userId])

  // A plan bought while the app runs keeps the translations the free plan's trial made. Not one
  // seen at launch: a setting changed before the account's settings sync could hide another
  // device's newer ones, as the settings tab syncs as a whole.
  const hasFreeTranslationTrial = useHasFreeTranslationTrial()
  const wasInTranslationTrialRef = useRef(false)
  useEffect(() => {
    if (!role) {
      wasInTranslationTrialRef.current = false
      return
    }
    if (hasFreeTranslationTrial) {
      wasInTranslationTrialRef.current = true
      return
    }
    if (wasInTranslationTrialRef.current && !isFreeRole(role)) {
      wasInTranslationTrialRef.current = false
      carryOverTranslationTrial()
    }
  }, [hasFreeTranslationTrial, role, userId])

  useEffect(() => {
    // A translation the plan refused, such as once the day's quota is used up, would otherwise
    // just never come
    setTranslationRefusalHandler((requirement) => {
      // Once a day for each account, across reloads too: a page load opens an article on its own
      if (userId) {
        const today = new Date().toISOString().slice(0, 10)
        try {
          if (localStorage.getItem(translationLimitNoticeKey(userId)) === today) return
          localStorage.setItem(translationLimitNoticeKey(userId), today)
        } catch {
          // Without storage it shows once a session
        }
      }
      if (!presentUpgradeRequired(requirement, { source: "translation_limit" })) {
        toast.info(t("upgrade.title.MAX_AI_ENTRY_TRANSLATION_PER_DAY"))
      }
    })
    return () => setTranslationRefusalHandler(null)
  }, [t, userId])

  useEffect(() => {
    if (!userId || !role || !isPaymentEnabled) return

    let previous: string | null = null
    try {
      previous = localStorage.getItem(lastRoleKey(userId))
      localStorage.setItem(lastRoleKey(userId), role)
    } catch {
      return
    }
    // The first sight of an account only records its plan
    if (!previous || previous === role || tierOf(role) <= tierOf(previous)) return

    const plan = getServerConfigs()?.PAYMENT_PLAN_LIST.find((item) => item.role === role)
    if (!plan) return
    const checkout = checkoutMemory.last(userId)
    checkoutMemory.forget(userId)
    tracker.purchaseSuccess({
      plan: plan.planID ?? role,
      previousRole: previous,
      source: checkout?.source,
      interval: checkout?.interval,
    })
    void queryClient.invalidateQueries({ queryKey: billingStatusQueryKey })
    window.presentModal({
      title: "",
      content: ({ dismiss }) => <PurchaseSuccessContent plan={plan} dismiss={dismiss} />,
      clickOutsideToDismiss: true,
    })
  }, [isPaymentEnabled, queryClient, role, userId])

  return null
}
