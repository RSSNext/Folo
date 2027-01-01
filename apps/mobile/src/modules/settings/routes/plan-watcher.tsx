import { isFreeRole, UserRole } from "@follow/constants"
import {
  setFreeTranslationAllowance,
  setTranslationRefusalHandler,
} from "@follow/store/translation/store"
import { useHasFreeTranslationTrial, useUserRole, useWhoami } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import type { StatusConfigs } from "@follow-app/client-sdk"
import { t } from "i18next"
import { useEffect, useRef } from "react"
import { View } from "react-native"

import {
  getIsPaymentEnabled,
  getServerConfigs,
  useIsPaymentEnabled,
} from "@/src/atoms/server-configs"
import { Text } from "@/src/components/ui/typography/Text"
import type { DialogComponent } from "@/src/lib/dialog"
import { Dialog } from "@/src/lib/dialog"
import { kv } from "@/src/lib/kv"
import { getMobileBillingProvider } from "@/src/lib/payment"
import { queryClient } from "@/src/lib/query-client"
import { toast } from "@/src/lib/toast"
import { showUpgradeRequiredDialog } from "@/src/modules/dialogs/UpgradeRequiredDialog"

import { carryOverTranslationTrial } from "../translation-trial"
import { billingStatusQueryKey, useBillingStatus } from "./billing-status"
import { checkoutMemory } from "./checkout-memory"
import { navigateToPlanScreen } from "./navigateToPlanScreen"

type PaymentPlan = NonNullable<StatusConfigs["PAYMENT_PLAN_LIST"]>[number]

const DAY = 24 * 60 * 60 * 1000
/** The notice that the first week ended is shown within this long after it did */
const GRACE_NOTICE_DAYS = 14
const UNLIMITED = Number.MAX_SAFE_INTEGER

const tierOf = (role: string | null | undefined) =>
  getServerConfigs()?.PAYMENT_PLAN_LIST?.find((plan) => plan.role === role)?.tier ?? 0

const readKV = (key: string) => {
  try {
    return kv.getSync(key)
  } catch {
    return null
  }
}

const writeKV = (key: string, value: string) => {
  try {
    kv.setSync(key, value)
    return true
  } catch {
    return false
  }
}

// One message dialog at a time; the payload lives here so the dialog component stays static
let notice: {
  title: string
  message: string
  lines?: string[]
  source?: string
  planId?: "basic" | "plus" | "pro"
} | null = null

const PlanMessageDialog: DialogComponent = () => {
  const ctx = Dialog.useDialogContext()
  const current = notice

  useEffect(
    () => () => {
      notice = null
    },
    [],
  )

  if (!current) return null

  return (
    <View className="gap-3">
      <Text className="text-base font-semibold text-label">{current.title}</Text>
      <Text className="text-sm leading-relaxed text-secondary-label">{current.message}</Text>
      {current.lines?.map((line) => (
        <Text key={line} className="text-sm leading-relaxed text-secondary-label">
          {`• ${line}`}
        </Text>
      ))}
      <Dialog.DialogConfirm
        onPress={() => {
          ctx?.dismiss()
          const { source, planId } = current
          if (!source) return
          setTimeout(() => {
            void navigateToPlanScreen({ plan: planId, source })
          }, 16)
        }}
      />
    </View>
  )
}
PlanMessageDialog.id = "plan-message-dialog"

const showPlanMessage = (
  message: NonNullable<typeof notice>,
  confirmText: string,
  cancelText?: string,
) => {
  notice = message
  Dialog.show(PlanMessageDialog, { override: { confirmText, cancelText } })
}

