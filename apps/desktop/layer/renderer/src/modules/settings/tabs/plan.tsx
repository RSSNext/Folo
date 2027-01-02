import { Button } from "@follow/components/ui/button/index.js"
import { SegmentGroup, SegmentItem } from "@follow/components/ui/segment/index.jsx"
import { isFreeRole, UserRole } from "@follow/constants"
import { DEEPLINK_SCHEME, IN_ELECTRON } from "@follow/shared"
import { env } from "@follow/shared/env.desktop"
import {
  useFreeTranslationAllowance,
  useHasFreeTranslationTrial,
  useUserRole,
  useWhoami,
} from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type {
  BillingInterval,
  BillingStatus,
  FreeTierPolicy,
  PlanSelection,
} from "@follow/utils/upgrade"
import { getInitialInterval } from "@follow/utils/upgrade"
import { cn } from "@follow/utils/utils"
import NumberFlow from "@number-flow/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { TFunction } from "i18next"
import type { ReactNode } from "react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import type { PaymentFeature, PaymentPlan } from "~/atoms/server-configs"
import { useIsPaymentEnabled, useServerConfigs } from "~/atoms/server-configs"
import { getI18n } from "~/i18n"
import { followClient } from "~/lib/api-client"
import { subscription } from "~/lib/auth"
import { checkoutMemory } from "~/modules/plan-upgrade/checkout-memory"
import { takePendingPlanSelection } from "~/modules/plan-upgrade/plan-selection"
import { billingStatusQueryKey, useBillingStatus } from "~/queries/billing"

const APPLE_SUBSCRIPTION_MANAGEMENT_URL = "https://apps.apple.com/account/subscriptions"
const GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL =
  "https://play.google.com/store/account/subscriptions?package=is.follow"
const ACTIVE_STRIPE_SUBSCRIPTION_EXISTS_ERROR_CODE = "ACTIVE_STRIPE_SUBSCRIPTION_EXISTS"

type BillingPortalResponse = {
  code: number
  data?: {
    url: string
  }
  message?: string
}

type ActiveSubscription = {
  source: "stripe" | "apple" | "google" | null
  plan: string | null
  status: string | null
  productId: string | null
  periodEnd: string | null
  trialEnd: string | null
  canManage: boolean
}

const AI_MODEL_SELECTION_VALUE_LABELS = {
  none: {
    translationKey: "plan.featureValues.AI_MODEL_SELECTION.none",
  },
  curated: {
    translationKey: "plan.featureValues.AI_MODEL_SELECTION.curated",
  },
  high_performance: {
    translationKey: "plan.featureValues.AI_MODEL_SELECTION.high_performance",
  },
} as const

const formatFeatureValue = (
  key: keyof PaymentFeature,
  value: PaymentFeature[keyof PaymentFeature] | null | undefined,
  t: TFunction<"settings">,
): string => {
  if (value == null || value === undefined) {
    return "—"
  }

  if (key === "AI_MODEL_SELECTION" && typeof value === "string") {
    const selectionValue =
      AI_MODEL_SELECTION_VALUE_LABELS[value as keyof typeof AI_MODEL_SELECTION_VALUE_LABELS]
    if (selectionValue) {
      return t(selectionValue.translationKey)
    }
  }

  if (typeof value === "boolean") {
    return value ? "✓" : "—"
  }

  if (value === Number.MAX_SAFE_INTEGER) {
    return t("rsshub.table.unlimited")
  }

  if (typeof value === "number") {
    return new Intl.NumberFormat("en", {
      notation: "compact",
      compactDisplay: "short",
      maximumFractionDigits: 1,
    }).format(value)
  }

  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(" ") : "—"
  }

  return value
}

/** A page of Stripe's customer portal to open at once; older servers open its first page */
type BillingPortalFlow = "payment_method_update"

const openStripeBillingPortal = async (flow?: BillingPortalFlow) => {
  // A payment method is asked for on the plan page, which shows then that it is there
  const returnUrl = flow
    ? `${env.VITE_WEB_URL}/settings/plan`
    : IN_ELECTRON
      ? env.VITE_WEB_URL
      : window.location.href
  const res = await fetch(`${env.VITE_API_URL}/billing/portal`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    credentials: "include",
    body: JSON.stringify({ returnUrl, flow }),
  })
  const data = (await res.json()) as BillingPortalResponse
  if (!res.ok || data.code !== 0 || !data.data?.url) {
    throw new Error(data.message || getI18n().t("settings:subscription.actions.manage_error"))
  }

  if (IN_ELECTRON) {
    window.open(data.data.url, "_blank")
    return
  }

  window.location.assign(data.data.url)
}

