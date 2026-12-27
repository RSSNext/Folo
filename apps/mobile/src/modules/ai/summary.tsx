import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import { cn } from "@follow/utils"
import { getUpgradeRequirement, PLAN_IDS, recommendPlanForUpgrade } from "@follow/utils/upgrade"
import { FollowAPIError } from "@follow-app/client-sdk"
import type { FC, ReactNode } from "react"
import * as React from "react"
import { useTranslation } from "react-i18next"
import type { LayoutChangeEvent } from "react-native"
import { Clipboard, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native"
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useColor } from "react-native-uikit-colors"

import { useIsPaymentEnabled, useServerConfigs } from "@/src/atoms/server-configs"
import { BottomModal } from "@/src/components/ui/modal/BottomModal"
import { Text } from "@/src/components/ui/typography/Text"
import { AiCuteReIcon } from "@/src/icons/ai_cute_re"
import { CloseCuteReIcon } from "@/src/icons/close_cute_re"
import { CopyCuteReIcon } from "@/src/icons/copy_cute_re"
import { PowerMonoIcon } from "@/src/icons/power_mono"
import { RightCuteReIcon } from "@/src/icons/right_cute_re"
import { getFetchErrorMessage } from "@/src/lib/error-parser"
import * as Haptics from "@/src/lib/haptics"
import { isAndroid, isIOS } from "@/src/lib/platform"
import { toast } from "@/src/lib/toast"
import { navigateToPlanScreen } from "@/src/modules/settings/routes/navigateToPlanScreen"

/** The source of the plan screen and checkouts opened from a summary the plan refused */
const SUMMARY_UPGRADE_SOURCE = "summary_limit"
// Once the day's quota is used up every article shows the prompt, so it counts once a day
let lastSummaryPaywallDay: string | null = null

