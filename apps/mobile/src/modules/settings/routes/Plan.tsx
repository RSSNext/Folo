import { isFreeRole, UserRole, UserRoleName } from "@follow/constants"
import { useRoleEndAt, useUserRole, useWhoami } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import { cn } from "@follow/utils"
import type {
  BillingStatus,
  FeedRefreshHours,
  FreeTierPolicy,
  PlanSelection,
} from "@follow/utils/upgrade"
import { getInitialInterval } from "@follow/utils/upgrade"
import type { StatusConfigs } from "@follow-app/client-sdk"
import { useMutation, useQuery } from "@tanstack/react-query"
import dayjs from "dayjs"
import type { ProductSubscription } from "expo-iap"
import { isEligibleForIntroOfferIOS } from "expo-iap"
import { openURL } from "expo-linking"
import type { TFunction } from "i18next"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { LayoutChangeEvent } from "react-native"
import {
  ActivityIndicator,
  Animated,
  AppState,
  Easing,
  Pressable,
  StyleSheet,
  View,
} from "react-native"

import { useIsPaymentEnabled, useServerConfigs } from "@/src/atoms/server-configs"
import { DefaultHeaderBackButton } from "@/src/components/layouts/header/NavigationHeader"
import {
  NavigationBlurEffectHeaderView,
  SafeNavigationScrollView,
} from "@/src/components/layouts/views/SafeNavigationScrollView"
import { Text } from "@/src/components/ui/typography/Text"
import { CheckLineIcon } from "@/src/icons/check_line"
import { followClient } from "@/src/lib/api-client"
import { authClient } from "@/src/lib/auth"
import type { NavigationControllerView } from "@/src/lib/navigation/types"
import { getMobileBillingProvider } from "@/src/lib/payment"
import { proxyEnv } from "@/src/lib/proxy-env"
import { queryClient } from "@/src/lib/query-client"
import { toast } from "@/src/lib/toast"
import { useAppleIAP } from "@/src/providers/AppleIAPProvider"
import type { GooglePlayFreeTrial } from "@/src/providers/google-play-purchase"
import {
  getGooglePlayProductId,
  getGooglePlayProductIds,
} from "@/src/providers/google-play-purchase"
import { useGooglePlayBilling } from "@/src/providers/GooglePlayBillingProvider"
import { useColor } from "@/src/theme/colors"

import { billingStatusQueryKey, useBillingStatus } from "./billing-status"
import { checkoutMemory } from "./checkout-memory"
import type { SubscriptionManagement, SubscriptionSource } from "./plan-billing"
import { canChangeSubscriptionHere, getSubscriptionManagement } from "./plan-billing"

type PaymentPlan = NonNullable<StatusConfigs["PAYMENT_PLAN_LIST"]>[number]
type PaymentFeature = PaymentPlan["limit"]
type BillingPeriod = "monthly" | "yearly"

const AI_MODEL_SELECTION_VALUE_LABELS = {
  none: {
    translationKey: "plan.featureValues.AI_MODEL_SELECTION.none",
    fallback: "—",
  },
  curated: {
    translationKey: "plan.featureValues.AI_MODEL_SELECTION.curated",
    fallback: "Curated models",
  },
  high_performance: {
    translationKey: "plan.featureValues.AI_MODEL_SELECTION.high_performance",
    fallback: "All high-end models",
  },
} as const

const PLAN_FEATURE_ORDER: Array<keyof PaymentFeature> = [
  "MAX_SUBSCRIPTIONS",
  "MAX_LISTS",
  "MAX_INBOXES",
  "MAX_ACTIONS",
  "MAX_AI_ENTRY_SUMMARY_PER_DAY",
  "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
  "MAX_AI_TEXT_TO_SPEECH_PER_DAY",
  "AI_MODEL_SELECTION",
  "AI_BRING_YOUR_OWN_KEY",
  "PRIORITY_SUPPORT",
  "PRIVATE_SUBSCRIPTION",
  "MAX_RSSHUB_SUBSCRIPTIONS",
  "SECURE_IMAGE_PROXY",
  "INTEGRATION_SUPPORTED",
  "AI_CREDIT",
  "MAX_AI_TASKS",
]

const BILLING_SEGMENTS: BillingPeriod[] = ["monthly", "yearly"]
const ACTIVE_STRIPE_SUBSCRIPTION_EXISTS_ERROR_CODE = "ACTIVE_STRIPE_SUBSCRIPTION_EXISTS"

type SegmentLayout = {
  width: number
  x: number
}

// A back arrow when the plans were pushed, a close button when they open as their own sheet,
// e.g. for the legacy trial role from settings
const PlanHeaderBackButton = ({
  canGoBack,
  canDismiss,
}: {
  canGoBack: boolean
  canDismiss: boolean
}) => <DefaultHeaderBackButton canGoBack={canGoBack} canDismiss={!canGoBack && canDismiss} />

const styles = StyleSheet.create({
  billingSegmentIndicator: {
    position: "absolute",
    top: 2,
    bottom: 2,
    borderRadius: 9999,
  },
})

type UpgradeVariables = {
  planId: string
  annual: boolean
  /** The plan starts with a free trial, for the analytics */
  trial?: boolean
  /** What led to the checkout, when not the plan page's own */
  source?: string
}

type ActiveSubscription = {
  source: SubscriptionSource | null
  plan: string | null
  status: string | null
  productId: string | null
  periodEnd: string | null
  trialEnd: string | null
  canManage: boolean
}

/** A page of Stripe's customer portal to open at once; older servers open its first page */
type BillingPortalFlow = "payment_method_update"

type BillingPortalResponse = {
  code: number
  data?: {
    url: string
  }
  message?: string
}

const currencyFormatter = (() => {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      trailingZeroDisplay: "stripIfInteger",
    })
  } catch {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    })
  }
})()

const formatCurrency = (value: number) => currencyFormatter.format(value)