/**
 * Where Stripe's page leads back to. From a yearly checkout that is the plan page with the same
 * plan by the month, for whom a year at once was too much. Who pays by the month already and only
 * looked at the yearly price goes back to reading.
 */
const getCancelUrl = (plan: string, interval: BillingInterval, source: string) => {
  if (interval === "month" || source === "yearly_switch") return env.VITE_WEB_URL
  const params = new URLSearchParams({ plan, interval: "month", source: "left_yearly" })
  return `${env.VITE_WEB_URL}/settings/plan?${params}`
}

const useUpgradePlan = ({
  plan,
  annual,
  source,
  trial,
  initialInterval,
}: {
  plan: string | undefined
  annual: boolean
  /** What led to the plan page, kept with the checkout for attribution */
  source: string
  trial?: boolean
  /** The interval the plan page started with, which tells a choice from a default */
  initialInterval?: BillingInterval
}) => {
  const userId = useWhoami()?.id
  return useMutation({
    mutationFn: async () => {
      if (!plan) {
        return
      }

      const interval = annual ? "year" : "month"
      tracker.upgradeClick({ source, plan, interval, trial })
      tracker.checkoutStart({ source, plan, interval, store: "stripe" })
      checkoutMemory.remember(userId, { plan, interval, source })
      const res = await subscription.upgrade({
        plan,
        annual,
        successUrl: IN_ELECTRON ? `${DEEPLINK_SCHEME}refresh` : env.VITE_WEB_URL,
        cancelUrl: getCancelUrl(plan, interval, source),
        disableRedirect: IN_ELECTRON,
        metadata: { source, ...(initialInterval && { initial_interval: initialInterval }) },
      })
      if (res.error?.code === ACTIVE_STRIPE_SUBSCRIPTION_EXISTS_ERROR_CODE) {
        await openStripeBillingPortal()
        return
      }
      if (res.error) {
        tracker.purchaseFail({ plan, store: "stripe", reason: res.error.code ?? res.error.message })
        throw new Error(res.error.message)
      }
      if (IN_ELECTRON && res.data?.url) {
        window.open(res.data.url, "_blank")
      }
    },
    onError: (error) => {
      toast.error(error.message)
    },
  })
}

const useActiveSubscription = () => {
  const userId = useWhoami()?.id
  return useQuery({
    queryKey: ["billingSubscription"],
    queryFn: async () => {
      const response = await followClient.request<{ code: number; data: ActiveSubscription }>(
        "/billing/subscription",
      )
      return response.data
    },
    enabled: !!userId,
  })
}

const useBillingPortal = (flow?: BillingPortalFlow) => {
  return useMutation({
    mutationFn: () => openStripeBillingPortal(flow),
    onError: (error) => {
      toast.error(error.message)
    },
  })
}