export const AISummary: FC<{
  className?: string
  summary?: string | ReactNode
  pending?: boolean
  rawSummaryForCopy?: string
  error?: unknown
  onRetry?: () => void
}> = ({ className, summary, pending = false, rawSummaryForCopy, error, onRetry }) => {
  const { t } = useTranslation()
  const opacity = useSharedValue(0.3)
  const height = useSharedValue(0)
  const [isSheetOpen, setSheetOpen] = React.useState(false)
  React.useEffect(() => {
    if (pending) {
      opacity.value = withRepeat(
        withSequence(
          withTiming(1, {
            duration: 800,
          }),
          withTiming(0.3, {
            duration: 800,
          }),
        ),
        -1,
      )
    } else {
      opacity.value = 1
    }
  }, [opacity, pending])
  const animatedContentStyle = useAnimatedStyle(() => ({
    height: height.value,
    opacity:
      height.value === 0
        ? 0
        : withTiming(1, {
            duration: 200,
          }),
    overflow: "hidden",
  }))
  const loadingPulseStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }))
  const [contentHeight, setContentHeight] = React.useState(0)
  const measureContent = (event: LayoutChangeEvent) => {
    setContentHeight(event.nativeEvent.layout.height + 10)
    height.value = withSpring(event.nativeEvent.layout.height + 10, {
      duration: 200,
      dampingRatio: 0.8,
      overshootClamping: true,
    })
  }
  const purpleColor = useColor("purple")
  const isPaymentEnabled = useIsPaymentEnabled()
  const followApiError = error instanceof FollowAPIError ? error : null
  const shouldSuggestUpgrade = Boolean(isPaymentEnabled && followApiError?.status === 402)
  const role = useUserRole()
  const plans = useServerConfigs()?.PAYMENT_PLAN_LIST
  React.useEffect(() => {
    if (!shouldSuggestUpgrade) return
    const today = new Date().toISOString().slice(0, 10)
    if (lastSummaryPaywallDay === today) return
    lastSummaryPaywallDay = today
    tracker.paywallView({ source: SUMMARY_UPGRADE_SOURCE, role: role ?? undefined })
  }, [role, shouldSuggestUpgrade])
  const errorDetail =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? getFetchErrorMessage(error)
        : undefined
  const showErrorContent = Boolean(error && !shouldSuggestUpgrade)
  const errorTitle = t("ai.summary_not_available")
  const upgradeTitle = t("ai.summary_upgrade_required_title")
  const upgradeDescription = t("ai.summary_upgrade_required_description")
  const upgradeCTA = t("ai.summary_upgrade_view_plans")
  const loadingTitle = t("ai.summary_generating")
  const summaryTitle = t("entry_content.ai_summary")
  const handleUpgradePress = () => {
    void Haptics.selectionAsync()
    const available = plans ?? []
    const currentTier = available.find((plan) => plan.role === role)?.tier ?? 0
    const planId = recommendPlanForUpgrade(
      available,
      getUpgradeRequirement(error),
      currentTier,
    )?.planID
    void navigateToPlanScreen({
      plan: PLAN_IDS.find((id) => id === planId),
      source: SUMMARY_UPGRADE_SOURCE,
    })
  }

  // Check if summary is a React element or string
  const isReactElement = React.isValidElement(summary)
  const summaryText = typeof summary === "string" ? summary : ""
  const summaryTextForSheet = (rawSummaryForCopy || summaryText).trim()
  if (!pending && !summary && !error) return null
  const renderSummaryContent = (forMeasurement: boolean) => {
    if (pending) {
      return (
        <View className="mt-2 gap-3">
          <View className="flex-row items-center gap-2">
            <Animated.View className="size-2.5 rounded-full bg-purple" style={loadingPulseStyle} />
            <Text className="text-[14px] leading-5 text-secondary-label">{loadingTitle}</Text>
          </View>
          <View className="gap-2">
            <Animated.View
              className="h-3 rounded-full bg-quaternary-system-fill"
              style={[styles.loadingLine, styles.loadingLinePrimary, loadingPulseStyle]}
            />
            <Animated.View
              className="h-3 rounded-full bg-quaternary-system-fill"
              style={[styles.loadingLine, styles.loadingLineSecondary, loadingPulseStyle]}
            />
            <Animated.View
              className="h-3 rounded-full bg-quaternary-system-fill"
              style={[styles.loadingLine, styles.loadingLineTertiary, loadingPulseStyle]}
            />
          </View>
        </View>
      )
    }

    if (shouldSuggestUpgrade) {
      return (
        <UpgradePrompt
          forMeasurement={forMeasurement}
          iconColor={purpleColor}
          title={upgradeTitle}
          description={upgradeDescription}
          ctaLabel={upgradeCTA}
          onPress={handleUpgradePress}
        />
      )
    }

    if (showErrorContent) {
      return (
        <ErrorContent
          forMeasurement={forMeasurement}
          message={errorTitle}
          detail={errorDetail}
          onRetry={onRetry}
        />
      )
    }

    if (isReactElement) {
      return <View className="mt-2">{summary}</View>
    }

    return (
      <Text className="mt-2 text-base leading-6 text-label" selectable={!forMeasurement}>
        {summaryText.trim()}
      </Text>
    )
  }
  const mainContent = (
    <Animated.View
      className={cn(
        "my-2 rounded-xl border-opaque-separator/50",
        isReactElement ? "px-4 pt-4" : "p-4",
        // Opacity modifier style incorrectly applied in Android
        isAndroid ? "bg-secondary-system-background" : "bg-secondary-system-background/30",
        className,
      )}
      style={styles.card}
    >
      <View className="mb-2 flex-row items-center justify-between">
        <View className="flex-row items-center gap-2">
          <AiCuteReIcon height={16} width={16} color={purpleColor} />
          <Text className="text-[16px] font-semibold text-label">{summaryTitle}</Text>
        </View>
        {summaryTextForSheet && (
          <Pressable
            onPress={() => {
              Clipboard.setString(summaryTextForSheet)
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
              toast.success(t("app.copied_to_clipboard", { ns: "common" }))
            }}
            onLongPress={() => setSheetOpen(true)}
            className="rounded-full bg-quaternary-system-fill p-1.5 active:opacity-70"
            hitSlop={{
              top: 8,
              bottom: 8,
              left: 8,
              right: 8,
            }}
          >
            <CopyCuteReIcon width={14} height={14} color={purpleColor} />
          </Pressable>
        )}
      </View>
      <Animated.View style={animatedContentStyle}>
        <View
          style={{
            height: contentHeight,
          }}
        >
          {renderSummaryContent(false)}
        </View>
      </Animated.View>

      <View className="absolute w-full opacity-0" pointerEvents="none">
        <View onLayout={measureContent}>{renderSummaryContent(true)}</View>
      </View>
    </Animated.View>
  )
  return (
    <>
      <Pressable onLongPress={summaryTextForSheet ? () => setSheetOpen(true) : undefined}>
        {mainContent}
      </Pressable>
      <SelectableTextSheet
        visible={isSheetOpen}
        onClose={() => setSheetOpen(false)}
        text={summaryTextForSheet}
      />
    </>
  )
}