const formatFeatureValue = (
  key: keyof PaymentFeature,
  value: PaymentFeature[keyof PaymentFeature] | undefined | null,
  t?: TFunction<"settings">,
): string => {
  if (value == null) {
    return "—"
  }

  if (key === "AI_MODEL_SELECTION" && typeof value === "string") {
    const selectionValue =
      AI_MODEL_SELECTION_VALUE_LABELS[value as keyof typeof AI_MODEL_SELECTION_VALUE_LABELS]

    if (selectionValue) {
      return t?.(selectionValue.translationKey) ?? selectionValue.fallback
    }
  }

  if (typeof value === "boolean") {
    return value ? "✓" : "—"
  }

  if (key === "PRIORITY_SUPPORT" && typeof value === "number") {
    return "⭐️".repeat(value)
  }

  if (value === Number.MAX_SAFE_INTEGER) {
    return t?.("rsshub.table.unlimited") ?? "Unlimited"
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

const isFeatureValueVisible = (value: PaymentFeature[keyof PaymentFeature] | null | undefined) => {
  if (value == null) {
    return false
  }

  if (typeof value === "boolean") {
    return value
  }

  if (typeof value === "number") {
    return value > 0
  }

  return true
}

const isAppleProductId = (value: string | undefined): value is string => typeof value === "string"

const APPLE_STANDARD_EULA_URL = "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/"
const TERMS_OF_SERVICE_URL = "https://folo.is/terms-of-service"

const BILLING_PERIOD_RANK: Record<BillingPeriod, number> = {
  monthly: 0,
  yearly: 1,
}

type PlanActionType = "current" | "upgrade" | "new" | "coming-soon" | null

const matchesPlanIdentifier = (
  plan: PaymentPlan,
  identifier: string | null | undefined,
): boolean => {
  if (!identifier) {
    return false
  }

  return plan.planID === identifier || plan.role === identifier
}

const getAppleProductIdForBillingPeriod = (
  plan: PaymentPlan,
  billingPeriod: BillingPeriod,
): string | null => {
  const productId =
    billingPeriod === "yearly" ? plan.appleProductIdentifierAnnual : plan.appleProductIdentifier

  return productId ?? null
}

const inferBillingPeriodFromProductId = (
  productId: string | null | undefined,
  plan: PaymentPlan,
): BillingPeriod | null => {
  if (!productId) {
    return null
  }

  if (
    productId === plan.appleProductIdentifierAnnual ||
    productId === getGooglePlayProductId(plan, true)
  ) {
    return "yearly"
  }

  if (
    productId === plan.appleProductIdentifier ||
    productId === getGooglePlayProductId(plan, false)
  ) {
    return "monthly"
  }

  const normalizedProductId = productId.toLowerCase()

  if (normalizedProductId.includes("annual") || normalizedProductId.includes("year")) {
    return "yearly"
  }

  if (normalizedProductId.includes("month")) {
    return "monthly"
  }

  return null
}

const getPlanActionType = ({
  plan,
  billingPeriod,
  currentPlan,
  activeSubscription,
  hasExistingSubscription,
}: {
  plan: PaymentPlan
  billingPeriod: BillingPeriod
  currentPlan: PaymentPlan | null
  activeSubscription?: ActiveSubscription
  hasExistingSubscription: boolean
}): PlanActionType => {
  if (plan.isComingSoon) {
    return "coming-soon"
  }

  const hasCheckout = !!plan.planID
  const targetTier = plan.tier ?? 0
  const currentTier = currentPlan?.tier ?? 0
  const isSamePlan =
    matchesPlanIdentifier(plan, activeSubscription?.plan) ||
    (!!currentPlan && plan.role === currentPlan.role)

  if (isSamePlan) {
    if (!hasExistingSubscription) {
      return "current"
    }

    const currentBillingPeriod = inferBillingPeriodFromProductId(
      activeSubscription?.productId,
      plan,
    )
    if (
      currentBillingPeriod &&
      BILLING_PERIOD_RANK[billingPeriod] > BILLING_PERIOD_RANK[currentBillingPeriod]
    ) {
      return "upgrade"
    }

    return "current"
  }

  if (!hasCheckout) {
    return null
  }

  if (!hasExistingSubscription) {
    return currentTier === 0 ? "new" : targetTier > currentTier ? "upgrade" : null
  }

  return targetTier > currentTier ? "upgrade" : null
}

/** The free trial of an App Store product, in the shape the plan card shows Google Play's */
const getAppleFreeTrial = (
  product: ProductSubscription | undefined,
): GooglePlayFreeTrial | null => {
  if (!product || product.platform !== "ios") return null
  if (product.introductoryPricePaymentModeIOS !== "free-trial") return null
  const count = Number.parseInt(product.introductoryPriceNumberOfPeriodsIOS ?? "", 10) || 1
  switch (product.introductoryPriceSubscriptionPeriodIOS) {
    case "day": {
      return { unit: "day", count }
    }
    case "week": {
      return { unit: "day", count: count * 7 }
    }
    case "month": {
      return { unit: "month", count }
    }
    default: {
      return null
    }
  }
}

export const PlanScreen: NavigationControllerView<{ selection?: PlanSelection }> = ({
  selection,
}) => {
  const { t } = useTranslation("settings")
  const serverConfigs = useServerConfigs()
  const isPaymentEnabled = useIsPaymentEnabled()
  const role = useUserRole()
  const roleEndAt = useRoleEndAt()
  const whoami = useWhoami()
  const billingProvider = getMobileBillingProvider()
  // Each is null unless this build sells through that store
  const appleIAP = useAppleIAP()
  const googlePlay = useGooglePlayBilling()
  const storeBilling = appleIAP ?? googlePlay
  const isPurchasing = storeBilling?.isPurchasing ?? false
  const isProcessingPurchase = storeBilling?.isProcessingPurchase ?? false
  const isRestoring = storeBilling?.isRestoring ?? false

  const plans = useMemo<PaymentPlan[]>(
    () => serverConfigs?.PAYMENT_PLAN_LIST ?? [],
    [serverConfigs],
  )
  const appleProductIds = useMemo(
    () =>
      plans
        .flatMap((plan) => [plan.appleProductIdentifier, plan.appleProductIdentifierAnnual])
        .filter(isAppleProductId),
    [plans],
  )
  const appleSubscriptions = appleIAP?.subscriptions
  const appleProductsById = useMemo(
    () =>
      new Map<string, ProductSubscription>(
        (appleSubscriptions ?? []).map((product: ProductSubscription) => [product.id, product]),
      ),
    [appleSubscriptions],
  )
  const googlePlayProductIds = useMemo(() => getGooglePlayProductIds(plans), [plans])

  // A paywall, a plan link or a notification may have picked a plan and an interval
  const [initialInterval] = useState(() =>
    getInitialInterval(
      selection,
      (!role || isFreeRole(role)) && checkoutMemory.hasLeftYearly(whoami?.id),
    ),
  )
  const [billingPeriod, setBillingPeriod] = useState<BillingPeriod>(
    initialInterval === "month" ? "monthly" : "yearly",
  )
  const source = selection?.source ?? "plan_page"
  const { data: billingStatus } = useBillingStatus()
  const policy = (serverConfigs as { FREE_TIER_POLICY?: FreeTierPolicy } | null)?.FREE_TIER_POLICY

  useEffect(() => {
    if (isPaymentEnabled) tracker.paywallView({ source, role: role ?? undefined })
  }, [isPaymentEnabled, role, source])

  // The App Store offers its free trial once per subscription group
  const appleGroupId = useMemo(() => {
    for (const product of appleSubscriptions ?? []) {
      if (product.platform === "ios" && product.subscriptionGroupIdIOS) {
        return product.subscriptionGroupIdIOS
      }
    }
    return null
  }, [appleSubscriptions])
  const appleTrialEligibility = useQuery({
    queryKey: ["appleIntroOfferEligibility", appleGroupId],
    queryFn: () => isEligibleForIntroOfferIOS(appleGroupId!),
    enabled: !!appleIAP && !!appleGroupId,
    staleTime: 10 * 60 * 1000,
  })

  const loadAppleSubscriptions = appleIAP?.loadSubscriptions
  useEffect(() => {
    if (!loadAppleSubscriptions || appleProductIds.length === 0) {
      return
    }

    void loadAppleSubscriptions(appleProductIds)
  }, [appleProductIds, loadAppleSubscriptions])

  const isGooglePlayConnected = googlePlay?.connected ?? false
  const loadGooglePlaySubscriptions = googlePlay?.loadSubscriptions
  // Play products fail to load when the device has no usable Play Store
  const [isGooglePlayUnavailable, setIsGooglePlayUnavailable] = useState(false)
  useEffect(() => {
    if (
      !isGooglePlayConnected ||
      !loadGooglePlaySubscriptions ||
      googlePlayProductIds.length === 0
    ) {
      return
    }

    void loadGooglePlaySubscriptions(googlePlayProductIds).then(
      () => setIsGooglePlayUnavailable(false),
      () => setIsGooglePlayUnavailable(true),
    )
  }, [googlePlayProductIds, isGooglePlayConnected, loadGooglePlaySubscriptions])

  const sortedPlans = useMemo(() => {
    return [...plans].sort((a, b) => (a.tier ?? 0) - (b.tier ?? 0))
  }, [plans])

  // The plan a link picked comes first. The free plan comes last: what the account has is named
  // above, and its card would leave no room on a phone's screen for a plan to buy
  const plansToShow = useMemo(() => {
    const rank = (plan: PaymentPlan) =>
      plan.role === UserRole.Free ? 2 : selection?.plan && selection.plan === plan.planID ? 0 : 1
    return [...sortedPlans].sort((a, b) => rank(a) - rank(b))
  }, [selection?.plan, sortedPlans])

  const currentPlan = useMemo(() => {
    return sortedPlans.find((plan) => plan.role === role) ?? null
  }, [sortedPlans, role])

  const billingSubscriptionQuery = useQuery({
    queryKey: ["billingSubscription"],
    queryFn: async () => {
      const response = await followClient.request<{ code: number; data: ActiveSubscription }>(
        "/billing/subscription",
      )
      return response.data
    },
    enabled: !!whoami?.id,
  })

  const activeSubscription = billingSubscriptionQuery.data
  const subscribedPlan = useMemo(() => {
    if (!activeSubscription?.plan) {
      return currentPlan
    }

    return (
      sortedPlans.find((plan) => matchesPlanIdentifier(plan, activeSubscription.plan)) ??
      currentPlan
    )
  }, [activeSubscription?.plan, currentPlan, sortedPlans])

  const hasExistingSubscription = useMemo(() => {
    if (activeSubscription) {
      return Boolean(
        activeSubscription.plan ||
        activeSubscription.source ||
        activeSubscription.productId ||
        activeSubscription.status,
      )
    }

    return role != null && role !== UserRole.Free
  }, [activeSubscription, role])

  const daysLeft = useMemo(() => {
    if (!roleEndAt) {
      return null
    }

    const difference = dayjs(roleEndAt).diff(dayjs(), "day")
    return Math.max(difference, 0)
  }, [roleEndAt])

  const averageSavings = useMemo(() => {
    const paidPlans = sortedPlans.filter(
      (plan: PaymentPlan) => (plan.priceInDollars ?? 0) > 0 && (plan.priceInDollarsAnnual ?? 0) > 0,
    )

    if (paidPlans.length === 0) {
      return 0
    }

    const total = paidPlans.reduce((acc, plan: PaymentPlan) => {
      const monthlyTotal = (plan.priceInDollars ?? 0) * 12
      const yearlyTotal = plan.priceInDollarsAnnual ?? 0
      if (monthlyTotal === 0) {
        return acc
      }
      const savings = ((monthlyTotal - yearlyTotal) / monthlyTotal) * 100
      return acc + savings
    }, 0)

    return Math.round(total / paidPlans.length)
  }, [sortedPlans])

  const openStripeBillingPortal = useCallback(
    async (flow?: BillingPortalFlow) => {
      const data = await followClient.request<BillingPortalResponse>("/billing/portal", {
        method: "POST",
        body: { returnUrl: flow ? `${proxyEnv.WEB_URL}/settings/plan` : proxyEnv.WEB_URL, flow },
      })
      if (data.code !== 0 || !data.data?.url) {
        throw new Error(data.message || t("subscription.actions.manage_error"))
      }

      await openURL(data.data.url)
    },
    [t],
  )

  const billingPortalMutation = useMutation<void, Error, { flow?: BillingPortalFlow }>({
    mutationFn: ({ flow }) => openStripeBillingPortal(flow),
    onError: () => {
      toast.error(t("subscription.actions.manage_error"))
    },
  })

  const upgradeMutation = useMutation<void, Error, UpgradeVariables>({
    mutationFn: async ({ planId, annual, trial, source: checkoutSource = source }) => {
      const selectedPlan = plans.find((plan: PaymentPlan) => plan.planID === planId)
      const interval = annual ? "year" : "month"
      const store =
        billingProvider === "google-play"
          ? "google"
          : appleIAP && activeSubscription?.source !== "stripe"
            ? "apple"
            : "stripe"
      tracker.upgradeClick({ source: checkoutSource, plan: planId, interval, trial })
      tracker.checkoutStart({ source: checkoutSource, plan: planId, interval, store })
      checkoutMemory.remember(whoami?.id, { plan: planId, interval, source: checkoutSource })

      // Google Play installs must never reach Stripe
      if (billingProvider === "google-play") {
        const productId = selectedPlan ? getGooglePlayProductId(selectedPlan, annual) : null
        if (!googlePlay || !productId) {
          throw new Error(t("subscription.actions.google_play_unavailable"))
        }

        await googlePlay.requestSubscriptionPurchase({
          sku: productId,
          // Lets the server match the purchase to this account
          accountToken: whoami?.appleAppAccountToken,
          replacingProductId:
            activeSubscription?.source === "google" ? activeSubscription.productId : null,
        })
        return
      }

      if (appleIAP && activeSubscription?.source !== "stripe") {
        const productId = annual
          ? selectedPlan?.appleProductIdentifierAnnual
          : selectedPlan?.appleProductIdentifier

        if (!productId) {
          throw new Error(t("subscription.actions.upgrade_error"))
        }

        await appleIAP.requestSubscriptionPurchase({
          sku: productId,
          appAccountToken: whoami?.appleAppAccountToken,
        })
        return
      }

      const response = await authClient.subscription.upgrade({
        plan: planId,
        annual,
        successUrl: "folo://refresh",
        cancelUrl: proxyEnv.WEB_URL,
        disableRedirect: true,
        // The interval the screen started with tells a choice from a default
        metadata: { source: checkoutSource, initial_interval: initialInterval },
      })
      if (response.error?.code === ACTIVE_STRIPE_SUBSCRIPTION_EXISTS_ERROR_CODE) {
        await openStripeBillingPortal()
        return
      }
      if (response.error) {
        throw new Error(response.error.message)
      }

      const redirectUrl =
        typeof response === "object" && response && "data" in response && response.data
          ? (response.data as { url?: string }).url
          : undefined

      if (redirectUrl) {
        await openURL(redirectUrl)
      }
    },
    onError: (error, variables) => {
      tracker.purchaseFail({
        plan: variables.planId,
        store:
          billingProvider === "google-play"
            ? "google"
            : appleIAP && activeSubscription?.source !== "stripe"
              ? "apple"
              : "stripe",
        reason: error.message,
      })
      const message = error.message?.trim() || t("subscription.actions.upgrade_error")
      toast.error(message)
    },
  })

  const handleManageSubscription = useCallback(() => {
    if (activeSubscription?.source === "google" && googlePlay) {
      void googlePlay.openSubscriptionManagement(activeSubscription.productId).catch(() => {
        toast.error(t("subscription.actions.manage_error"))
      })
      return
    }

    billingPortalMutation.mutate({})
  }, [activeSubscription, billingPortalMutation, googlePlay, t])

  const canChangeSubscription = canChangeSubscriptionHere(
    activeSubscription?.source,
    billingProvider,
  )
  const subscriptionManagement = getSubscriptionManagement(
    activeSubscription?.source,
    billingProvider,
  )

  if (!isPaymentEnabled || sortedPlans.length === 0) {
    return (
      <SafeNavigationScrollView
        className="bg-system-grouped-background"
        Header={
          <NavigationBlurEffectHeaderView
            title={t("titles.subscription.long")}
            headerLeft={PlanHeaderBackButton}
          />
        }
      >
        <View className="flex-1 items-center justify-center px-6 py-12">
          <Text className="text-center text-base text-secondary-label">
            {t("subscription.unavailable")}
          </Text>
        </View>
      </SafeNavigationScrollView>
    )
  }

  const summaryPlan = subscribedPlan ?? currentPlan
  const summaryTitle = summaryPlan
    ? t("subscription.summary.current", { plan: summaryPlan.name })
    : t("subscription.summary.free")

  // roleEndAt is the end of the current period for every paid plan, not only for trials
  const isTrial = activeSubscription?.status === "trialing" || role === UserRole.Trial
  let summarySubtitle = t("subscription.summary.free_description")
  if (daysLeft && daysLeft > 0 && isTrial) {
    summarySubtitle = t("subscription.summary.trial_expiring", {
      date: dayjs(roleEndAt).format("MMMM D, YYYY"),
      days: daysLeft,
    })
  } else if (summaryPlan && summaryPlan.role !== UserRole.Free) {
    summarySubtitle = t("subscription.summary.active")
  }

  return (
    <SafeNavigationScrollView
      className="bg-system-grouped-background"
      // A centred column on iPad, as wide as the other settings screens
      contentContainerMaxWidth={760}
      Header={
        <NavigationBlurEffectHeaderView
          title={t("titles.subscription.long")}
          headerLeft={PlanHeaderBackButton}
        />
      }
    >
      <View className="gap-6 px-4 pb-10 pt-6">
        <View className="rounded-3xl bg-secondary-system-grouped-background p-5 shadow-sm">
          <Text className="text-xs font-semibold uppercase text-secondary-label">
            {t("subscription.summary.title")}
          </Text>
          <Text className="mt-2 text-2xl font-semibold text-label">{summaryTitle}</Text>
          <Text className="mt-2 text-sm leading-relaxed text-secondary-label">
            {summarySubtitle}
          </Text>
        </View>

        {/* Paying through Stripe is for installs that sell through Stripe */}
        {billingStatus?.trialWithoutPaymentMethod && billingProvider === "stripe" ? (
          <TrialPaymentCard
            trial={billingStatus.trialWithoutPaymentMethod}
            plan={sortedPlans.find(
              (plan) => plan.planID === billingStatus.trialWithoutPaymentMethod?.plan,
            )}
            isProcessing={billingPortalMutation.isPending}
            onAddPaymentMethod={() =>
              billingPortalMutation.mutate({ flow: "payment_method_update" })
            }
          />
        ) : null}
        {billingStatus?.unpaidRenewal && billingProvider === "stripe" ? (
          <UnpaidRenewalCard renewal={billingStatus.unpaidRenewal} />
        ) : null}
        {billingStatus?.yearlySwitch &&
        activeSubscription?.source === "stripe" &&
        canChangeSubscription ? (
          <YearlySwitchCard
            plan={sortedPlans.find((plan) => plan.planID === billingStatus.yearlySwitch?.plan)}
            isProcessing={upgradeMutation.isPending}
            onSwitch={() =>
              upgradeMutation.mutate({
                planId: billingStatus.yearlySwitch!.plan,
                annual: true,
                source: "yearly_switch",
              })
            }
          />
        ) : null}

        <BillingToggle
          value={billingPeriod}
          onChange={setBillingPeriod}
          averageSavings={averageSavings}
        />

        {policy ? (
          <Text className="px-2 text-xs leading-5 text-secondary-label">
            {t("plan.policy.summary", {
              hours: policy.freeOnlyFeedRefreshIntervalHours,
              freeDays: policy.freeTimelineRetentionDays,
              paidDays: policy.paidTimelineRetentionDays,
            })}
          </Text>
        ) : null}

        <View className="gap-4">
          {plansToShow.map((plan) => {
            const isCurrentPlan =
              matchesPlanIdentifier(plan, activeSubscription?.plan) || plan.role === role
            const isProcessing =
              upgradeMutation.isPending && upgradeMutation.variables?.planId === plan.planID
            const actionType = getPlanActionType({
              plan,
              billingPeriod,
              currentPlan: subscribedPlan ?? currentPlan,
              activeSubscription,
              hasExistingSubscription,
            })
            const googlePlayProduct = googlePlay?.products.get(
              getGooglePlayProductId(plan, billingPeriod === "yearly") ?? "",
            )
            // A Google Play install can only sell a plan whose Google Play product has loaded
            const canPurchase =
              canChangeSubscription && (billingProvider !== "google-play" || !!googlePlayProduct)

            const appleProduct = appleIAP
              ? appleProductsById.get(getAppleProductIdForBillingPeriod(plan, billingPeriod) ?? "")
              : undefined
            const appleFreeTrial = appleTrialEligibility.data
              ? getAppleFreeTrial(appleProduct)
              : null
            const sellsThroughApple = !!appleIAP && activeSubscription?.source !== "stripe"
            // Each store says whether the account can still start a free trial
            const offersTrial =
              billingProvider === "google-play"
                ? !!googlePlayProduct?.freeTrial
                : sellsThroughApple
                  ? !!appleFreeTrial
                  : billingStatus
                    ? billingStatus.trialEligible
                    : true

            return (
              <PlanCard
                key={plan.planID ?? plan.name}
                plan={plan}
                refreshHours={policy?.paidFeedRefreshHours[plan.role]}
                billingPeriod={billingPeriod}
                actionType={actionType}
                isCurrentPlan={isCurrentPlan}
                isPicked={!!selection?.plan && selection.plan === plan.planID}
                storeProduct={
                  appleIAP
                    ? appleProduct
                      ? { displayPrice: appleProduct.displayPrice, freeTrial: appleFreeTrial }
                      : undefined
                    : googlePlayProduct
                }
                onUpgrade={
                  plan.planID &&
                  actionType &&
                  actionType !== "current" &&
                  actionType !== "coming-soon" &&
                  canPurchase &&
                  (!hasExistingSubscription || billingSubscriptionQuery.isFetched)
                    ? () =>
                        upgradeMutation.mutate({
                          planId: plan.planID as string,
                          annual: billingPeriod === "yearly",
                          trial: offersTrial,
                        })
                    : undefined
                }
                onManageSubscription={handleManageSubscription}
                subscriptionManagement={subscriptionManagement}
                isProcessing={isProcessing || isPurchasing || isProcessingPurchase}
                isManaging={billingPortalMutation.isPending}
                activeSubscription={billingSubscriptionQuery.data}
                // The free trial only for accounts that can still start one. A store's card says
                // how long it lasts next to the price
                upgradeButtonText={
                  !offersTrial
                    ? undefined
                    : billingProvider === "stripe" && billingStatus?.trialDays
                      ? t("plan.trial_cta", { days: billingStatus.trialDays })
                      : t("upgrade.cta.trial")
                }
              />
            )
          })}
        </View>

        {googlePlay && (!googlePlay.connected || isGooglePlayUnavailable) ? (
          <Text className="px-2 text-center text-sm leading-5 text-secondary-label">
            {t("subscription.actions.google_play_not_connected")}
          </Text>
        ) : null}

        {storeBilling && (
          <Pressable
            accessibilityRole="button"
            onPress={() => void storeBilling.restoreSubscriptionPurchases()}
            disabled={isRestoring}
            className="h-11 items-center justify-center rounded-full border border-opaque-separator/60 bg-secondary-system-grouped-background disabled:opacity-60"
          >
            {isRestoring ? (
              <ActivityIndicator />
            ) : (
              <Text className="text-base font-medium text-label">
                {t("subscription.actions.restore")}
              </Text>
            )}
          </Pressable>
        )}

        {storeBilling && (
          <View className="gap-1 px-2">
            <Text className="text-center text-xs leading-5 text-secondary-label">
              {appleIAP
                ? t("subscription.legal.auto_renewal_apple")
                : t("subscription.legal.auto_renewal_google")}
            </Text>
            <View className="flex-row flex-wrap justify-center gap-x-2">
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  void openURL(appleIAP ? APPLE_STANDARD_EULA_URL : TERMS_OF_SERVICE_URL)
                }
                className="min-h-11 justify-center px-2"
              >
                <Text className="text-center text-sm text-link underline">
                  {appleIAP
                    ? t("subscription.legal.terms_of_use")
                    : t("subscription.legal.terms_of_service")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="link"
                onPress={() => void openURL("https://folo.is/privacy-policy")}
                className="min-h-11 justify-center px-2"
              >
                <Text className="text-center text-sm text-link underline">
                  {t("subscription.legal.privacy_policy")}
                </Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>
    </SafeNavigationScrollView>
  )
}

const BillingToggle = ({
  value,
  onChange,
  averageSavings,
}: {
  value: BillingPeriod
  onChange: (value: BillingPeriod) => void
  averageSavings: number
}) => {
  const { t } = useTranslation("settings")
  const activeBackground = useColor("quaternarySystemFill")
  const indicatorTranslate = useRef(new Animated.Value(0)).current
  const indicatorWidth = useRef(new Animated.Value(0)).current
  const segmentLayouts = useRef<Partial<Record<BillingPeriod, SegmentLayout>>>({})
  const [indicatorReady, setIndicatorReady] = useState(false)

  const animateIndicator = useCallback(
    (period: BillingPeriod, animated: boolean) => {
      const layout = segmentLayouts.current[period]
      if (!layout) return

      if (!animated) {
        indicatorTranslate.setValue(layout.x)
        indicatorWidth.setValue(layout.width)
        return
      }

      Animated.spring(indicatorTranslate, {
        toValue: layout.x,
        useNativeDriver: false,
        damping: 18,
        stiffness: 180,
      }).start()

      Animated.timing(indicatorWidth, {
        toValue: layout.width,
        duration: 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: false,
      }).start()
    },
    [indicatorTranslate, indicatorWidth],
  )

  const handleLayout = useCallback(
    (period: BillingPeriod) => (event: LayoutChangeEvent) => {
      const { width, x } = event.nativeEvent.layout
      segmentLayouts.current[period] = { width, x }
      const measuredAll = BILLING_SEGMENTS.every((option) => segmentLayouts.current[option])
      if (!measuredAll) return
      if (!indicatorReady) {
        setIndicatorReady(true)
      }
      // Every time, not only the first: a rotation or a window resize moves the segments
      animateIndicator(value, false)
    },
    [animateIndicator, indicatorReady, value],
  )

  useEffect(() => {
    if (indicatorReady) {
      animateIndicator(value, true)
    }
  }, [animateIndicator, indicatorReady, value])

  return (
    <View className="relative flex-row rounded-full bg-secondary-system-grouped-background p-1">
      {indicatorReady ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.billingSegmentIndicator,
            {
              backgroundColor: activeBackground,
              transform: [{ translateX: indicatorTranslate }],
              width: indicatorWidth,
            },
          ]}
        />
      ) : null}
      {BILLING_SEGMENTS.map((option) => {
        const selected = value === option
        const showSavings = option === "yearly" && averageSavings > 0
        const savingsLabel = t("subscription.billing.yearly_savings", { value: averageSavings })

        return (
          <Pressable
            key={option}
            accessibilityRole="button"
            onPress={() => {
              if (!selected) {
                onChange(option)
              }
            }}
            onLayout={handleLayout(option)}
            className="flex-1 items-center justify-center rounded-full px-4 py-3"
          >
            <View className="items-center">
              <Text
                className={cn(
                  "text-sm font-medium",
                  selected ? "text-label" : "text-secondary-label",
                )}
              >
                <Text>
                  {option === "monthly"
                    ? t("subscription.billing.monthly")
                    : t("subscription.billing.yearly")}
                </Text>
                <Text
                  className={cn(
                    "text-center text-xs font-semibold text-green",
                    !showSavings && "opacity-0",
                  )}
                >
                  {" "}
                  {showSavings ? savingsLabel : " "}
                </Text>
              </Text>
            </View>
          </Pressable>
        )
      })}
    </View>
  )
}

const PlanCard = ({
  plan,
  refreshHours,
  billingPeriod,
  actionType,
  isCurrentPlan,
  storeProduct,
  onUpgrade,
  onManageSubscription,
  subscriptionManagement,
  isProcessing,
  isManaging,
  activeSubscription,
  upgradeButtonText,
  isPicked,
}: {
  plan: PaymentPlan
  /** How often the plan's feeds refresh, which its limits leave out */
  refreshHours?: FeedRefreshHours
  billingPeriod: BillingPeriod
  actionType: PlanActionType
  isCurrentPlan: boolean
  /** The plan a paywall or a plan link picked */
  isPicked?: boolean
  storeProduct?: { displayPrice?: string; freeTrial?: GooglePlayFreeTrial | null } | null
  onUpgrade?: () => void
  onManageSubscription?: () => void
  subscriptionManagement: SubscriptionManagement
  isProcessing?: boolean
  isManaging?: boolean
  activeSubscription?: ActiveSubscription
  upgradeButtonText?: string
}) => {
  const { t } = useTranslation("settings")

  const isPaidPlan = plan.role !== UserRole.Free

  const regularPrice = isPaidPlan
    ? billingPeriod === "yearly"
      ? (plan.priceInDollarsAnnual ?? 0) / 12
      : (plan.priceInDollars ?? 0)
    : 0

  const discountPrice = isPaidPlan
    ? billingPeriod === "yearly"
      ? (plan.priceInDollarsInDiscountAnnual ?? 0) / 12
      : (plan.priceInDollarsInDiscount ?? 0)
    : 0

  const hasDiscount = isPaidPlan && discountPrice > 0 && discountPrice < regularPrice

  const displayPrice = !isPaidPlan ? 0 : hasDiscount ? discountPrice : regularPrice
  const formattedPrice = isPaidPlan
    ? storeProduct?.displayPrice || formatCurrency(displayPrice)
    : t("subscription.price.free")

  const formattedRegularPrice =
    hasDiscount && regularPrice > 0 ? formatCurrency(regularPrice) : undefined
  const discountPercentage = hasDiscount
    ? Math.round(((regularPrice - discountPrice) / regularPrice) * 100)
    : 0
  const discountLabel =
    discountPercentage > 0
      ? t("subscription.discount.tag", { value: discountPercentage })
      : undefined
  const freeTrial = isPaidPlan ? storeProduct?.freeTrial : null
  const freeTrialLabel = freeTrial
    ? freeTrial.unit === "day"
      ? t("subscription.price.free_trial_days", { count: freeTrial.count })
      : t("subscription.price.free_trial_months", { count: freeTrial.count })
    : undefined

  const priceAnimation = useRef(new Animated.Value(1)).current

  useEffect(() => {
    priceAnimation.setValue(0)
    Animated.spring(priceAnimation, {
      toValue: 1,
      useNativeDriver: false,
      damping: 14,
      stiffness: 180,
    }).start()
  }, [priceAnimation, displayPrice])

  const priceScale = priceAnimation.interpolate({
    inputRange: [0, 1],
    outputRange: [0.95, 1],
  })

  const priceTranslateY = priceAnimation.interpolate({
    inputRange: [0, 1],
    outputRange: [6, 0],
  })

  const periodLabel = !isPaidPlan
    ? ""
    : storeProduct?.displayPrice && billingPeriod === "yearly"
      ? t("subscription.price.per_year")
      : t("subscription.price.per_month")
  // What is charged and when. A store's yearly price is the year's total already; Stripe's shows as
  // its month
  const billingLabel = !isPaidPlan
    ? undefined
    : billingPeriod === "monthly"
      ? t("subscription.price.billed_monthly")
      : storeProduct?.displayPrice
        ? undefined
        : t("subscription.price.billed_yearly", {
            total: formatCurrency(
              plan.priceInDollarsInDiscountAnnual || (plan.priceInDollarsAnnual ?? 0),
            ),
          })

  const planDescription = t(`plan.descriptions.${plan.role}` as const, { defaultValue: "" })

  const features = useMemo(() => {
    // Older servers still send boost points, which read as a 10× or 100× speed-up; the refresh
    // line shows what they do
    const fallbackFeatureOrder = Object.keys(plan.limit || {}).filter(
      (featureKey) => featureKey !== "BOOSTS",
    ) as Array<keyof PaymentFeature>
    const orderedFeatureKeys = [
      ...PLAN_FEATURE_ORDER,
      ...fallbackFeatureOrder.filter((featureKey) => !PLAN_FEATURE_ORDER.includes(featureKey)),
    ]

    return orderedFeatureKeys
      .map((featureKey) => [featureKey, plan.limit?.[featureKey]] as const)
      .filter(([, value]) => isFeatureValueVisible(value))
      .slice(0, 6)
  }, [plan.limit])

  const planNameFallback = plan.name || (plan.role ? UserRoleName[plan.role as UserRole] : "")

  return (
    <View
      className={cn(
        "rounded-3xl bg-secondary-system-grouped-background p-5",
        isCurrentPlan && "border border-accent/50 shadow-lg",
        isPicked && !isCurrentPlan && "border-2 border-accent",
        plan.isComingSoon && "opacity-70",
      )}
    >
      <View className="flex-row items-start justify-between">
        <View className="flex-1">
          <Text className="text-xl font-semibold text-label">{planNameFallback}</Text>
          {planDescription ? (
            <Text className="mt-1 text-sm leading-snug text-secondary-label">
              {planDescription}
            </Text>
          ) : null}
        </View>
        {plan.isPopular ? (
          <View className="rounded-full bg-accent px-2 py-1">
            <Text className="text-xs font-semibold text-white">
              {t("subscription.badge.popular")}
            </Text>
          </View>
        ) : null}
      </View>

      <View className="mt-4">
        <View className="flex-row items-baseline gap-2">
          <Animated.View
            style={{
              opacity: priceAnimation,
              transform: [{ scale: priceScale }, { translateY: priceTranslateY }],
            }}
          >
            <Text className="text-2xl font-bold text-label">{formattedPrice}</Text>
          </Animated.View>
          {periodLabel ? <Text className="text-xs text-secondary-label">{periodLabel}</Text> : null}
        </View>
        {billingLabel ? (
          <Text className="mt-1 text-xs text-secondary-label">{billingLabel}</Text>
        ) : null}
        {formattedRegularPrice ? (
          <Text className="mt-1 text-xs text-secondary-label line-through">
            {formattedRegularPrice}
          </Text>
        ) : null}
        {discountLabel ? (
          <Text className="mt-1 text-xs font-semibold text-green">{discountLabel}</Text>
        ) : null}
        {freeTrialLabel ? (
          <Text className="mt-1 text-xs font-semibold text-green">{freeTrialLabel}</Text>
        ) : null}
      </View>

      <View className="mt-4 gap-2">
        {refreshHours ? (
          <View className="flex-row items-center gap-3">
            <View className="rounded-full bg-green/15 p-1">
              <CheckLineIcon width={14} height={14} color="rgb(40, 205, 65)" />
            </View>
            <Text className="flex-1 text-sm text-label">{t("plan.policy.refresh")}</Text>
            <Text className="text-sm font-medium text-secondary-label">
              {t("plan.policy.refresh_range", { min: refreshHours.min, max: refreshHours.max })}
            </Text>
          </View>
        ) : null}
        {features.map(([featureKey, value]) => {
          const formattedValue = formatFeatureValue(featureKey, value, t)
          const showValue = !(typeof value === "boolean" && value)
          return (
            <View key={featureKey as string} className="flex-row items-center gap-3">
              <View className="rounded-full bg-green/15 p-1">
                <CheckLineIcon width={14} height={14} color="rgb(40, 205, 65)" />
              </View>
              <Text className="flex-1 text-sm text-label">
                {t(`plan.features.${String(featureKey)}` as const, {
                  defaultValue: String(featureKey),
                })}
              </Text>
              {showValue ? (
                <Text
                  className={cn(
                    "text-sm font-medium",
                    value === Number.MAX_SAFE_INTEGER ? "text-accent" : "text-secondary-label",
                  )}
                >
                  {formattedValue === "✓" ? t("subscription.feature.included") : formattedValue}
                </Text>
              ) : (
                <Text className="text-sm font-medium text-secondary-label">
                  {t("subscription.feature.included")}
                </Text>
              )}
            </View>
          )
        })}
      </View>

      <PlanAction
        actionType={actionType}
        onUpgrade={onUpgrade}
        onManageSubscription={onManageSubscription}
        subscriptionManagement={subscriptionManagement}
        isProcessing={isProcessing}
        isManaging={isManaging}
        activeSubscription={activeSubscription}
        upgradeButtonText={upgradeButtonText}
      />
    </View>
  )
}

const PlanAction = ({
  actionType,
  onUpgrade,
  onManageSubscription,
  subscriptionManagement,
  isProcessing,
  isManaging,
  activeSubscription,
  upgradeButtonText,
}: {
  actionType: "current" | "upgrade" | "new" | "coming-soon" | null
  onUpgrade?: () => void
  onManageSubscription?: () => void
  subscriptionManagement: SubscriptionManagement
  isProcessing?: boolean
  isManaging?: boolean
  activeSubscription?: ActiveSubscription
  upgradeButtonText?: string
}) => {
  const { t } = useTranslation("settings")

  const canManageSubscription = !!activeSubscription?.canManage
  const isCanceled = activeSubscription?.status === "canceled"
  const periodEnd = activeSubscription?.trialEnd ?? activeSubscription?.periodEnd
  const effectivePeriodEnd = periodEnd ? new Date(periodEnd) : null

  if (actionType === "coming-soon") {
    return (
      <Text className="mt-5 rounded-full border border-opaque-separator/60 px-4 py-2 text-center text-sm text-secondary-label">
        {t("subscription.actions.comingSoon")}
      </Text>
    )
  }

  if (actionType === "current") {
    return (
      <View className="mt-5 gap-1.5">
        {canManageSubscription && (
          <View className="flex-row items-center justify-center gap-1.5">
            <View
              className={cn(
                "size-1.5 rounded-full",
                isCanceled
                  ? "bg-yellow"
                  : activeSubscription?.status === "trialing"
                    ? "bg-blue"
                    : "bg-green",
              )}
            />
            <Text className="text-xs text-secondary-label">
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
            </Text>
          </View>
        )}
        {subscriptionManagement !== "manage-button" ? (
          <Text className="rounded-2xl bg-secondary-system-fill px-4 py-3 text-center text-sm leading-5 text-secondary-label">
            {subscriptionManagement === "apple-hint"
              ? t("plan.manage_subscription_hint_apple")
              : t("plan.manage_subscription_hint_other_platform")}
          </Text>
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={onManageSubscription}
            disabled={!canManageSubscription || isManaging}
            className={cn(
              "h-11 items-center justify-center rounded-full border border-opaque-separator/60",
              !canManageSubscription && "opacity-50",
            )}
          >
            {isManaging ? (
              <ActivityIndicator />
            ) : (
              <Text className="text-base font-medium text-label">
                {canManageSubscription ? t("plan.manage_subscription") : t("plan.current_plan")}
              </Text>
            )}
          </Pressable>
        )}
      </View>
    )
  }

  if ((actionType === "upgrade" || actionType === "new") && onUpgrade) {
    return (
      <Pressable
        accessibilityRole="button"
        onPress={onUpgrade}
        disabled={isProcessing}
        className="mt-5 h-11 items-center justify-center rounded-full bg-accent disabled:opacity-70"
      >
        {isProcessing ? (
          <ActivityIndicator color="white" />
        ) : (
          <Text className="text-base font-semibold text-white">
            {actionType === "new"
              ? (upgradeButtonText ?? t("subscription.actions.upgrade"))
              : t("subscription.actions.upgrade")}
          </Text>
        )}
      </Pressable>
    )
  }

  return null
}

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

/** A card above the plans: what happened to a plan or is about to, and the button to act on it */
const PlanNoticeCard = ({
  title,
  description,
  action,
  onPress,
  isProcessing = false,
  isQuiet = false,
}: {
  title: string
  description: string
  action: string
  onPress: () => void
  isProcessing?: boolean
  /** An offer, rather than something the plan ends without */
  isQuiet?: boolean
}) => (
  <View className="gap-3 rounded-3xl bg-secondary-system-grouped-background p-5">
    <Text className="text-base font-semibold text-label">{title}</Text>
    <Text className="text-sm leading-relaxed text-secondary-label">{description}</Text>
    <Pressable
      accessibilityRole="button"
      disabled={isProcessing}
      onPress={onPress}
      className={cn(
        "h-11 items-center justify-center rounded-full disabled:opacity-60",
        isQuiet ? "border border-opaque-separator/60" : "bg-accent",
      )}
    >
      {isProcessing ? (
        <ActivityIndicator color={isQuiet ? undefined : "white"} />
      ) : (
        <Text
          className={cn(
            "text-base",
            isQuiet ? "font-medium text-label" : "font-semibold text-white",
          )}
        >
          {action}
        </Text>
      )}
    </Pressable>
  </View>
)

/** A trial that started without a payment method and ends the plan unless one is added */
const TrialPaymentCard = ({
  trial,
  plan,
  isProcessing,
  onAddPaymentMethod,
}: {
  trial: NonNullable<BillingStatus["trialWithoutPaymentMethod"]>
  plan: PaymentPlan | undefined
  isProcessing: boolean
  onAddPaymentMethod: () => void
}) => {
  const { t } = useTranslation("settings")

  // The payment method is added in the browser, so look again whenever the reader comes back
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void queryClient.invalidateQueries({ queryKey: billingStatusQueryKey })
      }
    })
    return () => subscription.remove()
  }, [])

  if (!plan) return null

  const price =
    trial.interval === "year"
      ? t("plan.trial_payment.price_year", {
          price: formatCurrency(plan.priceInDollarsAnnual ?? 0),
        })
      : t("plan.trial_payment.price_month", { price: formatCurrency(plan.priceInDollars ?? 0) })
  return (
    <PlanNoticeCard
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
      action={t("plan.trial_payment.cta")}
      isProcessing={isProcessing}
      onPress={() => {
        tracker.upgradeClick({
          source: "trial_payment",
          plan: trial.plan,
          interval: trial.interval,
          trial: true,
        })
        onAddPaymentMethod()
      }}
    />
  )
}