const describeUnlocked = (plan: PaymentPlan) => {
  const policy = (getServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY
  const limit = plan.limit as Record<string, unknown>
  const format = (value: unknown) =>
    typeof value === "number"
      ? value >= UNLIMITED
        ? t("settings:rsshub.table.unlimited")
        : new Intl.NumberFormat().format(value)
      : ""
  const lines = [
    "MAX_SUBSCRIPTIONS",
    "MAX_RSSHUB_SUBSCRIPTIONS",
    "MAX_AI_ENTRY_SUMMARY_PER_DAY",
    "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
  ]
    .filter((key) => typeof limit[key] === "number" && (limit[key] as number) > 0)
    .map(
      (key) =>
        `${t(`settings:plan.features.${key}` as "settings:plan.features.MAX_SUBSCRIPTIONS")}: ${format(limit[key])}`,
    )
  if (policy) {
    const refreshHours = policy.paidFeedRefreshHours[plan.role]
    lines.unshift(
      ...(refreshHours
        ? [
            `${t("settings:plan.policy.refresh")}: ${t("settings:plan.policy.refresh_range", { min: refreshHours.min, max: refreshHours.max })}`,
          ]
        : []),
      `${t("settings:plan.policy.timeline")}: ${t("settings:plan.policy.days", { days: policy.paidTimelineRetentionDays })}`,
    )
  }
  return lines
}

/**
 * Plan changes the app reacts to: a plan that went up, however it was bought, gets a welcome
 * listing what it unlocked; a Stripe plan that ended unpaid and a new free account's first week
 * that just ended each get one notice offering the plan page.
 */
export const usePlanWatcher = () => {
  const userId = useWhoami()?.id
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const { data: status } = useBillingStatus()

  useEffect(() => {
    setFreeTranslationAllowance(status?.freeTranslationAllowance)
  }, [status?.freeTranslationAllowance])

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
      // Once a day for each account, across launches too: opening the app reopens an article
      if (userId) {
        const key = `plan:translation-limit-notice:${userId}`
        const today = new Date().toISOString().slice(0, 10)
        if (readKV(key) === today) return
        writeKV(key, today)
      }
      if (getIsPaymentEnabled()) {
        showUpgradeRequiredDialog({ requirement, source: "translation_limit" })
      } else {
        toast.info(t("settings:upgrade.title.MAX_AI_ENTRY_TRANSLATION_PER_DAY"))
      }
    })
    return () => setTranslationRefusalHandler(null)
  }, [userId])

  useEffect(() => {
    if (!userId || !role || !isPaymentEnabled) return
    const key = `plan:last-role:${userId}`
    const previous = readKV(key)
    writeKV(key, role)
    // The first sight of an account only records its plan
    if (!previous || previous === role || tierOf(role) <= tierOf(previous)) return

    const plan = getServerConfigs()?.PAYMENT_PLAN_LIST?.find((item) => item.role === role)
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
    showPlanMessage(
      {
        title: t("settings:plan.success.title", { plan: plan.name }),
        message: t("settings:plan.success.unlocked"),
        lines: describeUnlocked(plan),
      },
      t("settings:plan.success.cta"),
    )
  }, [isPaymentEnabled, role, userId])

  useEffect(() => {
    if (!userId || !status || !isPaymentEnabled) return

    // Paying the invoice happens on Stripe's page, which only builds that sell through Stripe open
    if (status.unpaidRenewal && getMobileBillingProvider() === "stripe") {
      const key = `plan:notice:unpaid:${userId}:${status.unpaidRenewal.endedAt}`
      if (readKV(key) || !writeKV(key, "1")) return
      const planName =
        status.unpaidRenewal.plan.charAt(0).toUpperCase() + status.unpaidRenewal.plan.slice(1)
      tracker.paywallView({ source: "unpaid_renewal", role: role ?? undefined })
      showPlanMessage(
        {
          title: t("settings:plan.notice.unpaid_renewal.title", { plan: planName }),
          message: t("settings:plan.notice.unpaid_renewal.message"),
          source: "unpaid_renewal",
        },
        t("settings:plan.notice.cta.pay"),
        t("settings:upgrade.cta.later"),
      )
      return
    }

    const graceEndsAt = status.freeTierGraceEndsAt
      ? new Date(status.freeTierGraceEndsAt).getTime()
      : null
    const now = Date.now()
    if (graceEndsAt && graceEndsAt <= now && now - graceEndsAt < GRACE_NOTICE_DAYS * DAY) {
      const key = `plan:notice:grace:${userId}`
      if (readKV(key) || !writeKV(key, "1")) return
      const policy = (getServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
        ?.FREE_TIER_POLICY
      tracker.paywallView({ source: "grace_ended", role: role ?? undefined })
      showPlanMessage(
        {
          title: t("settings:plan.notice.grace_ended.title"),
          message: t("settings:plan.notice.grace_ended.message", {
            hours: policy?.freeOnlyFeedRefreshIntervalHours ?? 12,
            days: policy?.freeTimelineRetentionDays ?? 7,
            ...(policy?.paidFeedRefreshHours[UserRole.Plus] ?? { min: 1, max: 2 }),
          }),
          source: "grace_ended",
          planId: "plus",
        },
        status.trialEligible
          ? t("settings:upgrade.cta.trial")
          : t("settings:upgrade.cta.see_plan", { plan: "Plus" }),
        t("settings:upgrade.cta.later"),
      )
    }
  }, [isPaymentEnabled, role, status, userId])
}
