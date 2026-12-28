import { AutoResizeHeight } from "@follow/components/ui/auto-resize-height/index.js"
import { MotionButtonBase } from "@follow/components/ui/button/index.js"
import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { UpgradeRequirement } from "@follow/utils/upgrade"
import { getUpgradeRequirement, PLAN_IDS, recommendPlanForUpgrade } from "@follow/utils/upgrade"
import { cn } from "@follow/utils/utils"
import { FollowAPIError } from "@follow-app/client-sdk"
import type { ReactNode } from "react"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"

import { useIsPaymentEnabled, useServerConfigs } from "~/atoms/server-configs"
import { useSpotlightSettingKey } from "~/atoms/settings/spotlight"
import { CopyButton } from "~/components/ui/button/CopyButton"
import { Markdown } from "~/components/ui/markdown/Markdown"
import { useFeature } from "~/hooks/biz/useFeature"
import { openPlanPage } from "~/modules/plan-upgrade/plan-selection"

interface AISummaryCardBaseProps {
  /** Summary content to display */
  content?: string | null
  /** Whether the summary is currently loading */
  isLoading?: boolean
  /** Additional className for the container */
  className?: string
  /** Custom header content (replaces default AI Summary header) */
  headerContent?: ReactNode
  /** Additional content to render below the summary */
  footerContent?: ReactNode
  /** Custom loading state component */
  loadingComponent?: ReactNode
  /** Title text for the AI Summary header */
  title?: string
  /** Whether to show the copy button */
  showCopyButton?: boolean
  /** Whether to show the Ask AI button when there's content */
  showAskAIButton?: boolean
  /** Callback when Ask AI button is clicked */
  onAskAI?: () => void

  error?: Error | null
}

const DefaultLoadingState = () => (
  <div className="space-y-2">
    <div className="h-3 w-full animate-pulse rounded-lg bg-material-ultra-thick" />
    <div className="h-3 w-[92%] animate-pulse rounded-lg bg-material-ultra-thick" />
    <div className="h-3 w-[85%] animate-pulse rounded-lg bg-material-ultra-thick" />
  </div>
)

/** The source of the plan page and checkouts opened from a summary the plan refused */
const SUMMARY_UPGRADE_SOURCE = "summary_limit"
// Once the day's quota is used up every article shows the prompt, so it counts once a day
let lastSummaryPaywallDay: string | null = null

const DefaultEmptyState = ({
  message,
  shouldSuggestUpgrade,
  requirement,
}: {
  message: string
  shouldSuggestUpgrade?: boolean
  requirement?: UpgradeRequirement | null
}) => {
  const { t } = useTranslation("app")
  const role = useUserRole()
  const plans = useServerConfigs()?.PAYMENT_PLAN_LIST

  useEffect(() => {
    if (!shouldSuggestUpgrade) return
    const today = new Date().toISOString().slice(0, 10)
    if (lastSummaryPaywallDay === today) return
    lastSummaryPaywallDay = today
    tracker.paywallView({ source: SUMMARY_UPGRADE_SOURCE, role: role ?? undefined })
  }, [role, shouldSuggestUpgrade])

  const openPlans = () => {
    const available = plans ?? []
    const currentTier = available.find((plan) => plan.role === role)?.tier ?? 0
    const planId = recommendPlanForUpgrade(available, requirement, currentTier)?.planID
    openPlanPage({
      plan: PLAN_IDS.find((id) => id === planId),
      source: SUMMARY_UPGRADE_SOURCE,
    })
  }

  if (shouldSuggestUpgrade) {
    return (
      <button
        type="button"
        onClick={openPlans}
        className="group/upgrade relative flex items-start gap-3 text-left"
      >
        {/* Icon with glow */}
        <div className="relative flex-shrink-0">
          <div className="center relative size-9 rounded-lg bg-gradient-to-br from-purple-500 to-blue-500">
            <i className="i-mgc-power-mono text-xl text-white" />
          </div>
        </div>

        <div className="flex-1 space-y-2">
          {/* Title */}
          <h3 className="text-sm font-medium leading-snug text-text">{message}</h3>

          {/* Description */}
          <p className="text-xs leading-relaxed text-text-tertiary">
            {t("ai.summary_upgrade_required_description")}
          </p>

          {/* CTA */}
          <div className="flex items-center gap-1 text-xs font-medium text-purple-600 dark:text-purple-400">
            <span>{t("ai.summary_upgrade_view_plans")}</span>
            <i className="i-mgc-right-cute-re text-sm" />
          </div>
        </div>
      </button>
    )
  }

  return (
    <div className="text-center">
      <p className="text-sm text-text-secondary">{message}</p>
    </div>
  )
}

