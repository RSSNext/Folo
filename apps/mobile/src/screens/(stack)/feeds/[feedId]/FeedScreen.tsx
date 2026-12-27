import { FeedViewType } from "@follow/constants"
import { useFeedById } from "@follow/store/feed/hooks"
import { useIsSubscribed, useSubscriptionById } from "@follow/store/subscription/hooks"
import { isBizId, withOpacity } from "@follow/utils"
import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Pressable, StyleSheet } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"

import { ThemedBlurView } from "@/src/components/common/ThemedBlurView"
import { BottomTabBarHeightContext } from "@/src/components/layouts/tabbar/contexts/BottomTabBarHeightContext"
import { Text } from "@/src/components/ui/typography/Text"
import { useNavigation } from "@/src/lib/navigation/hooks"
import type { NavigationControllerView } from "@/src/lib/navigation/types"
import { EntryListSelector } from "@/src/modules/entry-list/EntryListSelector"
import { EntrySplitView } from "@/src/modules/entry-split/EntrySplitView"
import { useFloatingPlayerBarInset } from "@/src/modules/player/hooks"
import type { FeedSource } from "@/src/modules/screen/atoms"
import {
  EntryListContext,
  getSelectedView,
  useEntries,
  useSelectedView,
} from "@/src/modules/screen/atoms"
import { TimelineHeader } from "@/src/modules/screen/TimelineSelectorProvider"
import { FollowScreen } from "@/src/screens/(modal)/FollowScreen"
import { accentColor } from "@/src/theme/colors"

const getSourceId = (source: FeedSource) => {
  switch (source.type) {
    case "feed": {
      return source.feedId
    }
    case "category": {
      return source.categoryName
    }
    case "list": {
      return source.listId
    }
    case "inbox": {
      return source.inboxId
    }
  }
}

export const FeedScreen: NavigationControllerView<{
  source: FeedSource
}> = ({ source }) => {
  const feedIdentifier = getSourceId(source)
  const insets = useSafeAreaInsets()
  const floatingPlayerBarInset = useFloatingPlayerBarInset()
  const feed = useFeedById(feedIdentifier)
  const navigation = useNavigation()
  const isSubscribed = useIsSubscribed(feedIdentifier)
  const isPreview = !isSubscribed && isBizId(feedIdentifier)
  // A feed or list opened outside the Subscriptions tab, e.g. from a profile, keeps its own view
  // instead of the one selected on Home. Categories, inboxes and previews keep the one that was
  // selected when they were opened.
  const [openedInView] = useState(getSelectedView)
  const view = useSubscriptionById(feedIdentifier)?.view ?? openedInView
  const { t } = useTranslation("common")
  const entryListContextValue = useMemo(
    () => ({ type: "feed" as const, isPreview, source, view }),
    [isPreview, source, view],
  )

  return (
    <EntryListContext value={entryListContextValue}>
      <BottomTabBarHeightContext value={insets.bottom + floatingPlayerBarInset}>
        <EntrySplitView>
          <TimelineHeader feedId={feed?.id} />
          <FeedScreenEntryList />
          {isPreview && (
            <Pressable
              className="absolute left-1/2 z-10 min-w-[112px] -translate-x-1/2 items-center justify-center overflow-hidden rounded-full bg-accent px-5 py-3"
              hitSlop={12}
              style={{
                bottom: Math.max(20, insets.bottom + 12) + floatingPlayerBarInset,
              }}
              onPress={() => {
                navigation.presentControllerView(FollowScreen, {
                  id: feedIdentifier,
                  type: "feed",
                })
              }}
            >
              <ThemedBlurView
                useGlass
                style={StyleSheet.absoluteFill}
                tintColor={withOpacity(accentColor, 0.6)}
              />
              <Text className="font-bold text-white">{t("words.follow")}</Text>
            </Pressable>
          )}
        </EntrySplitView>
      </BottomTabBarHeightContext>
    </EntryListContext>
  )
}

// The feed of a post opens over the list or category the post is in, which is a feed screen, too
FeedScreen.getId = ({ source }) => `FeedScreen/${source.type}/${getSourceId(source)}`

function FeedScreenEntryList() {
  const { entriesIds } = useEntries()
  const view = useSelectedView() ?? FeedViewType.Articles
  return <EntryListSelector viewId={view} entryIds={entriesIds} />
}