export function SettingPlan() {
  const { t } = useTranslation("settings")
  const isPaymentEnabled = useIsPaymentEnabled()
  const role = useUserRole()
  // A paywall, a plan link or the landing page may have picked a plan and an interval
  const [selection] = useState<PlanSelection | null>(() => takePendingPlanSelection())
  const userId = useWhoami()?.id
  const [initialInterval] = useState(() =>
    getInitialInterval(
      selection,
      (!role || isFreeRole(role)) && checkoutMemory.hasLeftYearly(userId),
    ),
  )
  const [billingPeriod, setBillingPeriod] = useState<"monthly" | "yearly">(
    initialInterval === "month" ? "monthly" : "yearly",
  )
  const source = selection?.source ?? "plan_page"
  const { data: billingStatus } = useBillingStatus()

  const serverConfig = useServerConfigs()
  const plans = serverConfig?.PAYMENT_PLAN_LIST || []
  const currentPlan = plans.find((plan) => plan.role === role)
  const currentTier = currentPlan?.tier || 0

  useEffect(() => {
    if (isPaymentEnabled) tracker.paywallView({ source, role: role ?? undefined })
  }, [isPaymentEnabled, role, source])

  // Calculate average savings percentage across all paid plans
  const averageSavings = Math.round(
    plans
      .filter((plan) => plan.priceInDollars > 0 && plan.priceInDollarsAnnual > 0)
      .reduce((acc, plan) => {
        const monthlyTotal = plan.priceInDollars * 12
        const yearlyTotal = plan.priceInDollarsAnnual
        const savings = ((monthlyTotal - yearlyTotal) / monthlyTotal) * 100
        return acc + savings
      }, 0) / plans.filter((plan) => plan.priceInDollars > 0).length,
  )
  if (!isPaymentEnabled) {
    return null
  }

  return (
    <section className="mt-4 space-y-8">
      {billingStatus?.trialWithoutPaymentMethod && (
        <TrialPaymentNotice trial={billingStatus.trialWithoutPaymentMethod} plans={plans} />
      )}
      {billingStatus?.unpaidRenewal && (
        <UnpaidRenewalNotice renewal={billingStatus.unpaidRenewal} />
      )}
      {billingStatus?.yearlySwitch && (
        <YearlySwitchNotice
          switchInfo={billingStatus.yearlySwitch}
          plans={plans}
          savings={averageSavings}
        />
      )}

      {/* Billing Period Toggle */}
      <div className="flex justify-center">
        <SegmentGroup
          value={billingPeriod}
          onValueChanged={(value) => setBillingPeriod(value as "monthly" | "yearly")}
        >
          <SegmentItem value="monthly" label={t("subscription.billing.monthly")} />
          <SegmentItem
            value="yearly"
            label={
              <span className="flex items-center gap-2">
                <span>{t("subscription.billing.yearly")}</span>
                {averageSavings > 0 && (
                  <span className="text-xs font-semibold text-green">
                    {t("subscription.billing.yearly_savings", { value: averageSavings })}
                  </span>
                )}
              </span>
            }
          />
        </SegmentGroup>
      </div>

      {/* Plans Grid */}
      <div className="@container">
        <div className="grid grid-cols-1 gap-4 @md:grid-cols-3">
          {plans
            .filter((plan) => plan.priceInDollars > 0)
            .map((plan) => (
              <PlanCard
                key={plan.name}
                plan={plan}
                billingPeriod={billingPeriod}
                isCurrentPlan={role === plan.role}
                currentTier={currentTier}
                billingStatus={billingStatus}
                isPicked={!!selection?.plan && selection.plan === plan.planID}
                source={source}
                initialInterval={initialInterval}
              />
            ))}
        </div>
      </div>

      {/* Comparison Table */}
      <PlanComparisonTable plans={plans} />
    </section>
  )
}

// Plans are priced in US dollars, written the same way in every language
const PLAN_PRICE_FORMAT = {
  style: "currency",
  currency: "USD",
  trailingZeroDisplay: "stripIfInteger",
} as const

const formatPlanPrice = (dollars: number) =>
  new Intl.NumberFormat("en-US", PLAN_PRICE_FORMAT).format(dollars)

const formatMoney = (amount: number, currency: string) => {
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currency.toUpperCase(),
    }).format(amount)
  } catch {
    return `${amount} ${currency.toUpperCase()}`
  }
}

/** A box above the plans: what happened to a plan or is about to, and the button to act on it */
const PlanPageNotice = ({
  className,
  title,
  description,
  action,
}: {
  className: string
  title: string
  description: string
  action: ReactNode
}) => (
  <div className="@container">
    <div
      className={cn(
        "flex flex-col gap-3 rounded-xl border p-4 @md:flex-row @md:items-center",
        className,
      )}
    >
      <div className="flex-1 space-y-1">
        <p className="text-sm font-semibold text-text">{title}</p>
        <p className="text-xs leading-relaxed text-text-secondary">{description}</p>
      </div>
      {action}
    </div>
  </div>
)