/** A plan Stripe ended over an unpaid renewal (often an Alipay trial), with its invoice to pay */
const UnpaidRenewalCard = ({
  renewal,
}: {
  renewal: NonNullable<BillingStatus["unpaidRenewal"]>
}) => {
  const { t } = useTranslation("settings")
  const planName = renewal.plan.charAt(0).toUpperCase() + renewal.plan.slice(1)
  const amount = formatMoney(renewal.amount, renewal.currency)

  return (
    <PlanNoticeCard
      title={t("plan.unpaid_renewal.title", { plan: planName })}
      description={t("plan.unpaid_renewal.description", {
        date: dayjs(renewal.endedAt).format("MMMM D, YYYY"),
        amount,
      })}
      action={t("plan.unpaid_renewal.cta", { amount })}
      onPress={() => {
        tracker.checkoutStart({
          source: "unpaid_renewal",
          plan: renewal.plan,
          interval: "month",
          store: "stripe",
        })
        void openURL(renewal.url)
      }}
    />
  )
}

/** A running monthly Stripe plan, offered the yearly price */
const YearlySwitchCard = ({
  plan,
  isProcessing,
  onSwitch,
}: {
  plan: PaymentPlan | undefined
  isProcessing: boolean
  onSwitch: () => void
}) => {
  const { t } = useTranslation("settings")
  if (!plan || !plan.priceInDollars) return null
  const savings = Math.round(
    ((plan.priceInDollars * 12 - (plan.priceInDollarsAnnual ?? 0)) / (plan.priceInDollars * 12)) *
      100,
  )

  return (
    <PlanNoticeCard
      title={t("plan.yearly_switch.title", { value: savings })}
      description={t("plan.yearly_switch.description", { plan: plan.name })}
      action={t("plan.yearly_switch.cta")}
      isProcessing={isProcessing}
      isQuiet
      onPress={onSwitch}
    />
  )
}
