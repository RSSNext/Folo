import { FeedViewType } from "@follow/constants"
import { useCollectionEntryList } from "@follow/store/collection/hooks"
import { FEED_COLLECTION_LIST } from "@follow/store/constants/app"
import {
  useEntriesQuery,
  useEntryIdsByFeedId,
  useEntryIdsByFeedIds,
  useEntryIdsByInboxId,
  useEntryIdsByListId,
  useEntryIdsByView,
} from "@follow/store/entry/hooks"
import { useEntryStore } from "@follow/store/entry/store"
import type {
  FetchEntriesProps,
  UseEntriesProps,
  UseEntriesReturn,
} from "@follow/store/entry/types"
import { fallbackReturn, isTimelineEntriesSource } from "@follow/store/entry/utils"
import { useFeedById } from "@follow/store/feed/hooks"
import { useInboxById } from "@follow/store/inbox/hooks"
import { useListById } from "@follow/store/list/hooks"
import { getSubscriptionByCategory } from "@follow/store/subscription/getter"
import { useSubscriptionByFeedId, useViewWithSubscription } from "@follow/store/subscription/hooks"
import { jotaiStore } from "@follow/utils"
import { EventBus } from "@follow/utils/event-bus"
import { debounce } from "es-toolkit"
import { atom, useAtomValue } from "jotai"
import { selectAtom } from "jotai/utils"
import type { ReactNode } from "react"
import {
  createContext,
  createElement,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import type { SharedValue } from "react-native-reanimated"
import { makeMutable, useSharedValue } from "react-native-reanimated"

import { useFetchEntriesSettings } from "@/src/atoms/settings/general"
import { views } from "@/src/constants/views"
import { toastFetchError } from "@/src/lib/error-parser"

import type { RemoteTimelineEntries } from "./timeline-entries"
import { joinRefreshAttempt, pickTimelineEntries } from "./timeline-entries"

export type SelectedTimeline = {
  type: "view"
  viewId: FeedViewType
}

/** What a feed screen shows, and what its buttons mark as read */
export type FeedSource =
  | {
      type: "feed"
      feedId: string
    }
  | {
      type: "category"
      categoryName: string
    }
  | {
      type: "list"
      listId: string
    }
  | {
      type: "inbox"
      inboxId: string
    }

export type SelectedFeed = FeedSource | null

const selectedTimelineAtom = atom<SelectedTimeline>({
  type: "view",
  viewId: FeedViewType.Articles,
})

export const EntryListContext = createContext<{
  type: "timeline" | "feed" | "subscriptions"
  isPreview?: boolean
  // What a feed screen was opened for. Each has its own, so one under others stays as it is
  source?: FeedSource
  // The view of a feed screen, which wins over the view selected on Home
  view?: FeedViewType
}>({ type: "timeline" })
export const useEntryListContext = () => {
  return use(EntryListContext)
}

export function useSelectedView() {
  const { view } = useEntryListContext()
  const selectedView = useAtomValue(
    useMemo(() => selectAtom(selectedTimelineAtom, (state) => state.viewId), []),
  )
  return view ?? selectedView
}

export const getSelectedView = () => {
  return jotaiStore.get(selectedTimelineAtom).viewId
}

export function useSelectedFeed(): SelectedTimeline | SelectedFeed
export function useSelectedFeed<T>(
  selector?: (selectedFeed: SelectedTimeline | SelectedFeed) => T,
): T | null
export function useSelectedFeed<T>(
  selector?: (selectedFeed: SelectedTimeline | SelectedFeed) => T,
) {
  const entryListContext = useEntryListContext()

  const [stableSelector] = useState(() => selector)
  return useAtomValue(
    useMemo(
      () =>
        atom((get) => {
          const result =
            entryListContext.type === "feed"
              ? (entryListContext.source ?? null)
              : get(selectedTimelineAtom)
          if (stableSelector) {
            return stableSelector(result)
          }
          return result
        }),
      [entryListContext, stableSelector],
    ),
  )
}

export const getFetchEntryPayload = (
  selectedFeed: SelectedTimeline | SelectedFeed,
  view: FeedViewType = FeedViewType.Articles,
): FetchEntriesProps | null => {
  if (!selectedFeed) {
    return null
  }

  let payload: FetchEntriesProps = {}
  switch (selectedFeed.type) {
    case "view": {
      payload = { view: selectedFeed.viewId }
      break
    }
    case "feed": {
      payload = { feedId: selectedFeed.feedId }
      break
    }
    case "category": {
      payload = {
        feedIdList: getSubscriptionByCategory({ category: selectedFeed.categoryName, view }),
      }
      break
    }
    case "list": {
      payload = { listId: selectedFeed.listId }
      break
    }
    case "inbox": {
      payload = { inboxId: selectedFeed.inboxId }
      break
    }
    // No default
  }
  const isCollection =
    selectedFeed && selectedFeed.type === "feed" && selectedFeed?.feedId === FEED_COLLECTION_LIST
  if (isCollection) {
    payload.view = view
    payload.isCollection = true
  }

  return payload
}

export function useIsTimelineEntrySource() {
  const entryListContext = useEntryListContext()
  const selectedFeed = useSelectedFeed()
  const selectedView = useSelectedView()
  const payload = getFetchEntryPayload(selectedFeed, selectedView)

  return !entryListContext.isPreview && payload !== null && isTimelineEntriesSource(payload)
}

function useRemoteEntries(props?: UseEntriesProps): RemoteTimelineEntries {
  const entryListContext = useEntryListContext()
  const selectedFeed = useSelectedFeed()
  const selectedView = useSelectedView()
  const view = props?.viewId ?? selectedView
  const payload = getFetchEntryPayload(
    selectedFeed?.type === "view"
      ? {
          type: "view",
          viewId: view,
        }
      : selectedFeed,
    view,
  )
  const options = useFetchEntriesSettings({
    isTimelineSource:
      !entryListContext.isPreview && payload !== null && isTimelineEntriesSource(payload),
    unreadOnlyEnabled: !entryListContext.isPreview,
  })

  const query = useEntriesQuery(payload ? { ...payload, ...options } : undefined, {
    subscribed: props?.active !== false,
  })

  // When the list was last loaded from its first page, which is what the footer marks as read
  // before. Loading the next page shows older entries and must not move it.
  const isFetchingFirstPage = query.isFetching && !query.isFetchingNextPage
  const [fetchedTime, setFetchedTime] = useState<number>()
  useEffect(() => {
    if (!isFetchingFirstPage) {
      setFetchedTime(Date.now())
    }
  }, [isFetchingFirstPage])

  const refetch = useCallback(async () => void query.refetch(), [query])
  const refreshAttemptRef = useRef<Promise<void> | null>(null)
  const refetchReportingFailure = useCallback(
    () =>
      joinRefreshAttempt(refreshAttemptRef, async () => {
        const result = await query.refetch()
        if (result.isError) toastFetchError(result.error)
      }),
    [query],
  )
  const fetchNextPage = useCallback(async () => void query.fetchNextPage(), [query])

  if (!query.data || query.isLoading) {
    // Without data yet, still report a failed first page and keep the remote refetch, so the
    // timeline can fall back to the stored entries and pull to refresh tries the server again
    return {
      ...fallbackReturn,
      refetch,
      refetchReportingFailure,
      fetchNextPage,
      isLoading: !query.isError,
      isRefetching: query.isRefetching,
      isFetching: query.isFetching,
      isFetchNextPageError: query.isFetchNextPageError,
      error: query.isError ? query.error : null,
    }
  }

  return {
    entriesIds: query.entriesIds,
    hasNext: query.hasNextPage,
    refetch,
    refetchReportingFailure,
    fetchNextPage,
    isLoading: query.isFetching,
    isRefetching: query.isRefetching,
    // A failed next page keeps the loaded pages usable; only a first page without data is not ready.
    isReady: Boolean(query.data),
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    isFetching: query.isFetching,
    hasNextPage: query.hasNextPage,
    error: query.isError ? query.error : null,
    fetchedTime,
  }
}

// Shared so a disabled local list keeps the same identity instead of re-rendering its readers
const EMPTY_ENTRY_IDS: string[] = []

function useLocalEntries(
  props?: UseEntriesProps,
  localOptions?: { enabled?: boolean },
): UseEntriesReturn {
  const enabled = localOptions?.enabled ?? true
  const entryListContext = useEntryListContext()
  const selectedFeed = useSelectedFeed()
  const selectedView = useSelectedView()
  const view = props?.viewId ?? selectedView
  const payload = getFetchEntryPayload(
    selectedFeed?.type === "view"
      ? {
          type: "view",
          viewId: view,
        }
      : selectedFeed,
    view,
  )
  const options = useFetchEntriesSettings({
    isTimelineSource:
      !entryListContext.isPreview && payload !== null && isTimelineEntriesSource(payload),
    unreadOnlyEnabled: !entryListContext.isPreview,
  })

  const { feedId, feedIdList, listId, inboxId, isCollection } = payload || {}
  const { hidePrivateSubscriptionsInTimeline, sortOrder, unreadOnly } = options

  const entryIdsByView = useEntryIdsByView(view, hidePrivateSubscriptionsInTimeline)
  const entryIdsByCollections = useCollectionEntryList(view)
  const entryIdsByFeedId = useEntryIdsByFeedId(feedId)
  const entryIdsByCategory = useEntryIdsByFeedIds(feedIdList)
  const entryIdsByListId = useEntryIdsByListId(listId)
  const entryIdsByInboxId = useEntryIdsByInboxId(inboxId)

  const showEntriesByView =
    !feedId && (!feedIdList || feedIdList?.length === 0) && !isCollection && !inboxId && !listId

  const allEntries = useEntryStore(
    useCallback(
      (state) => {
        // The server's entries win once its first page is in, so the local list is not read then
        if (!enabled) return EMPTY_ENTRY_IDS

        const ids = isCollection
          ? entryIdsByCollections
          : showEntriesByView
            ? (entryIdsByView ?? [])
            : (getEntryIdsFromMultiplePlace(
                entryIdsByFeedId,
                entryIdsByCategory,
                entryIdsByListId,
                entryIdsByInboxId,
              ) ?? [])

        const orderedIds = sortOrder === "asc" ? [...ids].reverse() : ids

        return orderedIds
          .map((id) => {
            const entry = state.data[id]
            if (!entry) return null
            if (unreadOnly && entry.read) {
              return null
            }
            return entry.id
          })
          .filter((id) => typeof id === "string")
      },
      [
        enabled,
        entryIdsByCategory,
        entryIdsByCollections,
        entryIdsByFeedId,
        entryIdsByInboxId,
        entryIdsByListId,
        entryIdsByView,
        isCollection,
        showEntriesByView,
        sortOrder,
        unreadOnly,
      ],
    ),
  )

  const [page, setPage] = useState(0)
  const pageSize = 30
  const totalPage = useMemo(
    () => (allEntries ? Math.ceil(allEntries.length / pageSize) : 0),
    [allEntries],
  )

  const entries = useMemo(() => {
    return allEntries?.slice(0, (page + 1) * pageSize) || []
  }, [allEntries, page, pageSize])

  const hasNext = useMemo(() => {
    return entries.length < (allEntries?.length || 0)
  }, [entries.length, allEntries])

  const refetch = useCallback(async () => {
    setPage(0)
  }, [])

  const fetchNextPage = useCallback(
    debounce(async () => {
      setPage(page + 1)
    }, 300),
    [page],
  )

  useEffect(() => {
    setPage(0)
  }, [view, feedId, sortOrder, unreadOnly])

  return {
    entriesIds: entries,
    hasNext,
    refetch,
    fetchNextPage,
    isLoading: false,
    isRefetching: false,
    isReady: true,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    isFetching: false,
    hasNextPage: page < totalPage,
    error: null,
  }
}

function getEntryIdsFromMultiplePlace(...entryIds: Array<string[] | undefined | null>) {
  return entryIds.find((ids) => ids?.length) ?? []
}

export function useEntries(props?: UseEntriesProps): UseEntriesReturn {
  const { viewId, active = true } = props || {}
  const remoteQuery = useRemoteEntries({ viewId, active })
  const localQuery = useLocalEntries({ viewId, active }, { enabled: !remoteQuery.isReady })
  const entryListContext = useEntryListContext()
  const selectedFeed = useSelectedFeed()

  const isTimelineViewQuery = entryListContext.type === "timeline" && selectedFeed?.type === "view"

  if (isTimelineViewQuery) {
    return pickTimelineEntries(remoteQuery, localQuery)
  }

  const query = remoteQuery.isReady ? remoteQuery : localQuery
  return {
    ...query,
    isReady: remoteQuery.isReady,
  }
}

export const useSelectedFeedTitle = () => {
  const selectedFeed = useSelectedFeed()

  const viewDef = useViewDefinition(
    selectedFeed && selectedFeed.type === "view" ? selectedFeed.viewId : undefined,
  )
  const feed = useFeedById(selectedFeed && selectedFeed.type === "feed" ? selectedFeed.feedId : "")
  const feedSubscription = useSubscriptionByFeedId(
    selectedFeed && selectedFeed.type === "feed" ? selectedFeed.feedId : "",
  )
  const list = useListById(selectedFeed && selectedFeed.type === "list" ? selectedFeed.listId : "")
  const inbox = useInboxById(
    selectedFeed && selectedFeed.type === "inbox" ? selectedFeed.inboxId : "",
  )
  const { t } = useTranslation("common")

  if (!selectedFeed) {
    return ""
  }

  switch (selectedFeed.type) {
    case "view": {
      return viewDef?.name ? t(viewDef.name) : ""
    }
    case "feed": {
      return selectedFeed.feedId === FEED_COLLECTION_LIST
        ? t("words.starred")
        : feedSubscription?.title || feed?.title || ""
    }
    case "category": {
      return selectedFeed.categoryName
    }
    case "list": {
      return list?.title
    }
    case "inbox": {
      return inbox?.title ?? t("words.inbox")
    }
  }
}

declare module "@follow/utils/event-bus" {
  export interface CustomEvent {
    SELECT_TIMELINE: {
      view: SelectedTimeline
      target: string | undefined
    }
  }
}

export const selectTimeline = (state: SelectedTimeline, target?: string) => {
  jotaiStore.set(selectedTimelineAtom, state)
  EventBus.dispatch("SELECT_TIMELINE", {
    view: state,
    target,
  })
}

export const useViewDefinition = (view?: FeedViewType) => {
  const viewDef = useMemo(() => views.find((v) => v.view === view), [view])
  return viewDef
}

const TimelineSelectorDragProgressContext = createContext<SharedValue<number> | null>(null)

export const TimelineSelectorDragProgressProvider = ({ children }: { children: ReactNode }) => {
  const selectedFeed = useSelectedFeed()
  const viewId = selectedFeed?.type === "view" ? selectedFeed.viewId : undefined

  const activeViews = useViewWithSubscription()

  const activeViewIndex = useMemo(
    () => activeViews.indexOf(viewId as FeedViewType),
    [activeViews, viewId],
  )
  const initialPage = activeViewIndex
  const dragProgress = useSharedValue(initialPage)

  return createElement(
    TimelineSelectorDragProgressContext,
    {
      value: dragProgress,
    },
    children,
  )
}

export const useTimelineSelectorDragProgress = () => {
  const dragProgress = use(TimelineSelectorDragProgressContext)
  if (!dragProgress) {
    console.error(
      "useTimelineSelectorDragProgress must be used within TimelineSelectorDragProgressProvider",
    )
    return makeMutable(0)
  }
  return dragProgress
}