/** A trial that started without a payment method and ends the plan unless one is added */
const TrialPaymentNotice = ({
  trial,
  plans,
}: {
  trial: NonNullable<BillingStatus["trialWithoutPaymentMethod"]>
  plans: PaymentPlan[]
}) => {
  const { t } = useTranslation("settings")
  const queryClient = useQueryClient()
  const addPaymentMethod = useBillingPortal("payment_method_update")
  const plan = plans.find((item) => item.planID === trial.plan)

  // The payment method is added in the browser, so look again whenever the reader comes back
  useEffect(() => {
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: billingStatusQueryKey })
    }
    window.addEventListener("focus", refresh)
    return () => window.removeEventListener("focus", refresh)
  }, [queryClient])

  if (!plan) return null

  const price =
    trial.interval === "year"
      ? t("plan.trial_payment.price_year", { price: formatPlanPrice(plan.priceInDollarsAnnual) })
      : t("plan.trial_payment.price_month", { price: formatPlanPrice(plan.priceInDollars) })
  return (
    <PlanPageNotice
      className="border-blue/30 bg-blue/5"
      title={t("plan.trial_payment.title", { plan: plan.name })}
      description={t("plan.trial_payment.description", {
        plan: plan.name,
        price,
        date: new Date(trial.endsAt).toLocaleDateString(undefined, {
          year: "numeric",
          month: "short",
          day: "numeric",
        }),
      })}
      action={
        <Button
          isLoading={addPaymentMethod.isPending}
          onClick={() => {
            tracker.upgradeClick({
              source: "trial_payment",
              plan: trial.plan,
              interval: trial.interval,
              trial: true,
            })
            addPaymentMethod.mutate()
          }}
        >
          {t("plan.trial_payment.cta")}
        </Button>
      }
    />
  )
}

/** A plan Stripe ended over an unpaid renewal (often an Alipay trial), with its invoice to pay */
const UnpaidRenewalNotice = ({
  renewal,
}: {
  renewal: NonNullable<BillingStatus["unpaidRenewal"]>
}) => {
  const { t } = useTranslation("settings")
  const planName = renewal.plan.charAt(0).toUpperCase() + renewal.plan.slice(1)
  const amount = formatMoney(renewal.amount, renewal.currency)

  return (
    <PlanPageNotice
      className="border-orange/30 bg-orange/5"
      title={t("plan.unpaid_renewal.title", { plan: planName })}
      description={t("plan.unpaid_renewal.description", {
        date: new Date(renewal.endedAt).toLocaleDateString(),
        amount,
      })}
      action={
        <Button
          onClick={() => {
            tracker.checkoutStart({
              source: "unpaid_renewal",
              plan: renewal.plan,
              interval: "month",
              store: "stripe",
            })
            window.open(renewal.url, "_blank")
          }}
        >
          {t("plan.unpaid_renewal.cta", { amount })}
        </Button>
      }
    />
  )
}

/** A running monthly Stripe plan, offered the yearly price */
const YearlySwitchNotice = ({
  switchInfo,
  plans,
  savings,
}: {
  switchInfo: NonNullable<BillingStatus["yearlySwitch"]>
  plans: PaymentPlan[]
  savings: number
}) => {
  const { t } = useTranslation("settings")
  const plan = plans.find((item) => item.planID === switchInfo.plan)
  const planSavings =
    plan && plan.priceInDollars > 0
      ? Math.round(
          ((plan.priceInDollars * 12 - plan.priceInDollarsAnnual) / (plan.priceInDollars * 12)) *
            100,
        )
      : savings
  const switchMutation = useUpgradePlan({
    plan: switchInfo.plan,
    annual: true,
    source: "yearly_switch",
  })

  if (!plan) return null

  return (
    <PlanPageNotice
      className="border-green/30 bg-green/5"
      title={t("plan.yearly_switch.title", { value: planSavings })}
      description={t("plan.yearly_switch.description", { plan: plan.name })}
      action={
        <Button
          variant="outline"
          isLoading={switchMutation.isPending}
          onClick={() => switchMutation.mutate()}
        >
          {t("plan.yearly_switch.cta")}
        </Button>
      }
    />
  )
}

// Reusable PlanCard Component
interface PlanCardProps {
  plan: PaymentPlan
  billingPeriod: "monthly" | "yearly"
  isCurrentPlan: boolean
  currentTier: number
  billingStatus: BillingStatus | undefined
  /** The plan a paywall or a plan link picked */
  isPicked: boolean
  source: string
  initialInterval: BillingInterval
}

