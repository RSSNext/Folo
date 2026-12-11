import { UserRole } from "@follow/constants"
import { useUserRole } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import { useQuery } from "@tanstack/react-query"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { View } from "react-native"

import { useIsPaymentEnabled } from "@/src/atoms/server-configs"
import { Text } from "@/src/components/ui/typography/Text"
import { TimeCuteReIcon } from "@/src/icons/time_cute_re"
import { followClient } from "@/src/lib/api-client"
import { navigateToPlanScreen } from "@/src/modules/settings/routes/navigateToPlanScreen"
import { useColor } from "@/src/theme/colors"

/**
 * Says why a feed a free account reads updates slowly: no paid account follows it, so the free
 * plan refreshes it only every few hours, which otherwise reads as a dead feed. Offers the plans,
 * which refresh every feed in real time.
 */
export const FreePlanRefreshNote = ({ feedId }: { feedId: string }) => {
  const { t } = useTranslation()
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const secondaryLabel = useColor("secondaryLabel")
  const isFree = role === UserRole.Free || role === UserRole.Trial

  const { data: hours } = useQuery({
    queryKey: ["billing", "feedRefresh", feedId],
    queryFn: async () => {
      const response = await followClient.request<{
        code: number
        data: { freePlanRefreshHours: number | null }
      }>(`/billing/feed-refresh?feedId=${encodeURIComponent(feedId)}`)
      return response.data.freePlanRefreshHours
    },
    enabled: isFree && isPaymentEnabled,
    staleTime: 10 * 60 * 1000,
    retry: false,
  })

  const visible = !!hours && isFree
  useEffect(() => {
    if (visible) tracker.paywallView({ source: "feed_refresh", role: role ?? undefined })
  }, [role, visible])

  if (!visible) return null

  return (
    <View className="ml-11 mt-2 flex-row items-start gap-1">
      <View className="mt-0.5">
        <TimeCuteReIcon color={secondaryLabel} width={12} height={12} />
      </View>
      <Text className="flex-1 text-sm leading-snug text-secondary-label">
        {t("feed_refresh.free_plan", { hours })}{" "}
        <Text
          className="text-sm font-medium text-accent"
          onPress={() => void navigateToPlanScreen({ plan: "plus", source: "feed_refresh" })}
        >
          {t("feed_refresh.free_plan_cta")}
        </Text>
      </Text>
    </View>
  )
}