export const AISummaryCardBase: React.FC<AISummaryCardBaseProps> = ({
  content,
  isLoading = false,
  className,
  headerContent,
  footerContent,
  loadingComponent,
  title,
  showCopyButton = true,
  showAskAIButton = false,
  onAskAI,
  error,
}) => {
  const { t } = useTranslation("app")
  const aiEnabled = useFeature("ai")
  const spotlightRules = useSpotlightSettingKey("spotlights")

  const hasContent = !isLoading && content
  const shouldSuggestUpgrade =
    useIsPaymentEnabled() && error instanceof FollowAPIError ? error.status === 402 : undefined

  return (
    <div
      className={cn(
        "group relative overflow-hidden rounded-2xl border p-5 shadow-sm backdrop-blur-xl transition-shadow duration-300",
        "border-purple-200/30 bg-gradient-to-b from-purple-50/30 via-white/50 to-blue-50/20",
        "dark:border-purple-800/30 dark:from-purple-950/30 dark:via-neutral-900/50 dark:to-blue-950/20",
        "hover:shadow-md hover:shadow-purple-100/20 dark:hover:shadow-purple-900/10",

        isLoading &&
          "before:absolute before:inset-0 before:-z-10 before:animate-[pulse_2s_cubic-bezier(0.4,0,0.6,1)_infinite] before:bg-gradient-to-r before:from-purple-100/0 before:via-purple-300/10 before:to-purple-100/0 dark:before:from-purple-900/0 dark:before:via-purple-600/10 dark:before:to-purple-900/0",
        className,
      )}
    >
      {/* Animated background gradient */}
      <div
        className={cn(
          "absolute inset-0 -z-10 bg-gradient-to-br opacity-40",
          "from-purple-100/30 via-transparent to-blue-100/30",
          "dark:from-purple-900/30 dark:to-blue-900/30",
          isLoading && "animate-[glow_4s_ease-in-out_infinite]",
        )}
      />

      {/* Subtle shine effect on hover */}
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-transparent via-white/10 to-transparent opacity-0 transition-opacity duration-500 group-hover:opacity-100 dark:via-white/5" />

      {/* Header */}
      <div className="flex items-center justify-between">
        {headerContent || (
          <div className="flex items-center gap-3">
            {/* Glowing AI icon */}
            <div className="center relative">
              <i
                className={cn(
                  "i-mgc-ai-cute-re text-lg",
                  isLoading
                    ? "text-purple-500/70 dark:text-purple-400/70"
                    : "text-purple-600 dark:text-purple-400",
                )}
              />
              <div
                className={cn(
                  "absolute inset-0 rounded-full blur-sm",
                  isLoading
                    ? "animate-[pulse_2s_infinite] bg-purple-400/30 dark:bg-purple-500/30"
                    : "animate-pulse bg-purple-400/20 dark:bg-purple-500/20",
                )}
              />
            </div>
            <span
              className={cn(
                "bg-gradient-to-r bg-clip-text font-medium text-transparent",
                isLoading
                  ? "from-purple-500/70 to-blue-500/70 dark:from-purple-400/70 dark:to-blue-400/70"
                  : "from-purple-600 to-blue-600 dark:from-purple-400 dark:to-blue-400",
              )}
            >
              {title ?? t("ai_summary", { ns: "ai" })}
            </span>
          </div>
        )}

        <div className="flex items-center gap-2">
          {aiEnabled && showAskAIButton && hasContent && onAskAI && (
            <MotionButtonBase
              onClick={onAskAI}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-lg px-3 text-sm font-medium",
                "bg-gradient-to-r from-purple-500/10 to-blue-500/10",
                "border border-purple-200/30 dark:border-purple-800/30",
                "text-purple-600 dark:text-purple-400",
                "hover:from-purple-500/20 hover:to-blue-500/20",
                "hover:border-purple-300/50 dark:hover:border-purple-700/50",
                "transition-all duration-200",
                "backdrop-blur-sm",
                "sm:opacity-0 sm:duration-300 sm:group-hover:translate-y-0 sm:group-hover:opacity-100",
              )}
            >
              <i className="i-mgc-ai-cute-re text-base" />
              <span>{t("entry_content.selection_toolbar.ask_ai")}</span>
            </MotionButtonBase>
          )}

          {showCopyButton && hasContent && (
            <CopyButton
              value={content}
              variant="outline"
              className={cn(
                "!bg-white/10 !text-purple-600 dark:!text-purple-400",
                "hover:!bg-white/20 dark:hover:!bg-neutral-800/30",
                "!border-purple-200/30 dark:!border-purple-800/30",
                "sm:opacity-0 sm:duration-300 sm:group-hover:translate-y-0 sm:group-hover:opacity-100",
                "backdrop-blur-sm",
              )}
            />
          )}
        </div>
      </div>

      {/* Content */}
      <AutoResizeHeight className="mt-4 text-sm leading-relaxed text-neutral-700 dark:text-neutral-300">
        {isLoading ? (
          loadingComponent || <DefaultLoadingState />
        ) : hasContent ? (
          <Markdown
            isFromEntry
            className="prose-sm max-w-none prose-p:m-0"
            spotlightRules={spotlightRules}
          >
            {String(content)}
          </Markdown>
        ) : shouldSuggestUpgrade ? (
          <DefaultEmptyState
            message={t("ai.summary_upgrade_required_title")}
            shouldSuggestUpgrade
            requirement={getUpgradeRequirement(error)}
          />
        ) : (
          <DefaultEmptyState message={t("ai.summary_not_available")} />
        )}
      </AutoResizeHeight>

      {footerContent}
    </div>
  )
}