const PlanCard = ({
  plan,
  billingPeriod,
  isCurrentPlan,
  currentTier,
  billingStatus,
  isPicked,
  source,
  initialInterval,
}: PlanCardProps) => {
  const { t } = useTranslation("settings")
  const cardRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (isPicked) cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [isPicked])
  // The trial's length when the account can still have one; unknown while the status loads
  const trialDays = billingStatus
    ? billingStatus.trialEligible
      ? billingStatus.trialDays
      : null
    : undefined
  const getPlanActionType = ():
    "current" | "upgrade" | "coming-soon" | "in-trial" | "switch" | "new" | null => {
    if (plan.isComingSoon) return "coming-soon"
    switch (true) {
      case isCurrentPlan: {
        return "current"
      }
      case plan.tier > currentTier && !!plan.planID && currentTier !== 0: {
        return "upgrade"
      }
      case plan.tier > currentTier && !!plan.planID && currentTier === 0: {
        return "new"
      }
      // case plan.tier < currentTier && !!plan.planID: {
      //   return "switch"
      // }
      default: {
        return null
      }
    }
  }

  const actionType = getPlanActionType()
  const upgradePlanMutation = useUpgradePlan({
    plan: plan.planID,
    annual: billingPeriod === "yearly",
    source,
    trial: !!trialDays,
    initialInterval,
  })

  // Calculate price and period based on billing period
  const regularPrice =
    billingPeriod === "yearly" ? plan.priceInDollarsAnnual / 12 : plan.priceInDollars
  const discountPrice =
    billingPeriod === "yearly"
      ? (plan.priceInDollarsInDiscountAnnual || 0) / 12
      : plan.priceInDollarsInDiscount
  const period = plan.role === UserRole.Free ? "" : t("plan.period_month")

  // Calculate discount percentage from prices
  const hasDiscount =
    discountPrice &&
    discountPrice > 0 &&
    discountPrice < regularPrice &&
    discountPrice !== regularPrice

  // Use discount price if available, otherwise use regular price
  const finalPrice = hasDiscount ? discountPrice : regularPrice
  const regularPriceForStrike = hasDiscount && regularPrice > 0 ? regularPrice : undefined

  // Get plan description from i18n
  const planDescriptionKey = `plan.descriptions.${plan.role}` as const
  const planDescription = t(planDescriptionKey, { defaultValue: "" })

  return (
    <div
      ref={cardRef}
      className={cn(
        "group relative flex h-full flex-col overflow-hidden rounded-xl border transition-all duration-200",
        actionType === "upgrade"
          ? "border-accent/40 bg-background shadow-sm hover:border-accent/60 hover:shadow-md"
          : "border-fill-tertiary bg-background hover:border-fill-secondary",
        plan.isComingSoon && "opacity-75",
        isCurrentPlan && "border-blue/30",
        isPicked && !isCurrentPlan && "border-accent ring-2 ring-accent/30",
      )}
    >
      <PlanBadges isPopular={plan.isPopular || false} />

      <div className="flex h-full flex-col justify-between gap-4 p-4 @md:p-5">
        <PlanHeader
          title={plan.name}
          price={finalPrice}
          regularPrice={regularPriceForStrike}
          period={period}
          billing={
            billingPeriod === "yearly"
              ? t("subscription.price.billed_yearly", {
                  total: formatPlanPrice(
                    plan.priceInDollarsInDiscountAnnual || plan.priceInDollarsAnnual,
                  ),
                })
              : t("subscription.price.billed_monthly")
          }
          description={planDescription}
          discountDescription={plan.discountDescription}
        />

        <PlanAction
          actionType={actionType}
          upgradeButtonText={
            trialDays === undefined
              ? plan.upgradeButtonText && t("upgrade.cta.trial")
              : trialDays
                ? t("plan.trial_cta", { days: trialDays })
                : t("subscription.actions.upgrade")
          }
          isLoading={upgradePlanMutation.isPending}
          onSelect={
            !plan.isComingSoon && !isCurrentPlan
              ? () => {
                  upgradePlanMutation.mutate()
                }
              : undefined
          }
        />
      </div>

      {/* Subtle bottom accent line */}
      {actionType === "upgrade" && (
        <div className="absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-accent/30 to-transparent" />
      )}
    </div>
  )
}

