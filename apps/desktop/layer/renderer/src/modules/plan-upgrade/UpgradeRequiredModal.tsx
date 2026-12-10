import { Button } from "@follow/components/ui/button/index.js"
import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { UpgradeRequirement } from "@follow/utils/upgrade"
import {
  describeUpgrade,
  recommendPlanForUpgrade,
  REDUCIBLE_UPGRADE_FEATURES,
} from "@follow/utils/upgrade"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"

import { useServerConfigs } from "~/atoms/server-configs"
import { showSettings } from "~/modules/settings/modal/use-setting-modal-hack"
import { useBillingStatus } from "~/queries/billing"

import { openPlanPage } from "./plan-selection"

export const UpgradeRequiredModalContent = ({
  requirement,
  source,
  dismiss,
}: {
  requirement: UpgradeRequirement | null
  /** What led here, for the analytics; the refused feature by default */
  source?: string
  dismiss: () => void
}) => {
  const { t } = useTranslation("settings")
  const role = useUserRole()
  const plans = useServerConfigs()?.PAYMENT_PLAN_LIST ?? []
  const currentTier = plans.find((plan) => plan.role === role)?.tier ?? 0
  const plan = recommendPlanForUpgrade(plans, requirement, currentTier)
  const { data: billingStatus } = useBillingStatus()
  const trialDays = billingStatus?.trialEligible ? billingStatus.trialDays : null

  const { feature, title, description } = describeUpgrade(requirement, plan, (key, options) =>
    t(key as "upgrade.title.default", options),
  )
  const pitchSource = source ?? feature ?? "upgrade_required"

  useEffect(() => {
    tracker.paywallView({ source: pitchSource, role: role ?? undefined })
  }, [pitchSource, role])

  return (
    <div className="flex w-[420px] max-w-full flex-col gap-4 p-1">
      <div className="flex items-start gap-3">
        <i className="i-mgc-power-outline mt-0.5 size-5 shrink-0 text-accent" />
        <div className="space-y-2">
          <h2 className="text-base font-semibold text-text">{title}</h2>
          <p className="text-sm leading-relaxed text-text-secondary">{description}</p>
          {trialDays && plan ? (
            <p className="text-sm leading-relaxed text-text-secondary">
              {t("upgrade.trial", { plan: plan.name, days: trialDays })}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex justify-end gap-2">
        {feature && REDUCIBLE_UPGRADE_FEATURES.has(feature) && (
          <Button
            variant="ghost"
            onClick={() => {
              dismiss()
              showSettings({ tab: "feeds" })
            }}
          >
            {t("upgrade.cta.manage_feeds")}
          </Button>
        )}
        <Button variant="outline" onClick={dismiss}>
          {t("upgrade.cta.later")}
        </Button>
        <Button
          onClick={() => {
            const planId = plan?.planID
            tracker.upgradeClick({
              source: pitchSource,
              plan: planId ?? "unknown",
              interval: "year",
              trial: !!trialDays,
            })
            dismiss()
            openPlanPage({
              plan:
                planId === "basic" || planId === "plus" || planId === "pro" ? planId : undefined,
              source: pitchSource,
            })
          }}
        >
          {trialDays
            ? t("upgrade.cta.trial")
            : t("upgrade.cta.see_plan", { plan: plan?.name ?? "" })}
        </Button>
      </div>
    </div>
  )
}
