import { UserRole } from "@follow/constants"
import { unreadSyncService } from "@follow/store/unread/store"
import { useUserRole } from "@follow/store/user/hooks"
import type { FreeTierPolicy } from "@follow/utils/upgrade"
import { useTranslation } from "react-i18next"
import { Pressable, View } from "react-native"

import { useIsPaymentEnabled, useServerConfigs } from "@/src/atoms/server-configs"
import { getHidePrivateSubscriptionsInTimeline } from "@/src/atoms/settings/general"
import { Text } from "@/src/components/ui/typography/Text"
import { CheckCircleCuteReIcon } from "@/src/icons/check_circle_cute_re"
import { useColor } from "@/src/theme/colors"

import { getFetchEntryPayload, useSelectedFeed, useSelectedView } from "../screen/atoms"
import { navigateToPlanScreen } from "../settings/routes/navigateToPlanScreen"
import { ItemSeparator } from "./ItemSeparator"

export const EntryListFooter = ({ fetchedTime }: { fetchedTime?: number }) => {
  const { t } = useTranslation()
  const selectedView = useSelectedView()
  const selectedFeed = useSelectedFeed()
  const labelColor = useColor("label")
  return (
    <>
      <ItemSeparator />
      <Pressable
        className="flex-row items-center justify-center gap-1.5 py-6 pl-6"
        onPress={() => {
          if (typeof selectedView === "number") {
            const payload = getFetchEntryPayload(selectedFeed, selectedView)
            unreadSyncService.markBatchAsRead({
              view: selectedView,
              filter: payload,
              time: fetchedTime
                ? {
                    insertedBefore: fetchedTime,
                  }
                : undefined,
              excludePrivate: getHidePrivateSubscriptionsInTimeline(),
            })
          }
        }}
      >
        <CheckCircleCuteReIcon height={16} width={16} color={labelColor} />
        <Text className="ml-2 font-bold text-label">
          {t("operation.mark_all_as_read_which", {
            which: t("operation.mark_all_as_read_which_above"),
          })}
        </Text>
      </Pressable>
      <FooterEndIndicator />
    </>
  )
}
export const GridEntryListFooter = ({ fetchedTime }: { fetchedTime?: number }) => {
  const { t } = useTranslation()
  const selectedView = useSelectedView()
  const selectedFeed = useSelectedFeed()
  return (
    <>
      <Pressable
        className="flex-row items-center justify-center gap-1.5 py-6"
        onPress={() => {
          if (typeof selectedView === "number") {
            const payload = getFetchEntryPayload(selectedFeed, selectedView)
            unreadSyncService.markBatchAsRead({
              view: selectedView,
              filter: payload,
              time: fetchedTime
                ? {
                    insertedBefore: fetchedTime,
                  }
                : undefined,
              excludePrivate: getHidePrivateSubscriptionsInTimeline(),
            })
          }
        }}
      >
        <CheckCircleCuteReIcon height={16} width={16} />
        <Text className="font-bold text-label">
          {t("operation.mark_all_as_read_which", {
            which: t("operation.mark_all_as_read_which_above"),
          })}
        </Text>
      </Pressable>
      <FooterEndIndicator />
    </>
  )
}

const FooterEndIndicator = () => (
  <>
    <View className="h-px w-full bg-opaque-separator/70" collapsable={false} />
    <TimelineRetentionNote />
  </>
)

/** At the end of a free account's timeline: how much history the free plan keeps */
const TimelineRetentionNote = () => {
  const { t } = useTranslation()
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const policy = (useServerConfigs() as { FREE_TIER_POLICY?: FreeTierPolicy } | null)
    ?.FREE_TIER_POLICY
  if (!policy || !isPaymentEnabled) return null
  if (role !== UserRole.Free && role !== UserRole.Trial) return null

  return (
    <Pressable
      className="px-6 py-4"
      onPress={() => void navigateToPlanScreen({ source: "timeline_end" })}
    >
      <Text className="text-center text-xs leading-5 text-secondary-label">
        {t("entry_list.free_retention_note", {
          freeDays: policy.freeTimelineRetentionDays,
          paidDays: policy.paidTimelineRetentionDays,
        })}{" "}
        <Text className="text-xs text-accent">{t("entry_list.free_retention_cta")}</Text>
      </Text>
    </Pressable>
  )
}