// Plan card sub-components
const PlanBadges = ({ isPopular }: { isPopular: boolean }) => {
  const { t } = useTranslation("settings")

  return (
    <>
      {isPopular && (
        <div className="absolute -top-px right-4 z-10">
          <div className="rounded-b-lg bg-gradient-to-r from-accent to-accent/90 px-2.5 py-1 text-caption font-medium text-white shadow-sm">
            {t("subscription.badge.popular")}
          </div>
        </div>
      )}
    </>
  )
}

const PlanHeader = ({
  title,
  price,
  regularPrice,
  period,
  billing,
  description,
  discountDescription,
}: {
  title: string
  price: number
  regularPrice?: number
  period: string
  /** What is charged and when: a yearly price shows as its month, so the year's total goes here */
  billing: string
  description?: string
  discountDescription?: string
}) => (
  <div className="space-y-2.5">
    <h3 className="text-lg font-semibold">{title}</h3>
    <div className="space-y-1.5">
      <div className="flex items-baseline gap-1.5">
        <NumberFlow
          className="text-2xl font-bold"
          value={price}
          locales="en-US"
          format={PLAN_PRICE_FORMAT}
        />
        {period && <span className="text-xs text-text-secondary @md:text-sm">/{period}</span>}

        {typeof regularPrice === "number" && regularPrice > 0 && (
          <span className="relative inline-block text-sm text-text-tertiary after:absolute after:inset-x-0 after:top-1/2 after:h-px after:w-full after:translate-y-1/2 after:bg-text-tertiary after:content-['']">
            <NumberFlow value={regularPrice} locales="en-US" format={PLAN_PRICE_FORMAT} />
          </span>
        )}
      </div>
      <p className="text-xs text-text-secondary">{billing}</p>
      {typeof regularPrice === "number" && regularPrice > 0 && !!discountDescription && (
        <span className="inline-flex items-center gap-1 rounded-md bg-green/10 px-1.5 py-0.5 text-xs font-medium text-green">
          {discountDescription}
        </span>
      )}
    </div>
    {description && <p className="text-xs leading-relaxed text-text-secondary">{description}</p>}
  </div>
)

