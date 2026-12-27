import type { FeedViewType } from "@follow/constants"
import { getCategoryFeedIds } from "@follow/store/subscription/getter"
import { unreadSyncService } from "@follow/store/unread/store"

import { getGeneralSettings } from "~/atoms/settings/general"

import { getEntryListSnap } from "./useEntryIdListSnap"

export type MarkAllFilter =
  | {
      startTime: number
      endTime: number
    }
  | {
      insertedBefore: number
    }

interface MarkRoute {
  feedId?: string | undefined
  view: FeedViewType
  inboxId?: string | undefined
  listId?: string | undefined

  isAllFeeds?: boolean
}

/** What the list of a route is made of, for marking it as read */
const getMarkScope = ({ feedId, view, inboxId, listId, isAllFeeds }: MarkRoute) => {
  if (!feedId) return null

  const { hidePrivateSubscriptionsInTimeline: excludePrivate } = getGeneralSettings()
  if (typeof feedId === "number" || isAllFeeds) return { view, excludePrivate }
  if (inboxId) return { view, excludePrivate, filter: { inboxId } }
  if (listId) return { view, excludePrivate, filter: { listId } }

  const folderIds = getCategoryFeedIds(feedId, view)
  return {
    view,
    excludePrivate,
    filter: { feedIdList: folderIds.length > 0 ? folderIds : feedId.split(",") },
  }
}

export const markAllByRoute = async (route: MarkRoute, time?: MarkAllFilter) => {
  const scope = getMarkScope(route)
  if (!scope) return
  void unreadSyncService.markBatchAsRead({ ...scope, time })
}

/** Marks the list on the screen as read, without what arrived after it was loaded */
export const markSeenByRoute = async (route: MarkRoute) => {
  const scope = getMarkScope(route)
  if (!scope) return
  void unreadSyncService.markSeenAsRead({ ...scope, ...getEntryListSnap() })
}
