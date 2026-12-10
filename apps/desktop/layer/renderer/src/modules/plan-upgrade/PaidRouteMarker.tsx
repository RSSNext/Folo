import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipTrigger,
} from "@follow/components/ui/tooltip/index.jsx"
import { UserRole } from "@follow/constants"
import { useUserRole } from "@follow/store/user/hooks"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import { isPaidRSSHubRoute } from "@follow/utils/upgrade"
import { useTranslation } from "react-i18next"

import { useIsInMASReview, useIsPaymentEnabled, useServerConfigs } from "~/atoms/server-configs"

import { presentUpgradeRequired } from "./present-upgrade"

/**
 * Marks a feed a free account follows on a route only paid plans refresh, such as X (Twitter),
 * which otherwise just stops updating with no word why.
 */
export const PaidRouteMarker = ({ url }: { url?: string | null }) => {
  const { t } = useTranslation()
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const isInMASReview = useIsInMASReview()
  const policy = (useServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY

  const isFree = role === UserRole.Free || role === UserRole.Trial
  if (!isFree || !isPaymentEnabled || isInMASReview) return null
  if (!isPaidRSSHubRoute(url, policy?.paidRSSHubNamespaces)) return null

  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger
        aria-label={t("feed_item.paid_route")}
        onClick={(event) => {
          event.stopPropagation()
          presentUpgradeRequired({ feature: "PAID_RSSHUB_ROUTE" }, { source: "paid_route_marker" })
        }}
      >
        <i className="i-mgc-safe-lock-filled ml-1 shrink-0 text-base text-text-tertiary" />
      </TooltipTrigger>
      <TooltipPortal>
        <TooltipContent>{t("feed_item.paid_route")}</TooltipContent>
      </TooltipPortal>
    </Tooltip>
  )
}