const PlanAction = ({
  actionType,
  upgradeButtonText,
  onSelect,
  isLoading,
}: {
  actionType: "current" | "upgrade" | "coming-soon" | "in-trial" | "switch" | "new" | null
  upgradeButtonText?: string
  onSelect?: () => void
  isLoading?: boolean
}) => {
  const { t } = useTranslation("settings")
  const { data: activeSubscription } = useActiveSubscription()
  const billingPortalMutation = useBillingPortal()
  const canManageSubscription = !!activeSubscription?.canManage
  const storeSubscriptionManagementUrl =
    activeSubscription?.source === "apple"
      ? APPLE_SUBSCRIPTION_MANAGEMENT_URL
      : activeSubscription?.source === "google"
        ? GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL
        : null

  // Determine subscription status info
  const isCanceled = activeSubscription?.status === "canceled"
  const periodEnd = activeSubscription?.trialEnd ?? activeSubscription?.periodEnd
  const effectivePeriodEnd = periodEnd ? new Date(periodEnd) : null

  const getButtonConfig = () => {
    switch (actionType) {
      case "coming-soon": {
        return {
          text: t("subscription.actions.comingSoon"),
          icon: "i-mgc-time-cute-re",
          variant: "outline" as const,
          disabled: true,
        }
      }
      case "current": {
        return {
          text: canManageSubscription ? t("plan.manage_subscription") : t("plan.current_plan"),
          icon: undefined,
          variant: "outline" as const,
          className: !canManageSubscription ? "text-text-secondary" : undefined,
          disabled: !canManageSubscription,
        }
      }
      case "in-trial": {
        return {
          text: t("plan.in_trial"),
          icon: "i-mgc-stopwatch-cute-re",
          variant: "outline" as const,
          disabled: false,
        }
      }
      case "new": {
        return {
          text: upgradeButtonText || t("subscription.actions.upgrade"),
          icon: "i-mgc-arrow-up-cute-re",
          className:
            "bg-gradient-to-r from-accent to-accent/90 text-white hover:from-accent/95 hover:to-accent/85",
          disabled: false,
        }
      }
      case "upgrade": {
        return {
          text: t("subscription.actions.upgrade"),
          icon: "i-mgc-arrow-up-cute-re",
          className:
            "bg-gradient-to-r from-accent to-accent/90 text-white hover:from-accent/95 hover:to-accent/85",
          disabled: false,
        }
      }
      case "switch": {
        return {
          text: t("plan.switch_plan"),
          icon: "i-mgc-transfer-cute-re",
          className:
            "bg-gradient-to-r from-accent to-accent/90 text-white font-semibold hover:from-accent/95 hover:to-accent/85",
          disabled: false,
        }
      }
      case null: {
        return null
      }
    }
  }

  const buttonConfig = getButtonConfig()

  if (!buttonConfig) {
    return null
  }

  return (
    <div className="flex flex-col gap-1.5">
      {/* Subscription status info for current plan */}
      {actionType === "current" && canManageSubscription && (
        <div className="flex items-center justify-center gap-1.5 text-xs text-text-secondary">
          <span
            className={cn(
              "inline-block size-1.5 rounded-full",
              isCanceled
                ? "bg-yellow"
                : activeSubscription?.status === "trialing"
                  ? "bg-blue"
                  : "bg-green",
            )}
          />
          <span>
            {isCanceled
              ? t("plan.canceled_expires", {
                  date: effectivePeriodEnd?.toLocaleDateString(undefined, {
                    year: "numeric",
                    month: "short",
                    day: "numeric",
                  }),
                })
              : activeSubscription?.status === "trialing"
                ? t("plan.trial_ends", {
                    date: effectivePeriodEnd?.toLocaleDateString(undefined, {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    }),
                  })
                : t("plan.renews", {
                    date: effectivePeriodEnd?.toLocaleDateString(undefined, {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    }),
                  })}
          </span>
        </div>
      )}
      <Button
        variant={buttonConfig.variant}
        buttonClassName={cn(
          "w-full h-9 text-sm font-medium transition-all duration-200",
          buttonConfig.className,
        )}
        disabled={buttonConfig.disabled}
        onClick={
          actionType === "current" && canManageSubscription
            ? () => {
                if (storeSubscriptionManagementUrl) {
                  window.open(storeSubscriptionManagementUrl, "_blank")
                  return
                }

                billingPortalMutation.mutate()
              }
            : onSelect
        }
        isLoading={isLoading || billingPortalMutation.isPending}
      >
        <span className="flex items-center justify-center gap-1.5">
          {buttonConfig.icon && <i className={cn(buttonConfig.icon, "text-sm")} />}
          <span>{buttonConfig.text}</span>
        </span>
      </Button>
    </div>
  )
}

/** Rows for what the free plan gives up besides its limits: refresh, history and X feeds */
const usePolicyRows = (plans: PaymentPlan[]) => {
  const { t } = useTranslation("settings")
  const serverConfig = useServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null
  const policy = serverConfig?.FREE_TIER_POLICY
  if (!policy) return { rows: [], footnote: null }

  const isFree = (plan: PaymentPlan) => !plan.planID
  const refreshHours = plans.map((plan) =>
    isFree(plan) ? undefined : policy.paidFeedRefreshHours[plan.role],
  )
  // The plans that refresh soonest stand out, as the best value of the limits above does
  const fastest = Math.min(...refreshHours.map((hours) => hours?.max ?? Infinity))
  return {
    rows: [
      {
        key: "refresh",
        label: t("plan.policy.refresh"),
        values: plans.map((plan, index) => {
          if (isFree(plan)) {
            return t("plan.policy.refresh_free", { hours: policy.freeOnlyFeedRefreshIntervalHours })
          }
          const hours = refreshHours[index]
          return hours ? t("plan.policy.refresh_range", { min: hours.min, max: hours.max }) : "—"
        }),
        highlights: refreshHours.map((hours) => hours?.max === fastest),
      },
      {
        key: "timeline",
        label: t("plan.policy.timeline"),
        values: plans.map((plan) =>
          t("plan.policy.days", {
            days: isFree(plan)
              ? policy.freeTimelineRetentionDays
              : policy.paidTimelineRetentionDays,
          }),
        ),
      },
      ...(policy.paidRSSHubNamespaces.includes("twitter")
        ? [
            {
              key: "x",
              label: t("plan.policy.paid_routes"),
              values: plans.map((plan) => (isFree(plan) ? "—" : "✓")),
            },
          ]
        : []),
    ],
    footnote: t("plan.policy.footnote", { days: policy.graceDays }),
  }
}