const ErrorContent = ({
  forMeasurement,
  message,
  detail,
  onRetry,
}: {
  forMeasurement: boolean
  message: string
  detail?: string
  onRetry?: () => void
}) => {
  const { t } = useTranslation()
  return (
    <View className="mt-3">
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 text-[14px] leading-[20px] text-red">{message}</Text>
      </View>
      {!!detail && (
        <Text className="mt-1 text-[13px] leading-[18px] text-secondary-label">{detail}</Text>
      )}
      {onRetry &&
        (forMeasurement ? (
          <View className="mt-3 self-start rounded-full bg-quaternary-system-fill px-4 py-2">
            <Text className="text-[14px] font-medium text-label">
              {t("retry", { ns: "common" })}
            </Text>
          </View>
        ) : (
          <Pressable
            onPress={onRetry}
            className="mt-3 self-start rounded-full bg-quaternary-system-fill px-4 py-2"
          >
            <Text className="text-[14px] font-medium text-label">
              {t("retry", { ns: "common" })}
            </Text>
          </Pressable>
        ))}
    </View>
  )
}

const UpgradePrompt = ({
  forMeasurement,
  iconColor,
  title,
  description,
  ctaLabel,
  onPress,
}: {
  forMeasurement: boolean
  iconColor: string
  title: string
  description: string
  ctaLabel: string
  onPress: () => void
}) => {
  return (
    <View className="mt-2 flex-row items-start gap-3">
      {/* Icon */}
      <View className="relative">
        <View className="rounded-lg bg-purple p-2.5">
          <PowerMonoIcon width={18} height={18} color="white" />
        </View>
      </View>

      {/* Content */}
      <View className="flex-1 gap-1">
        {/* Title */}
        <Text className="text-sm font-medium text-label">{title}</Text>

        {/* Description */}
        <Text className="text-sm text-secondary-label">{description}</Text>

        {/* CTA Button */}
        {forMeasurement ? (
          <View className="mt-1 flex-row items-center gap-1 self-start">
            <Text className="text-[13px] font-medium" style={{ color: iconColor }}>
              {ctaLabel}
            </Text>
          </View>
        ) : (
          <Pressable
            onPress={onPress}
            className="mt-1 flex-row items-center gap-1 self-start active:opacity-70"
          >
            <Text className="text-[13px] font-medium" style={{ color: iconColor }}>
              {ctaLabel}
            </Text>
            <RightCuteReIcon width={14} height={14} color={iconColor} />
          </Pressable>
        )}
      </View>
    </View>
  )
}

const SelectableTextSheet: FC<{
  visible: boolean
  onClose: () => void
  text: string
}> = ({ visible, onClose, text }) => {
  const { t } = useTranslation()
  const insets = useSafeAreaInsets()
  const textColor = useColor("label")
  const handleCopyAll = () => {
    Clipboard.setString(text)
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    onClose()
  }
  return (
    <BottomModal visible={visible} onClose={onClose}>
      <View
        className="m-4 mb-0 flex flex-1"
        style={{
          paddingBottom: insets.bottom + 10,
        }}
      >
        <View className="mb-4 flex-row items-center justify-between">
          <Pressable
            onPress={handleCopyAll}
            className="rounded-full bg-zinc-100 p-2 active:opacity-80 dark:bg-zinc-800"
          >
            <CopyCuteReIcon width={18} height={18} color={textColor} />
          </Pressable>
          <Text className="text-lg font-semibold text-label">{t("entry_content.ai_summary")}</Text>
          <Pressable
            onPress={onClose}
            className="rounded-full bg-zinc-100 p-2 active:opacity-80 dark:bg-zinc-800"
          >
            <CloseCuteReIcon width={18} height={18} color={textColor} />
          </Pressable>
        </View>
        <ScrollView showsVerticalScrollIndicator={false}>
          <SelectableText className="text-base leading-6 text-label">{text}</SelectableText>
        </ScrollView>
      </View>
    </BottomModal>
  )
}

/**
 * A component that allows text selection on both iOS and Android.
 *
 * https://stackoverflow.com/a/78267868
 */
function SelectableText({ className, children }: { className?: string; children: ReactNode }) {
  if (isIOS) {
    return (
      <TextInput multiline editable={false} className={className}>
        {children}
      </TextInput>
    )
  } else {
    return (
      <Text selectable className={className}>
        {children}
      </Text>
    )
  }
}
const styles = StyleSheet.create({
  card: {
    borderWidth: 0.5,
    elevation: 2,
  },
  loadingLine: {
    borderRadius: 999,
  },
  loadingLinePrimary: {
    width: "100%",
  },
  loadingLineSecondary: {
    width: "86%",
  },
  loadingLineTertiary: {
    width: "72%",
  },
})
