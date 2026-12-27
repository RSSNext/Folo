import type { ListSide } from "@follow/store/unread/store"
import { unreadSyncService } from "@follow/store/unread/store"
import { jotaiStore } from "@follow/utils"
import { use, useCallback } from "react"

import { getHidePrivateSubscriptionsInTimeline } from "@/src/atoms/settings/general"

import { EntryListSourceContext } from "../entry-content/entry-navigation/entry-list-source"
import { getFetchEntryPayload, useSelectedFeed, useSelectedView } from "../screen/atoms"

/**
 * Marks the list around the component as read as far as it was on the screen, or the side of an
 * entry of it. "Mark all as read" in the header is for what arrived since as well.
 */
export const useMarkSeenAsRead = () => {
  const list = use(EntryListSourceContext)
  const selectedFeed = useSelectedFeed()
  const view = useSelectedView()

  return useCallback(
    (side?: ListSide) => {
      if (!list) return
      const { entryIds, fetchedTime } = jotaiStore.get(list.snapshotAtom)
      void unreadSyncService.markSeenAsRead({
        view,
        filter: getFetchEntryPayload(selectedFeed, view),
        excludePrivate: getHidePrivateSubscriptionsInTimeline(),
        entryIds: [...entryIds],
        fetchedTime,
        side,
      })
    },
    [list, selectedFeed, view],
  )
}