const PlanComparisonTable = ({ plans }: { plans: PaymentPlan[] }) => {
  const { t } = useTranslation("settings")
  const policyRows = usePolicyRows(plans)
  // The server's translation experiment gives this free account articles the plan list doesn't show
  const freeTranslationArticles = useFreeTranslationAllowance()
  const hasFreeTranslationTrial = useHasFreeTranslationTrial()

  // Get all unique feature keys. Older servers still send boost points, which read as a 10× or
  // 100× speed-up; the refresh row shows what they do.
  const allFeatureKeys = Array.from(
    new Set(plans.flatMap((plan) => Object.keys(plan.limit))),
  ).filter((key) => key !== "BOOSTS") as (keyof PaymentFeature)[]

  // Filter out features that are all false/0/null
  const visibleFeatureKeys = allFeatureKeys.filter((key) =>
    plans.some((plan) => {
      const value = plan.limit[key]
      if (value == null) return false
      if (typeof value === "boolean" && !value) return false
      if (typeof value === "number" && value === 0) return false
      return true
    }),
  )

  return (
    <div className="overflow-hidden rounded-xl border border-fill-tertiary bg-background">
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-fill-tertiary bg-fill-secondary/50">
              <th className="sticky left-0 z-10 w-44 bg-fill-secondary/50 px-4 py-3 text-left text-sm font-semibold">
                {t("plan.features_heading")}
              </th>
              {plans.map((plan) => (
                <th key={plan.name} className="px-4 py-3 text-center text-sm font-semibold">
                  {plan.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleFeatureKeys.map((featureKey, index) => (
              <tr
                key={String(featureKey)}
                className={cn(
                  "border-b border-fill-tertiary transition-colors hover:bg-fill-secondary/30",
                  index % 2 === 0 ? "bg-background" : "bg-fill-secondary/20",
                )}
              >
                <td className="sticky left-0 z-10 bg-inherit px-4 py-3 text-sm font-medium">
                  {t(`plan.features.${String(featureKey)}` as const, {
                    defaultValue: String(featureKey),
                  })}
                </td>
                {plans.map((plan) => {
                  const value = plan.limit[featureKey as keyof typeof plan.limit]
                  const formattedValue =
                    hasFreeTranslationTrial &&
                    featureKey === "MAX_AI_ENTRY_TRANSLATION_PER_DAY" &&
                    plan.role === UserRole.Free
                      ? t("plan.free_translation_trial", { articles: freeTranslationArticles })
                      : formatFeatureValue(featureKey, value, t)

                  return (
                    <td
                      key={`${plan.name}-${String(featureKey)}`}
                      className="px-4 py-3 text-center text-sm"
                    >
                      <span
                        className={cn(
                          "font-medium",
                          formattedValue === "—" && "text-text-tertiary",
                          formattedValue === "✓" && "text-green",
                          (value === Number.MAX_SAFE_INTEGER ||
                            (featureKey === "AI_MODEL_SELECTION" &&
                              value === "high_performance")) &&
                            "text-accent",
                          formattedValue.length > 10 && "text-xs",
                        )}
                      >
                        {formattedValue}
                      </span>
                    </td>
                  )
                })}
              </tr>
            ))}
            {policyRows.rows.map((row) => (
              <tr key={row.key} className="border-b border-fill-tertiary bg-background">
                <td className="sticky left-0 z-10 bg-inherit px-4 py-3 text-sm font-medium">
                  {row.label}
                </td>
                {row.values.map((value, index) => (
                  <td
                    key={`${plans[index]?.name}-${row.key}`}
                    className="px-4 py-3 text-center text-sm"
                  >
                    <span
                      className={cn(
                        "font-medium",
                        value === "—" && "text-text-tertiary",
                        value === "✓" && "text-green",
                        "highlights" in row && row.highlights?.[index] && "text-accent",
                      )}
                    >
                      {value}
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {policyRows.footnote && (
        <p className="px-4 py-2 text-xs text-text-tertiary">{policyRows.footnote}</p>
      )}
    </div>
  )
}
