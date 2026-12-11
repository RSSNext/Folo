import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { UpgradeRequirement } from "@follow/utils/upgrade"
import { describeUpgrade, getUpgradeFeature, recommendPlanForUpgrade } from "@follow/utils/upgrade"
import { t } from "i18next"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { View } from "react-native"

import { getIsPaymentEnabled, useServerConfigs } from "@/src/atoms/server-configs"
import { Text } from "@/src/components/ui/typography/Text"
import type { DialogComponent } from "@/src/lib/dialog"
import { Dialog } from "@/src/lib/dialog"

import { useBillingStatus } from "../settings/routes/billing-status"
import { navigateToPlanScreen } from "../settings/routes/navigateToPlanScreen"

type UpgradeDialogPayload = {
  /** What the server refused, which picks the copy and the plan to offer */
  requirement?: UpgradeRequirement | null
  /** What led here, for the analytics; the refused feature by default */
  source?: string
  title?: string
  message?: string
}

const defaultPayload: UpgradeDialogPayload = {}
let currentPayload: UpgradeDialogPayload = defaultPayload

const getPayload = () => currentPayload

export const showUpgradeRequiredDialog = (payload?: UpgradeDialogPayload) => {
  if (!getIsPaymentEnabled()) {
    return
  }

  const requirement = payload?.requirement ?? null
  if (requirement) {
    tracker.limitHit({
      feature: getUpgradeFeature(requirement) ?? "unknown",
      code: requirement.code,
      limit: typeof requirement.limitValue === "number" ? requirement.limitValue : undefined,
      role: requirement.role,
    })
  }

  currentPayload = {
    requirement,
    source: payload?.source,
    title: payload?.title,
    message: payload?.message,
  }
  Dialog.show(UpgradeRequiredDialog)
}

const UpgradeRequiredDialog: DialogComponent = () => {
  const ctx = Dialog.useDialogContext()
  const { t: tSettings } = useTranslation("settings")
  const payload = getPayload()
  const role = useUserRole()
  const plans = useServerConfigs()?.PAYMENT_PLAN_LIST ?? []
  const currentTier = plans.find((plan) => plan.role === role)?.tier ?? 0
  const plan = recommendPlanForUpgrade(plans, payload.requirement, currentTier)
  const { data: billingStatus } = useBillingStatus()
  // The Stripe trial; App Store and Google Play show their own on the plan screen
  const trialDays = billingStatus?.trialEligible ? billingStatus.trialDays : null

  const described = describeUpgrade(payload.requirement, plan, (key, options) =>
    tSettings(key as "subscription.actions.upgrade", options),
  )
  const source = payload.source ?? described.feature ?? "upgrade_required"

  useEffect(() => {
    tracker.paywallView({ source, role: role ?? undefined })
    return () => {
      currentPayload = defaultPayload
    }
  }, [role, source])

  const known = !!payload.requirement
  const title = known
    ? described.title
    : payload.title?.trim() || tSettings("subscription.actions.upgrade")
  const description = known
    ? described.description
    : payload.message?.trim() || tSettings("subscription.summary.free_description")

  return (
    <View className="gap-3">
      <Text className="text-base font-semibold text-label">{title}</Text>
      <Text className="text-sm leading-relaxed text-secondary-label">{description}</Text>
      {trialDays && plan ? (
        <Text className="text-sm leading-relaxed text-secondary-label">
          {tSettings("upgrade.trial", { plan: plan.name, days: trialDays })}
        </Text>
      ) : null}
      <Dialog.DialogConfirm
        onPress={() => {
          const planId = plan?.planID
          tracker.upgradeClick({
            source,
            plan: planId ?? "unknown",
            interval: "year",
            trial: !!trialDays,
          })
          ctx?.dismiss()
          setTimeout(() => {
            void navigateToPlanScreen({
              plan:
                planId === "basic" || planId === "plus" || planId === "pro" ? planId : undefined,
              source,
            })
          }, 16)
        }}
      />
    </View>
  )
}

UpgradeRequiredDialog.id = "upgrade-required-dialog"
UpgradeRequiredDialog.confirmText = t("settings:subscription.actions.upgrade")
