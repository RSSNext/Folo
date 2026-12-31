import { FeedViewType } from "@follow/constants"
import { SyncTransactionService } from "@follow/database/services/sync-transaction"
import { FollowAPIError } from "@follow-app/client-sdk"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { apiContext, syncApiContext } from "../context"
import {
  collectionActions,
  collectionSyncService,
  useCollectionStore,
} from "../modules/collection/store"
import { useEntryStore } from "../modules/entry/store"
import type { EntryModel } from "../modules/entry/types"
import { useInboxStore } from "../modules/inbox/store"
import { useListStore } from "../modules/list/store"
import {
  subscriptionActions,
  subscriptionSyncService,
  useSubscriptionStore,
} from "../modules/subscription/store"
import { unreadActions, unreadSyncService, useUnreadStore } from "../modules/unread/store"
import { useUserStore } from "../modules/user/store"
import type { FollowAPI } from "../types"
import { clearAccountInSession, startSessionCheck } from "./account"
import { registerSyncModel } from "./model-registry"
import { trackServerTime } from "./server-clock"
import { syncEngine } from "./sync-engine"
import { isSyncEngineActive } from "./sync-status"
import { transactionQueue } from "./transaction-queue"
import type { SyncAction, SyncAPI } from "./types"

const {
  syncMetaStore,
  syncMetaGetMock,
  syncMetaSetMock,
  entryPatchManyMock,
  subscriptionUpsertManyMock,
  subscriptionDeleteMock,
  collectionUpsertManyMock,
  collectionDeleteManyMock,
  listDeleteMock,
  inboxDeleteByIdMock,
  entryDeleteManyMock,
  unreadUpsertManyMock,
  invalidateEntriesQueryMock,
  refreshEntriesHeadMock,
  setFeedUnreadDirtyMock,
} = vi.hoisted(() => {
  const syncMetaStore = new Map<string, string>()
  return {
    syncMetaStore,
    syncMetaGetMock: vi.fn(async (key: string) => syncMetaStore.get(key) ?? null),
    syncMetaSetMock: vi.fn(async (key: string, value: string) => {
      syncMetaStore.set(key, value)
    }),
    entryPatchManyMock: vi.fn(async () => {}),
    subscriptionUpsertManyMock: vi.fn(async (_rows: { id: string }[]) => {}),
    subscriptionDeleteMock: vi.fn(async (_ids: string[]) => {}),
    collectionUpsertManyMock: vi.fn(async () => {}),
    collectionDeleteManyMock: vi.fn(async () => {}),
    listDeleteMock: vi.fn(async () => {}),
    inboxDeleteByIdMock: vi.fn(async () => {}),
    entryDeleteManyMock: vi.fn(async () => {}),
    unreadUpsertManyMock: vi.fn(async () => {}),
    invalidateEntriesQueryMock: vi.fn(),
    refreshEntriesHeadMock: vi.fn(async () => {}),
    setFeedUnreadDirtyMock: vi.fn(),
  }
})

vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: {
    get: syncMetaGetMock,
    set: syncMetaSetMock,
    delete: vi.fn(async (key: string) => {
      syncMetaStore.delete(key)
    }),
    reset: vi.fn(async () => syncMetaStore.clear()),
  },
}))
vi.mock("@follow/database/services/sync-transaction", () => ({
  SyncTransactionService: {
    insert: vi.fn(async () => {}),
    setPayload: vi.fn(async () => {}),
    deleteMany: vi.fn(async () => {}),
    getAll: vi.fn(async () => []),
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("@follow/database/services/entry", () => ({
  EntryService: {
    patchMany: entryPatchManyMock,
    getEntryMany: vi.fn(async () => []),
    upsertMany: vi.fn(async () => {}),
    deleteMany: entryDeleteManyMock,
  },
}))
vi.mock("@follow/database/services/subscription", () => ({
  SubscriptionService: {
    getSubscriptionAll: vi.fn(async () => []),
    upsertMany: subscriptionUpsertManyMock,
    delete: subscriptionDeleteMock,
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("@follow/database/services/feed", () => ({
  FEED_EXTRA_DATA_KEYS: [],
  FeedService: {
    upsertMany: vi.fn(async () => {}),
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("@follow/database/services/list", () => ({
  ListService: {
    upsertMany: vi.fn(async () => {}),
    deleteList: listDeleteMock,
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("@follow/database/services/inbox", () => ({
  InboxService: {
    upsertMany: vi.fn(async () => {}),
    deleteById: inboxDeleteByIdMock,
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("@follow/database/services/collection", () => ({
  CollectionService: {
    upsertMany: collectionUpsertManyMock,
    deleteMany: collectionDeleteManyMock,
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("@follow/database/services/unread", () => ({
  UnreadService: {
    upsertMany: unreadUpsertManyMock,
    reset: vi.fn(async () => {}),
  },
}))
vi.mock("../modules/entry/hooks", () => ({
  invalidateEntriesQuery: invalidateEntriesQueryMock,
  refreshEntriesHead: refreshEntriesHeadMock,
}))
vi.mock("../modules/feed/hooks", () => ({
  setFeedUnreadDirty: setFeedUnreadDirtyMock,
  setFeedUnreadDirtyMany: (feedIds: Iterable<string>) => {
    for (const feedId of feedIds) setFeedUnreadDirtyMock(feedId)
  },
  clearFeedUnreadDirty: vi.fn(),
  clearAllFeedUnreadDirty: vi.fn(),
}))

const createEntry = (id: string, feedId: string, read = false): EntryModel => ({
  id,
  guid: `${id}-guid`,
  insertedAt: new Date("2026-01-01T00:00:00.000Z"),
  publishedAt: new Date("2026-01-01T00:00:00.000Z"),
  feedId,
  read,
})

const createAction = (overrides: Partial<SyncAction> & Pick<SyncAction, "id">): SyncAction => ({
  model: "timeline",
  modelId: null,
  action: "U",
  data: null,
  createdAt: "2026-09-16T00:00:00.000Z",
  ...overrides,
})

/** A client that already bootstrapped and calibrated recently: pulls are purely incremental. */
const seedCursor = (lastSyncId: number, calibratedAt = Date.now()) => {
  syncMetaStore.set("lastSyncId", String(lastSyncId))
  syncMetaStore.set("unreadCalibratedAt", String(calibratedAt))
  syncMetaStore.set("subscriptionsCalibratedAt", String(calibratedAt))
}

const deltaResponse = (
  actions: SyncAction[],
  options: { hasMore?: boolean; reset?: boolean; lastSyncId?: number } = {},
) => ({
  code: 0 as const,
  data: {
    actions,
    lastSyncId: options.lastSyncId ?? actions.at(-1)?.id ?? 0,
    hasMore: options.hasMore ?? false,
    reset: options.reset ?? false,
  },
})

describe("syncEngine", () => {
  const stateMock = vi.fn()
  const deltaMock = vi.fn()
  const subscriptionsGetMock = vi.fn()
  const readsGetMock = vi.fn()

  beforeEach(async () => {
    vi.clearAllMocks()
    syncMetaStore.clear()
    syncEngine.clearInSession()
    transactionQueue.clearInSession()
    await subscriptionActions.reset()

    useUserStore.setState((state) => ({ ...state, whoami: { id: "user-1" } as never }))
    clearAccountInSession()
    startSessionCheck().confirm("user-1")
    useEntryStore.setState({
      data: {},
      entryIdByView: {
        [FeedViewType.All]: new Set(),
        [FeedViewType.Articles]: new Set(),
        [FeedViewType.Audios]: new Set(),
        [FeedViewType.Notifications]: new Set(),
        [FeedViewType.Pictures]: new Set(),
        [FeedViewType.SocialMedia]: new Set(),
        [FeedViewType.Videos]: new Set(),
      },
      entryIdByCategory: {},
      entryIdByFeed: {},
      entryIdByInbox: {},
      entryIdByList: {},
      entryIdSet: new Set(),
    })
    useSubscriptionStore.setState((state) => ({
      ...state,
      data: {},
      subscriptionIdSet: new Set(),
      feedIdByView: {
        [FeedViewType.All]: new Set(),
        [FeedViewType.Articles]: new Set(),
        [FeedViewType.Audios]: new Set(),
        [FeedViewType.Notifications]: new Set(),
        [FeedViewType.Pictures]: new Set(),
        [FeedViewType.SocialMedia]: new Set(),
        [FeedViewType.Videos]: new Set(),
      },
      listIdByView: {
        [FeedViewType.All]: new Set(),
        [FeedViewType.Articles]: new Set(),
        [FeedViewType.Audios]: new Set(),
        [FeedViewType.Notifications]: new Set(),
        [FeedViewType.Pictures]: new Set(),
        [FeedViewType.SocialMedia]: new Set(),
        [FeedViewType.Videos]: new Set(),
      },
      categories: {
        [FeedViewType.All]: new Set(),
        [FeedViewType.Articles]: new Set(),
        [FeedViewType.Audios]: new Set(),
        [FeedViewType.Notifications]: new Set(),
        [FeedViewType.Pictures]: new Set(),
        [FeedViewType.SocialMedia]: new Set(),
        [FeedViewType.Videos]: new Set(),
      },
    }))
    useCollectionStore.setState({ collections: {} })
    useListStore.setState({ lists: {}, listIds: [] })
    useInboxStore.setState({ inboxes: {} })
    unreadActions.upsertManyInSession([], { reset: true })

    subscriptionsGetMock.mockResolvedValue({ data: [] })
    readsGetMock.mockResolvedValue({ data: {} })
    apiContext.provide({
      subscriptions: { get: subscriptionsGetMock },
      reads: { get: readsGetMock },
    } as unknown as FollowAPI)
    syncApiContext.provide({ state: stateMock, delta: deltaMock } as SyncAPI)
  })

  afterEach(() => {
    syncEngine.clearInSession()
    transactionQueue.clearInSession()
  })

  it("bootstraps on the first pull and stores the server's sync id", async () => {
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 42 } })

    await syncEngine.pull("launch")

    expect(stateMock).toHaveBeenCalledTimes(1)
    expect(subscriptionsGetMock).toHaveBeenCalledTimes(1)
    expect(readsGetMock).toHaveBeenCalledTimes(1)
    expect(deltaMock).not.toHaveBeenCalled()
    expect(syncEngine.getLastSyncId()).toBe(42)
    expect(syncMetaStore.get("lastSyncId")).toBe("42")
    expect(isSyncEngineActive()).toBe(true)
  })

  it("bootstraps once someone is signed in after a launch without a session user", async () => {
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 42 } })
    // A fresh profile: nobody is known to be signed in until the session check answers
    useUserStore.setState((state) => ({ ...state, whoami: null }))
    vi.useFakeTimers()
    try {
      await syncEngine.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(stateMock).not.toHaveBeenCalled()

      useUserStore.setState((state) => ({ ...state, whoami: { id: "user-1" } as never }))
      // Well before the next interval pull
      await vi.advanceTimersByTimeAsync(100)
    } finally {
      vi.useRealTimers()
    }

    expect(stateMock).toHaveBeenCalledTimes(1)
    expect(syncEngine.getLastSyncId()).toBe(42)
  })

  it("applies list membership changes and list deletion", async () => {
    seedCursor(40)
    const { listActions } = await import("../modules/list/store")
    listActions.upsertManyInSession([
      {
        id: "list-1",
        title: "Reading",
        userId: "owner-1",
        ownerUserId: "owner-1",
        description: null,
        image: null,
        view: FeedViewType.Articles,
        feedIds: ["feed-1"],
        fee: 0,
        subscriptionCount: null,
        purchaseAmount: null,
        type: "list",
      },
    ])
    subscriptionActions.upsertManyInSession([
      {
        feedId: null,
        listId: "list-1",
        inboxId: null,
        userId: "user-1",
        view: FeedViewType.Articles,
        isPrivate: false,
        hideFromTimeline: null,
        title: null,
        category: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "list",
      },
    ])
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({
          id: 41,
          model: "list",
          modelId: "list-1",
          action: "U",
          data: { feedIds: ["feed-1", "feed-2"], title: "Reading list" },
        }),
      ]),
    )

    await syncEngine.pull("interval")

    expect(useListStore.getState().lists["list-1"]?.feedIds).toEqual(["feed-1", "feed-2"])
    expect(useListStore.getState().lists["list-1"]?.title).toBe("Reading list")
    expect(readsGetMock).toHaveBeenCalledTimes(1)
    expect(invalidateEntriesQueryMock).toHaveBeenCalledTimes(1)

    deltaMock.mockResolvedValueOnce(
      deltaResponse([createAction({ id: 42, model: "list", modelId: "list-1", action: "D" })]),
    )
    await syncEngine.pull("interval")

    expect(useListStore.getState().lists["list-1"]).toBeUndefined()
    expect(useSubscriptionStore.getState().data["list-1"]).toBeUndefined()
    expect(listDeleteMock).toHaveBeenCalledWith("list-1")
    expect(subscriptionDeleteMock).toHaveBeenCalledWith(["list/list-1"])
    // The server took the list's entries out of the timeline, so the counts are fetched again
    expect(readsGetMock).toHaveBeenCalledTimes(2)
  })

  it("applies the inbox lifecycle, new inbox entries and inbox entry deletions", async () => {
    seedCursor(50)
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({
          id: 51,
          model: "inbox",
          modelId: "news",
          action: "I",
          data: {
            inboxes: { type: "inbox", id: "news", secret: "s3cret", title: "News" },
            feedId: "inbox-news",
            title: "News",
            userId: "user-1",
            inboxId: "news",
            view: 0,
            category: null,
            isPrivate: false,
            hideFromTimeline: null,
            createdAt: "",
          },
        }),
        createAction({
          id: 52,
          model: "inbox",
          modelId: "news",
          action: "U",
          data: { title: "Daily" },
        }),
        createAction({
          id: 53,
          model: "timeline",
          modelId: "news",
          action: "N",
          data: {
            inboxId: "news",
            isInbox: true,
            count: 1,
            entryIds: ["mail-1"],
            latestPublishedAt: "2026-09-17T00:00:00.000Z",
            from: [],
          },
        }),
      ]),
    )

    await syncEngine.pull("interval")

    expect(useInboxStore.getState().inboxes.news).toMatchObject({
      id: "news",
      title: "Daily",
      secret: "s3cret",
    })
    expect(useSubscriptionStore.getState().data["inbox/news"]).toMatchObject({
      inboxId: "news",
      type: "inbox",
      title: "Daily",
    })
    expect(setFeedUnreadDirtyMock).toHaveBeenCalledWith("news")
    expect(readsGetMock).toHaveBeenCalledTimes(1)

    useEntryStore.setState((state) => ({
      ...state,
      data: { "mail-1": { ...createEntry("mail-1", ""), feedId: null, inboxHandle: "news" } },
      entryIdSet: new Set(["mail-1"]),
      entryIdByInbox: { news: new Set(["mail-1"]) },
    }))
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({
          id: 54,
          model: "inbox_entry",
          modelId: "mail-1",
          action: "D",
          data: { inboxId: "news" },
        }),
        createAction({ id: 55, model: "inbox", modelId: "news", action: "D" }),
      ]),
    )
    await syncEngine.pull("interval")

    expect(useEntryStore.getState().data["mail-1"]).toBeUndefined()
    expect(entryDeleteManyMock).toHaveBeenCalledWith(["mail-1"])
    expect(useInboxStore.getState().inboxes.news).toBeUndefined()
    expect(useSubscriptionStore.getState().data["inbox/news"]).toBeUndefined()
    expect(inboxDeleteByIdMock).toHaveBeenCalledWith("news")
  })

  it("tells the transaction queue how far the change log was applied", async () => {
    seedCursor(60)
    const markSyncedSpy = vi.spyOn(transactionQueue, "markSynced")
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 61, model: "collection", modelId: "entry-9", action: "D" }),
      ]),
    )

    await syncEngine.pull("interval")

    expect(markSyncedSpy).toHaveBeenCalledWith(61)
    markSyncedSpy.mockRestore()
  })

  it("applies subscription updates and deletes from the delta", async () => {
    seedCursor(10)
    subscriptionActions.upsertManyInSession([
      {
        feedId: "feed-1",
        listId: null,
        inboxId: null,
        userId: "user-1",
        view: FeedViewType.Articles,
        isPrivate: false,
        hideFromTimeline: null,
        title: null,
        category: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "feed",
      },
      {
        feedId: "feed-2",
        listId: null,
        inboxId: null,
        userId: "user-1",
        view: FeedViewType.Articles,
        isPrivate: false,
        hideFromTimeline: null,
        title: null,
        category: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "feed",
      },
    ])
    deltaMock.mockResolvedValue(
      deltaResponse([
        createAction({
          id: 11,
          model: "subscription",
          modelId: "feed-1",
          action: "U",
          data: { view: FeedViewType.Videos, category: "Clips" },
        }),
        createAction({ id: 12, model: "subscription", modelId: "feed-2", action: "D" }),
      ]),
    )

    await syncEngine.pull("interval")

    expect(deltaMock).toHaveBeenCalledWith({ lastSyncId: 10 })
    const state = useSubscriptionStore.getState()
    expect(state.data["feed-1"]?.view).toBe(FeedViewType.Videos)
    expect(state.data["feed-1"]?.category).toBe("Clips")
    expect(state.feedIdByView[FeedViewType.Videos].has("feed-1")).toBe(true)
    expect(state.feedIdByView[FeedViewType.Articles].has("feed-1")).toBe(false)
    expect(state.data["feed-2"]).toBeUndefined()
    expect(subscriptionUpsertManyMock).toHaveBeenCalledWith([
      expect.objectContaining({ id: "feed/feed-1", view: FeedViewType.Videos, category: "Clips" }),
    ])
    expect(subscriptionDeleteMock).toHaveBeenCalledWith(["feed/feed-2"])
    expect(syncEngine.getLastSyncId()).toBe(12)
    expect(invalidateEntriesQueryMock).toHaveBeenCalledTimes(1)
  })

  it("keeps the count of a feed unfollowed on another device that a followed list has as well", async () => {
    seedCursor(10)
    const { listActions } = await import("../modules/list/store")
    const subscription = {
      feedId: null,
      listId: null,
      inboxId: null,
      userId: "user-1",
      view: FeedViewType.Articles,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
      category: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    subscriptionActions.upsertManyInSession([
      { ...subscription, feedId: "feed-1", type: "feed" },
      { ...subscription, feedId: "feed-2", type: "feed" },
      { ...subscription, listId: "list-1", type: "list" },
    ])
    listActions.upsertManyInSession([{ id: "list-1", feedIds: ["feed-1"] } as never])
    unreadActions.upsertManyInSession([
      { id: "feed-1", count: 3 },
      { id: "feed-2", count: 5 },
    ])
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 11, model: "subscription", modelId: "feed-2", action: "D" }),
      ]),
    )
    await syncEngine.pull("interval")
    expect(useUnreadStore.getState().data).toMatchObject({ "feed-1": 3, "feed-2": 0 })
    expect(readsGetMock).not.toHaveBeenCalled()

    // The entries are gone that only the subscription had brought
    readsGetMock.mockImplementation(async () => {
      expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
      return { data: { "feed-1": 2 } }
    })
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 12, model: "subscription", modelId: "feed-1", action: "D" }),
      ]),
    )
    await syncEngine.pull("interval")
    expect(useSubscriptionStore.getState().data["feed-1"]).toBeUndefined()
    expect(readsGetMock).toHaveBeenCalledTimes(1)
    expect(useUnreadStore.getState().data["feed-1"]).toBe(2)
  })

  it("keeps an unfollow and its undo against older rows that the delta still returns", async () => {
    seedCursor(10)
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 10 }))
    await syncEngine.pull("interval")

    const { listActions } = await import("../modules/list/store")
    const list = {
      id: "list-1",
      title: "Reading",
      userId: "owner-1",
      ownerUserId: "owner-1",
      description: null,
      image: null,
      view: FeedViewType.Articles,
      feedIds: [],
      fee: 0,
      subscriptionCount: null,
      purchaseAmount: null,
      type: "list" as const,
    }
    const listSubscription = {
      feedId: null,
      listId: "list-1",
      inboxId: null,
      userId: "user-1",
      view: FeedViewType.Articles,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
      category: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "list" as const,
    }
    // Followed on this device at 11, which the cursor has not reached yet.
    listActions.upsertManyInSession([list])
    subscriptionActions.upsertManyInSession([listSubscription])
    const followRow = (id: number) =>
      createAction({
        id,
        model: "list_subscription",
        modelId: "list-1",
        action: "I",
        data: { ...listSubscription, lists: { ...list, owner: { id: "owner-1" } } },
      })
    const deleteMock = vi.fn(async () => ({ code: 0, lastSyncId: 12 }))
    const createMock = vi.fn(async () => ({
      code: 0,
      feed: null,
      list: { ...list, feedIds: undefined },
      unread: {},
      lastSyncId: 13,
    }))
    apiContext.provide({
      subscriptions: { get: subscriptionsGetMock, delete: deleteMock, create: createMock },
      reads: { get: readsGetMock },
    } as unknown as FollowAPI)

    await subscriptionSyncService.unsubscribe("list-1")
    await transactionQueue.flush()
    // The delta lags behind the unfollow and still returns the follow before it.
    deltaMock.mockResolvedValueOnce(deltaResponse([followRow(11)]))
    await syncEngine.pull("manual")
    expect(useSubscriptionStore.getState().data["list-1"]).toBeUndefined()
    expect(syncEngine.getLastSyncId()).toBe(11)

    // Undo: the delta now returns the unfollow, but not the follow that undid it.
    await subscriptionSyncService.subscribe({
      url: undefined,
      listId: "list-1",
      feedId: undefined,
      view: FeedViewType.Articles,
      category: null,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
    })
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 12, model: "list_subscription", modelId: "list-1", action: "D" }),
      ]),
    )
    await syncEngine.pull("manual")
    expect(useSubscriptionStore.getState().data["list-1"]?.listId).toBe("list-1")
    expect(useSubscriptionStore.getState().listIdByView[FeedViewType.Articles].has("list-1")).toBe(
      true,
    )

    // Once the log caught up with both changes, rows from other devices apply again.
    deltaMock.mockResolvedValueOnce(deltaResponse([followRow(13)]))
    await syncEngine.pull("manual")
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 14, model: "list_subscription", modelId: "list-1", action: "D" }),
      ]),
    )
    await syncEngine.pull("manual")
    expect(useSubscriptionStore.getState().data["list-1"]).toBeUndefined()
    expect(syncEngine.getLastSyncId()).toBe(14)
  })

  it("shows what is followed again although the change log only has the unfollow", async () => {
    seedCursor(10)
    const subscription = {
      feedId: "feed-1",
      listId: null,
      inboxId: null,
      userId: "user-1",
      view: FeedViewType.Articles,
      isPrivate: false,
      hideFromTimeline: null,
      title: "Mine",
      category: "News",
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "feed" as const,
    }
    subscriptionActions.upsertManyInSession([subscription])
    const feed = { type: "feed", id: "feed-1", url: "https://example.com/feed.xml", title: "Feed" }
    const createMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
    apiContext.provide({
      subscriptions: {
        get: subscriptionsGetMock,
        delete: async () => ({ code: 0, lastSyncId: 11 }),
        create: createMock,
      },
      reads: { get: readsGetMock },
    } as unknown as FollowAPI)
    const getTitle = () => useSubscriptionStore.getState().data["feed-1"]?.title
    const row = (id: number, action: "I" | "D") =>
      createAction({
        id,
        model: "subscription",
        modelId: "feed-1",
        action,
        data: action === "I" ? { ...subscription, feeds: feed } : null,
      })
    const pull = async (...actions: SyncAction[]) => {
      deltaMock.mockResolvedValueOnce(deltaResponse(actions))
      await syncEngine.pull("interval")
    }

    await subscriptionSyncService.unsubscribe("feed-1")
    await transactionQueue.flush()
    await subscriptionSyncService.undoUnsubscribe({
      url: feed.url,
      feedId: "feed-1",
      listId: undefined,
      view: subscription.view,
      category: subscription.category,
      isPrivate: false,
      hideFromTimeline: null,
      title: subscription.title,
    })
    await transactionQueue.flush()
    await pull(row(11, "D"))
    expect(getTitle()).toBe("Mine")

    createMock.mockResolvedValue({ code: 0, feed, list: null, unread: {}, lastSyncId: 12 })
    transactionQueue.resume()
    await transactionQueue.flush()
    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(getTitle()).toBe("Mine")
    await pull(row(12, "I"), row(13, "D"))
    expect(getTitle()).toBeUndefined()
  })

  it("keeps a confirmed unfollow out of a subscription list read from a lagging replica", async () => {
    seedCursor(10)
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 10 }))
    await syncEngine.pull("interval")

    const feedSubscription = {
      feedId: "feed-1",
      listId: null,
      inboxId: null,
      userId: "user-1",
      view: FeedViewType.Articles,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
      category: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "feed" as const,
    }
    subscriptionActions.upsertManyInSession([feedSubscription])
    const feedRow = {
      ...feedSubscription,
      feeds: { id: "feed-1", url: "https://example.com/feed.xml", title: "Example" },
    }
    subscriptionsGetMock.mockResolvedValue({ data: [feedRow] })
    apiContext.provide({
      subscriptions: {
        get: subscriptionsGetMock,
        delete: vi.fn(async () => ({ code: 0, lastSyncId: 11 })),
      },
      reads: { get: readsGetMock },
    } as unknown as FollowAPI)

    await subscriptionSyncService.unsubscribe("feed-1")
    await transactionQueue.flush()
    await subscriptionSyncService.fetch()
    expect(useSubscriptionStore.getState().data["feed-1"]).toBeUndefined()

    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 11, model: "subscription", modelId: "feed-1", action: "D" }),
      ]),
    )
    await syncEngine.pull("manual")
    // The change log has the unfollow now, so the server's list is trusted again.
    await subscriptionSyncService.fetch()
    expect(useSubscriptionStore.getState().data["feed-1"]?.feedId).toBe("feed-1")
  })

  it("keeps the cursor and an unfollow when the delta lags behind both", async () => {
    seedCursor(20)
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 20 }))
    await syncEngine.pull("interval")

    const subscription = {
      feedId: "feed-2",
      listId: null,
      inboxId: null,
      userId: "user-1",
      view: FeedViewType.Articles,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
      category: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "feed" as const,
    }
    const isShown = () => !!useSubscriptionStore.getState().data["feed-2"]
    subscriptionActions.upsertManyInSession([subscription])
    apiContext.provide({
      subscriptions: {
        get: subscriptionsGetMock,
        delete: vi.fn(async () => ({ code: 0, lastSyncId: 21 })),
      },
      reads: { get: readsGetMock },
    } as unknown as FollowAPI)
    await subscriptionSyncService.unsubscribe("feed-2")
    await transactionQueue.flush()

    // A replica behind the cursor answers with an older id: the cursor and the unfollow stay
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 18 }))
    await syncEngine.pull("manual")
    expect(syncEngine.getLastSyncId()).toBe(20)
    await subscriptionActions.upsertMany([subscription])
    expect(isShown()).toBe(false)

    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({ id: 21, model: "subscription", modelId: "feed-2", action: "D" }),
      ]),
    )
    await syncEngine.pull("manual")
    expect(deltaMock).toHaveBeenLastCalledWith({ lastSyncId: 20 })
    expect(syncEngine.getLastSyncId()).toBe(21)
    expect(isShown()).toBe(false)
    // Whatever the server says from now on is newer
    await subscriptionActions.upsertMany([subscription])
    expect(isShown()).toBe(true)
  })

  it("applies collection and read-state changes while pending local marks win", async () => {
    seedCursor(20)
    useEntryStore.setState((state) => ({
      ...state,
      data: {
        entry1: createEntry("entry1", "feed-1"),
        entry2: createEntry("entry2", "feed-1"),
      },
      entryIdSet: new Set(["entry1", "entry2"]),
    }))
    apiContext.provide({
      subscriptions: { get: subscriptionsGetMock },
      reads: { get: readsGetMock, markAsUnread: vi.fn(() => new Promise(() => {})) },
    } as unknown as FollowAPI)
    useEntryStore.setState((state) => ({
      ...state,
      data: { ...state.data, entry2: createEntry("entry2", "feed-1", true) },
    }))
    await unreadSyncService.markEntryAsUnread("entry2")

    deltaMock.mockResolvedValue(
      deltaResponse([
        createAction({
          id: 21,
          model: "collection",
          modelId: "entry1",
          action: "I",
          data: {
            entryId: "entry1",
            feedId: "feed-1",
            view: FeedViewType.Articles,
            createdAt: "2026-09-16T00:00:00.000Z",
          },
        }),
        createAction({
          id: 22,
          model: "timeline",
          action: "U",
          data: { entryIds: ["entry1", "entry2"], read: true, isInbox: false },
        }),
        createAction({ id: 23, model: "collection", modelId: "entry1", action: "D" }),
      ]),
    )

    await syncEngine.pull("interval")

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useEntryStore.getState().data.entry2?.read).toBe(false)
    expect(entryPatchManyMock).toHaveBeenCalledWith({
      entry: { read: true },
      // The database has what the server said. The own mark is applied to it again at a start
      entryIds: ["entry1", "entry2"],
    })
    expect(collectionUpsertManyMock).toHaveBeenCalledTimes(1)
    expect(collectionDeleteManyMock).toHaveBeenCalledWith(["entry1"])
    expect(useCollectionStore.getState().collections.entry1).toBeUndefined()
    expect(readsGetMock).toHaveBeenCalledTimes(1)
  })

  describe("a change of another device to what this one changed as well", () => {
    /** Answers a request when it is told to. */
    const createRequest = () => {
      let settle!: { resolve: (value: object) => void; reject: (error: unknown) => void }
      const send = vi.fn(
        () =>
          new Promise<object>((resolve, reject) => {
            settle = { resolve, reject }
          }),
      )
      return {
        send,
        /** The server names no id if it had nothing to change. */
        answer: async (lastSyncId?: number) => {
          settle.resolve({ code: 0, lastSyncId })
          await transactionQueue.flush()
        },
        refuse: async () => {
          settle.reject(new FollowAPIError("No", 422))
          await transactionQueue.flush()
        },
        /** Nothing may wait for an answer when the test is over. */
        end: async () => {
          transactionQueue.clearInSession()
          settle.reject(new Error("The test is over"))
          await transactionQueue.flush()
        },
      }
    }
    const pull = async (...actions: SyncAction[]) => {
      deltaMock.mockResolvedValueOnce(deltaResponse(actions))
      await syncEngine.pull("interval")
    }

    describe("a mark", () => {
      const request = createRequest()
      const row = (id: number, read: boolean) =>
        createAction({ id, data: { entryIds: ["entry1"], read, isInbox: false, feeds: {} } })
      const isRead = () => useEntryStore.getState().data.entry1?.read

      beforeEach(async () => {
        seedCursor(20)
        useEntryStore.setState((state) => ({
          ...state,
          data: { entry1: createEntry("entry1", "feed-1") },
          entryIdSet: new Set(["entry1"]),
        }))
        apiContext.provide({ reads: { get: readsGetMock, markAsRead: request.send } } as never)
        await unreadSyncService.markEntriesAsRead(["entry1"])
        void transactionQueue.flush()
        return request.end
      })

      it("wins if it is newer, when the log brings both at once", async () => {
        await request.answer(21)
        await pull(row(21, true), row(22, false))

        expect(isRead()).toBe(false)
        expect(entryPatchManyMock).toHaveBeenLastCalledWith({
          entry: { read: false },
          entryIds: ["entry1"],
        })
      })

      it("wins if it is newer, when the log brings both before the answer", async () => {
        await pull(row(21, true), row(22, false))
        expect(isRead()).toBe(true)

        // The database has it already, and must not have the older one again for a moment
        entryPatchManyMock.mockClear()
        await request.answer(21)
        expect(entryPatchManyMock).not.toHaveBeenCalledWith({
          entry: { read: true },
          entryIds: ["entry1"],
        })
        await vi.waitFor(() => expect(isRead()).toBe(false))
        expect(entryPatchManyMock).toHaveBeenLastCalledWith({
          entry: { read: false },
          entryIds: ["entry1"],
        })
      })

      it("does not win if it is older", async () => {
        await pull(row(21, true), row(22, false))
        await request.answer(23)
        expect(isRead()).toBe(true)
        expect(entryPatchManyMock).toHaveBeenLastCalledWith({
          entry: { read: true },
          entryIds: ["entry1"],
        })

        await pull(row(23, true))
        expect(isRead()).toBe(true)
      })

      it("is there when the own one is refused", async () => {
        await pull(row(21, true))
        await request.refuse()

        expect(isRead()).toBe(true)
      })

      it("stays if the server had nothing to change, as it was read there before", async () => {
        await request.answer(21)
        await pull(row(21, true), row(22, false))
        expect(isRead()).toBe(false)
        await unreadSyncService.markEntriesAsRead(["entry1"])
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalledTimes(2))
        // The answer names the newest id then, which is about something else
        await request.answer(23)
        await pull(createAction({ id: 23, data: { entryIds: ["entry2"], read: true, feeds: {} } }))
        transactionQueue.getOverlays()
        expect(isRead()).toBe(true)
      })
    })

    describe("a mark that something is unread", () => {
      const request = createRequest()
      const row = (id: number, entryId: string, read = false) =>
        createAction({ id, data: { entryIds: [entryId], read, isInbox: false, feeds: {} } })
      const isRead = () => useEntryStore.getState().data.entry1?.read
      const mark = async () => {
        apiContext.provide({
          subscriptions: { get: subscriptionsGetMock },
          reads: { get: readsGetMock, markAsUnread: request.send },
        } as never)
        const sentBefore = request.send.mock.calls.length
        await unreadSyncService.markEntryAsUnread("entry1")
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalledTimes(sentBefore + 1))
      }

      beforeEach(async () => {
        vi.useFakeTimers()
        seedCursor(20)
        useEntryStore.setState((state) => ({
          ...state,
          data: { entry1: { ...createEntry("entry1", "feed-1"), read: true } },
          entryIdSet: new Set(["entry1"]),
        }))
        await pull()
        await mark()
        return async () => {
          await request.end()
          vi.useRealTimers()
        }
      })
      const expectStored = (read: boolean) =>
        expect(entryPatchManyMock).toHaveBeenLastCalledWith({
          entry: { read },
          entryIds: ["entry1"],
        })

      it("is over if the server had nothing to change, as with what is not in the timeline", async () => {
        // The answer names the newest id then
        await request.answer(22)
        expect(isRead()).toBe(false)
        await pull(row(21, "entry2"), row(22, "entry2", true))
        expect(isRead()).toBe(true)
        expectStored(true)
        expect(useUnreadStore.getState().data["feed-1"] ?? 0).toBe(0)

        // Nothing is left to wait for if this device has it already
        await mark()
        expect(isRead()).toBe(false)
        await request.answer(22)
        expect(isRead()).toBe(true)
        expectStored(true)
      })

      it("stays if the change log has it, also from an earlier try", async () => {
        await pull(row(21, "entry1"))
        await request.answer(21)
        expect(isRead()).toBe(false)
        expectStored(false)
      })

      it("stays if the log had it from an earlier try before the app was started again", async () => {
        await request.end()
        await unreadActions.reset()
        // The database has it as it is on the server
        useEntryStore.setState((state) => ({
          data: { entry1: { ...state.data.entry1!, read: false } },
        }))
        const payload = { entryId: "entry1", isInbox: false, id: "feed-1" }
        vi.mocked(SyncTransactionService.getAll).mockResolvedValueOnce([
          {
            id: "left",
            kind: "reads.mark-entry-unread",
            payload,
            createdAt: new Date(),
            userId: "user-1",
          },
        ])
        await transactionQueue.restore()
        void transactionQueue.flush()
        await vi.advanceTimersByTimeAsync(0)
        await request.answer(20)
        expect(isRead()).toBe(false)
      })

      it("stays as long as the change log cannot be fetched", async () => {
        await request.answer(21)
        deltaMock.mockRejectedValue(new TypeError("Failed to fetch"))
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        transactionQueue.getOverlays()
        expect(isRead()).toBe(false)

        await pull(row(21, "entry1"))
        expect(isRead()).toBe(false)
      })

      it("stays if everything is loaded anew, as the log says nothing of it then", async () => {
        await request.answer(21)
        deltaMock.mockResolvedValueOnce(deltaResponse([], { reset: true }))
        stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 50 } })
        await syncEngine.pull("interval")
        expect(syncEngine.getLastSyncId()).toBe(50)
        expect(isRead()).toBe(false)
      })
    })

    describe("a mark that the server refuses", () => {
      const refused = new FollowAPIError("No", 422)
      const [markAsRead, markAsUnread, markAllAsRead] = [vi.fn(), vi.fn(), vi.fn()]
      const isRead = () => useEntryStore.getState().data.entry1?.read
      const getCount = () => useUnreadStore.getState().data["feed-1"] ?? 0
      const setRead = (read: boolean) =>
        useEntryStore.setState((state) => ({
          ...state,
          data: { entry1: createEntry("entry1", "feed-1", read) },
          entryIdSet: new Set(["entry1"]),
        }))
      const markAll = () => unreadSyncService.markFeedAsRead("feed-1")
      const mark = (read: boolean) =>
        read
          ? unreadSyncService.markEntryAsRead("entry1")
          : unreadSyncService.markEntryAsUnread("entry1")
      const settle = async () => {
        void transactionQueue.flush()
        await vi.advanceTimersByTimeAsync(5000)
      }

      beforeEach(async () => {
        vi.useFakeTimers()
        seedCursor(20)
        deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 20 }))
        await syncEngine.pull("interval")
        setRead(false)
        await unreadActions.upsertMany({ "feed-1": 1 }, { reset: true })
        readsGetMock.mockResolvedValue({ data: { "feed-1": 1 } })
        for (const one of [markAsRead, markAsUnread, markAllAsRead]) {
          one.mockReset().mockResolvedValue({ code: 0, lastSyncId: 20, data: { read: {} } })
        }
        apiContext.provide({
          reads: { get: readsGetMock, markAsRead, markAsUnread, markAllAsRead },
        } as never)
        return () => {
          transactionQueue.clearInSession()
          vi.useRealTimers()
        }
      })

      it.each([
        { name: "it", first: () => mark(true) },
        { name: "everything", first: markAll },
      ])(
        "leaves it unread if $name was marked and it was made unread again before the answer",
        async ({ first }) => {
          markAsRead.mockRejectedValue(refused)
          markAllAsRead.mockRejectedValue(refused)
          await first()
          await mark(false)
          await settle()
          // The log has reached the second mark, and says nothing, as it changed nothing
          await pull()
          transactionQueue.getOverlays()
          expect(isRead()).toBe(false)
          expect(getCount()).toBe(1)
        },
      )

      it.each([
        { name: "it was marked, and made unread again", first: () => mark(true), wasRead: false },
        { name: "everything was marked, and it made unread again", first: markAll, wasRead: false },
        { name: "it was made unread, and marked again", first: () => mark(false), wasRead: true },
      ])("leaves it as it was if both are refused: $name", async ({ first, wasRead }) => {
        const count = wasRead ? 0 : 1
        setRead(wasRead)
        await unreadActions.upsertMany({ "feed-1": count }, { reset: true })
        readsGetMock.mockResolvedValue({ data: { "feed-1": count } })
        for (const one of [markAsRead, markAsUnread, markAllAsRead]) one.mockRejectedValue(refused)
        await first()
        await mark(wasRead)
        await settle()
        expect(isRead()).toBe(wasRead)
        // A recount would not mend it, as it finds what is confirmed already
        expect(getCount()).toBe(count)
      })

      it("does not show it as unread while a later one still waits", async () => {
        let answer!: (value: object) => void
        const waiting = new Promise((resolve) => (answer = resolve))
        markAsRead.mockRejectedValueOnce(refused).mockReturnValue(waiting)
        await mark(true)
        await mark(false)
        await mark(true)
        void transactionQueue.flush()
        await vi.waitFor(() => expect(markAsRead).toHaveBeenCalledTimes(2))
        expect(isRead()).toBe(true)
        answer({ code: 0, lastSyncId: 21 })
        await settle()
      })

      describe("after the app was started again, and another device had done the same", () => {
        /** The change log had brought that before the end. The database has it as the server has. */
        const startWith = async (read: boolean, kind: string, payload: object) => {
          setRead(read)
          await unreadActions.upsertMany({ "feed-1": read ? 0 : 1 }, { reset: true })
          readsGetMock.mockResolvedValue({ data: { "feed-1": read ? 0 : 1 } })
          vi.mocked(SyncTransactionService.getAll).mockResolvedValueOnce([
            { id: "left", kind, payload, createdAt: new Date(), userId: "user-1" },
          ])
          for (const one of [markAsRead, markAsUnread, markAllAsRead]) {
            one.mockRejectedValue(refused)
          }
          await transactionQueue.restore()
          await settle()
        }
        const counts = { unreadCountById: { "feed-1": 1 }, unreadBefore: { "feed-1": 1 } }

        it.each([
          { kind: "reads.mark-entries-read", payload: { entryIds: ["entry1"], isInbox: false } },
          {
            kind: "reads.mark-all-read",
            payload: { ids: ["feed-1"], entryIds: ["entry1"], args: {} },
          },
          {
            kind: "reads.mark-all-read",
            payload: {
              ids: ["feed-1"],
              entryIds: ["entry1"],
              args: {},
              time: { insertedBefore: Date.parse("2026-06-01T00:00:00.000Z") },
            },
          },
        ])("leaves it read: $kind", async ({ kind, payload }) => {
          await startWith(true, kind, { ...payload, ...counts })
          expect(isRead()).toBe(true)
          expect(getCount()).toBe(0)
        })

        it("leaves it unread", async () => {
          const payload = { entryId: "entry1", isInbox: false, id: "feed-1" }
          await startWith(false, "reads.mark-entry-unread", payload)
          expect(isRead()).toBe(false)
          expect(getCount()).toBe(1)
        })
      })
    })

    describe("a star", () => {
      const request = createRequest()
      const star = { entryId: "entry1", feedId: "feed-1", view: FeedViewType.Articles }
      const row = (id: number, isStarred: boolean) =>
        createAction({
          id,
          model: "collection",
          modelId: "entry1",
          action: isStarred ? "I" : "D",
          data: isStarred ? { ...star, createdAt: "2026-09-16T00:00:00.000Z" } : null,
        })
      const isStarred = () => !!useCollectionStore.getState().collections.entry1

      beforeEach(async () => {
        seedCursor(20)
        useEntryStore.setState((state) => ({
          ...state,
          data: { entry1: createEntry("entry1", "feed-1") },
          entryIdSet: new Set(["entry1"]),
        }))
        apiContext.provide({ collections: { post: request.send } } as never)
        await collectionSyncService.starEntry(star)
        void transactionQueue.flush()
        return request.end
      })

      it("does not win while the own one is not sent", async () => {
        await pull(row(21, false))
        expect(isStarred()).toBe(true)

        await request.answer(22)
        expect(collectionUpsertManyMock).toHaveBeenLastCalledWith([
          expect.objectContaining({ entryId: "entry1" }),
        ])
        await pull(row(22, true))
        expect(isStarred()).toBe(true)
      })

      it("wins if it is newer, when the log brings both at once", async () => {
        await request.answer(21)
        await pull(row(21, true), row(22, false))

        expect(isStarred()).toBe(false)
        expect(collectionDeleteManyMock).toHaveBeenLastCalledWith(["entry1"])
      })

      it("wins if it is newer, when the log brings both before the answer", async () => {
        await pull(row(21, true), row(22, false))
        expect(isStarred()).toBe(true)
        collectionUpsertManyMock.mockClear()
        await request.answer(21)
        expect(isStarred()).toBe(false)
        // The database has it already, and must not have the older one again for a moment
        expect(collectionUpsertManyMock.mock.calls.flat(2)).toEqual([])
      })

      it("is there when the own one is refused", async () => {
        await pull(row(21, true))
        await request.refuse()

        expect(isStarred()).toBe(true)
      })

      describe("that is taken back here, though the server has none any more", () => {
        const unstar = createRequest()
        /** What was stored last is there after the next start. */
        const isStored = () =>
          collectionUpsertManyMock.mock.invocationCallOrder.at(-1)! >
          collectionDeleteManyMock.mock.invocationCallOrder.at(-1)!

        beforeEach(async () => {
          await request.answer(21)
          await pull(row(21, true))
          apiContext.provide({ collections: { delete: unstar.send } } as never)
          await collectionSyncService.unstarEntry({ entryId: "entry1" })
          void transactionQueue.flush()
          // An earlier try has done it, but its answer was lost
          await pull(row(22, false))
          return unstar.end
        })

        it("is there once another device gives it again", async () => {
          await unstar.answer()
          expect(isStarred()).toBe(false)

          await pull(row(23, true))
          expect(isStarred()).toBe(true)
          expect(isStored()).toBe(true)
        })

        it("is there as well if the log brings that before the answer", async () => {
          await pull(row(23, true))
          expect(isStarred()).toBe(false)

          await unstar.answer()
          expect(isStarred()).toBe(true)
          expect(isStored()).toBe(true)
        })
      })
    })

    describe("a change of what is followed", () => {
      const { Articles, Videos, Pictures } = FeedViewType
      const request = createRequest()
      const followed = {
        feedId: "feed-1",
        listId: null,
        inboxId: null,
        userId: "user-1",
        view: Articles,
        isPrivate: false,
        hideFromTimeline: null,
        title: null,
        category: "Daily",
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "feed" as const,
      }
      const row = (id: number, data: SyncAction["data"]) =>
        createAction({ id, model: "subscription", modelId: "feed-1", data })
      const followRow = (id: number, feedId = "feed-1") =>
        createAction({
          id,
          model: "subscription",
          modelId: feedId,
          action: "I",
          data: {
            ...followed,
            feedId,
            feeds: { id: feedId, url: `https://example.com/${feedId}.xml`, title: feedId },
          },
        })
      const unfollowRow = (id: number, feedId = "feed-1") =>
        createAction({ id, model: "subscription", modelId: feedId, action: "D" })
      const getShown = () => useSubscriptionStore.getState().data["feed-1"]
      /** What the database has, by its ids. */
      const stored = new Map<string, unknown>()
      /** The server answers a follow with this id. */
      const follow = async (syncId: number, feedId = "feed-1") => {
        createMock.mockResolvedValueOnce({
          code: 0,
          feed: { type: "feed", id: feedId, url: `https://example.com/${feedId}.xml` },
          list: null,
          unread: {},
          lastSyncId: syncId,
        })
        await subscriptionSyncService.subscribe({
          url: undefined,
          feedId,
          listId: undefined,
          view: Articles,
          category: "Daily",
          isPrivate: false,
          hideFromTimeline: null,
          title: null,
        })
      }
      const createMock = vi.fn()
      /** The own change, which the server answers with this id. */
      const change = async (make: () => Promise<unknown>, syncId?: number) => {
        const made = make()
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        await request.answer(syncId)
        await made
      }
      const rename = () =>
        subscriptionSyncService.renameCategory({
          lastCategory: "Daily",
          newCategory: "Morning",
          view: Articles,
        })

      beforeEach(async () => {
        seedCursor(100)
        deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 100 }))
        await syncEngine.pull("interval")
        subscriptionActions.upsertManyInSession([followed])
        stored.clear()
        stored.set("feed/feed-1", followed)
        subscriptionUpsertManyMock.mockImplementation(async (rows) => {
          for (const one of rows) stored.set(one.id, one)
        })
        subscriptionDeleteMock.mockImplementation(async (ids) => {
          for (const id of ids) stored.delete(id)
        })
        apiContext.provide({
          subscriptions: {
            get: subscriptionsGetMock,
            create: createMock,
            update: request.send,
            batchUpdate: request.send,
            delete: request.send,
          },
          categories: { update: request.send, delete: request.send },
          reads: { get: readsGetMock },
        } as never)
        return request.end
      })

      it.each([
        {
          name: "the name of its category",
          make: rename,
          older: { category: "Daily", title: "The Daily" },
          shown: { category: "Morning", title: "The Daily" },
        },
        {
          name: "its title",
          make: () => subscriptionSyncService.edit({ ...followed, title: "Mine" }),
          older: { category: "World", title: "Theirs" },
          shown: { category: "World", title: "Mine" },
        },
        {
          name: "the view of its category",
          make: () =>
            subscriptionSyncService.changeCategoryView({
              category: "Daily",
              currentView: Articles,
              newView: Videos,
            }),
          older: { view: Articles, title: "The Daily" },
          shown: { view: Videos, title: "The Daily", category: "Daily" },
        },
        {
          name: "that it is in no category",
          make: () => subscriptionSyncService.deleteCategory({ category: "Daily", view: Articles }),
          older: { category: "Daily", title: "The Daily" },
          shown: { category: null, title: "The Daily" },
        },
      ])("does not win if it is older: $name", async ({ make, older, shown }) => {
        await change(make, 103)
        await pull(row(101, older))
        expect(getShown()).toMatchObject(shown)

        const { feedIdByView } = useSubscriptionStore.getState()
        expect(feedIdByView[Articles].has("feed-1")).toBe(getShown()?.view === Articles)
        expect(feedIdByView[Videos].has("feed-1")).toBe(getShown()?.view === Videos)
      })

      it("does not win if it is older, in an answer with all that is followed", async () => {
        await change(rename, 103)
        const feeds = { id: "feed-1", url: "https://example.com/feed.xml", title: "Example" }
        subscriptionsGetMock.mockResolvedValue({ data: [{ ...followed, title: "New", feeds }] })
        await subscriptionSyncService.fetch()

        expect(getShown()).toMatchObject({ category: "Morning", title: "New" })
      })

      it("wins if it is newer, when the log brings both at once", async () => {
        await change(rename, 103)
        await pull(row(103, { category: "Morning" }), row(104, { category: "Evening" }))

        expect(getShown()?.category).toBe("Evening")
      })

      it("wins if it is newer, when the log brings both before the answer", async () => {
        await subscriptionSyncService.edit({ ...followed, view: Videos })
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        await pull(row(101, { view: Videos }), row(102, { view: Pictures }))
        // The answer has to say first which row is the own one
        expect(getShown()?.view).toBe(Videos)

        await request.answer(101)
        await vi.waitFor(() => expect(getShown()?.view).toBe(Pictures))
        await vi.waitFor(() =>
          expect(subscriptionUpsertManyMock).toHaveBeenLastCalledWith([
            expect.objectContaining({ id: "feed/feed-1", view: Pictures }),
          ]),
        )
        // The lists of both views have other entries now
        expect(invalidateEntriesQueryMock).toHaveBeenCalledWith({
          views: expect.arrayContaining([Videos, Pictures]),
        })
      })

      it("is there when the own one is refused", async () => {
        await rename()
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        await pull(row(101, { title: "Theirs", category: "World" }))
        expect(getShown()).toMatchObject({ title: "Theirs", category: "World" })
        await pull(row(102, { category: "Daily" }))
        expect(getShown()).toMatchObject({ title: "Theirs", category: "Morning" })

        await request.refuse()
        expect(getShown()).toMatchObject({ title: "Theirs", category: "Daily" })
      })

      it("stays when the server had nothing to log about the own one", async () => {
        await change(() => subscriptionSyncService.edit({ ...followed, title: "Mine" }), 100)
        await syncEngine.pull("interval")
        expect(getShown()?.title).toBe("Mine")
        // Nothing overrides what the server says any more
        await subscriptionActions.upsertMany([followed])
        expect(getShown()?.title).toBe(null)
      })

      // As when the answer to the first try was lost
      describe("when the server had nothing to change, and names no id", () => {
        it("does not hide what is followed again after an unfollow", async () => {
          await change(() => subscriptionSyncService.unsubscribe("feed-1"))
          expect(getShown()).toBeUndefined()
          expect(stored.has("feed/feed-1")).toBe(false)

          await follow(104)
          expect(getShown()).toBeDefined()
          await pull(followRow(104))
          expect(getShown()).toBeDefined()
          expect(stored.has("feed/feed-1")).toBe(true)
        })

        it("wins if it is newer", async () => {
          await change(() =>
            subscriptionSyncService.deleteCategory({ category: "Daily", view: Articles }),
          )
          expect(getShown()?.category).toBe(null)
          expect(stored.get("feed/feed-1")).toMatchObject({ category: null })

          await pull(row(101, { category: "Daily" }))
          expect(getShown()?.category).toBe("Daily")
          expect(stored.get("feed/feed-1")).toMatchObject({ category: "Daily" })
        })

        it("wins if the log has brought it before the answer", async () => {
          const made = rename()
          void transactionQueue.flush()
          await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
          await pull(row(101, { category: "Morning" }), row(102, { category: "Daily" }))
          await request.answer()
          await made

          await vi.waitFor(() => expect(getShown()?.category).toBe("Daily"))
          expect(stored.get("feed/feed-1")).toMatchObject({ category: "Daily" })
        })
      })

      it("wins if it is newer, when the answer arrives while the log is stored", async () => {
        await subscriptionSyncService.edit({ ...followed, title: "Mine" })
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        let store!: () => void
        subscriptionUpsertManyMock.mockImplementationOnce(async () => {})
        subscriptionUpsertManyMock.mockImplementationOnce(
          () => new Promise<void>((resolve) => (store = resolve)),
        )
        const pulled = pull(row(101, { title: "Mine" }), row(102, { title: "Theirs" }))
        await vi.waitFor(() => expect(store).toBeDefined())
        const answered = request.answer(101)
        await new Promise((resolve) => {
          setTimeout(resolve, 0)
        })
        store()
        await Promise.all([pulled, answered])

        expect(getShown()?.title).toBe("Theirs")
        await subscriptionActions.patch("feed-1", { hideFromTimeline: true })
        expect(stored.get("feed/feed-1")).toMatchObject({ title: "Theirs" })
      })

      it("wins if it is newer, when the answer arrives while all is loaded anew", async () => {
        await subscriptionSyncService.edit({ ...followed, title: "Mine" })
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 110 } })
        const feeds = { id: "feed-1", url: "https://example.com/feed.xml", title: "Example" }
        subscriptionsGetMock.mockResolvedValue({ data: [{ ...followed, title: "Theirs", feeds }] })
        let count!: (value: object) => void
        readsGetMock.mockReturnValueOnce(new Promise((resolve) => (count = resolve)))
        deltaMock.mockResolvedValueOnce(deltaResponse([], { reset: true }))
        const pulled = syncEngine.pull("interval")
        await vi.waitFor(() => expect(stored.get("feed/feed-1")).toMatchObject({ title: "Theirs" }))
        const answered = request.answer(101)
        await new Promise((resolve) => {
          setTimeout(resolve, 0)
        })
        count({ data: {}, lastSyncId: 110 })
        await Promise.all([pulled, answered])

        expect(getShown()?.title).toBe("Theirs")
        expect(stored.get("feed/feed-1")).toMatchObject({ title: "Theirs" })
      })

      it("wins if it is newer than a follow, when the log is faster than the answer", async () => {
        const answer = { lastSyncId: 101, feed: { type: "feed", id: "feed-2", url: "https://b.c" } }
        createMock.mockImplementationOnce(async () => {
          await pull(followRow(101, "feed-2"), unfollowRow(102, "feed-2"))
          return { code: 0, list: null, unread: {}, ...answer }
        })
        await subscriptionSyncService.subscribe({
          url: undefined,
          feedId: "feed-2",
          listId: undefined,
          view: Articles,
          category: null,
          isPrivate: false,
          hideFromTimeline: null,
          title: null,
        })
        expect(useSubscriptionStore.getState().data["feed-2"]).toBeUndefined()
        expect(stored.has("feed/feed-2")).toBe(false)
      })

      describe("the new name of a category", () => {
        const shownCategories = () =>
          Object.values(useSubscriptionStore.getState().data).map(({ category }) => category)
        const storedCategories = () =>
          [...stored.values()].map((one) => (one as { category: string }).category)

        it("does not cover what gets the old one after it", async () => {
          await subscriptionActions.upsertMany([
            { ...followed, feedId: "feed-2", category: "Weekly" },
          ])
          await change(rename, 103)
          request.send.mockClear()
          const renameNext = () =>
            subscriptionSyncService.renameCategory({
              lastCategory: "Weekly",
              newCategory: "Daily",
              view: Articles,
            })
          await change(renameNext, 104)
          expect(shownCategories()).toEqual(["Morning", "Daily"])

          const nextRow = { model: "subscription", modelId: "feed-2", data: { category: "Daily" } }
          await pull(row(103, { category: "Morning" }), createAction({ id: 104, ...nextRow }))
          expect(shownCategories()).toEqual(["Morning", "Daily"])
          expect(storedCategories()).toEqual(["Morning", "Daily"])
        })

        it.each([
          { name: "others were", syncId: 103 },
          { name: "nothing was", syncId: undefined },
        ])(
          "does not cover what was not there any more at the server: $name",
          async ({ syncId }) => {
            await change(rename, syncId)
            // Another device had moved it, so the server has not renamed it
            const data = { category: "Morning" }
            const others = { id: 103, model: "subscription", modelId: "feed-9", data } as const
            await pull(row(101, { view: Videos }), ...(syncId ? [createAction(others)] : []))
            expect(getShown()).toMatchObject({ view: Videos, category: "Daily" })
            expect(stored.get("feed/feed-1")).toMatchObject({ view: Videos, category: "Daily" })
          },
        )
      })

      it("leaves nothing in the database of what was followed and unfollowed at once", async () => {
        await follow(101, "feed-2")
        expect(stored.has("feed/feed-2")).toBe(true)
        const unfollowed = subscriptionSyncService.unsubscribe("feed-2")
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        // The log is faster than the answer
        await pull(followRow(101, "feed-2"), unfollowRow(102, "feed-2"))
        await request.answer(102)
        await unfollowed

        expect(useSubscriptionStore.getState().data["feed-2"]).toBeUndefined()
        expect(stored.has("feed/feed-2")).toBe(false)
      })

      it("has its entries counted if it is to follow what was unfollowed here", async () => {
        unreadActions.upsertManyInSession([{ id: "feed-1", count: 3 }])
        await change(() => subscriptionSyncService.unsubscribe("feed-1"), 103)
        readsGetMock.mockResolvedValue({ data: { "feed-1": 7 }, lastSyncId: 104 })
        await pull(unfollowRow(103), followRow(104))

        expect(getShown()).toBeDefined()
        expect(useUnreadStore.getState().data["feed-1"]).toBe(7)
      })

      it("has its count as well when the log is faster than the answer to the unfollow", async () => {
        unreadActions.upsertManyInSession([{ id: "feed-1", count: 3 }])
        const unfollowed = subscriptionSyncService.unsubscribe("feed-1")
        void transactionQueue.flush()
        await vi.waitFor(() => expect(request.send).toHaveBeenCalled())
        readsGetMock.mockResolvedValue({ data: { "feed-1": 7 }, lastSyncId: 102 })
        await pull(unfollowRow(101), followRow(102))
        // Which of the rows is the own one is not known yet
        expect(getShown()).toBeUndefined()
        await request.answer(101)
        await unfollowed

        expect(getShown()).toBeDefined()
        expect(useUnreadStore.getState().data["feed-1"]).toBe(7)
      })

      it("stays until the server says otherwise when the log does not bring the own one", async () => {
        await change(() => subscriptionSyncService.unsubscribe("feed-1"), 103)
        const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000)
        try {
          transactionQueue.getOverlays()
          expect(getShown()).toBeUndefined()

          // Nothing overrides what the server says any more
          await subscriptionActions.upsertMany([followed])
          expect(getShown()).toBeDefined()
        } finally {
          now.mockRestore()
        }
      })
    })
  })

  describe("a change whose answer was lost, once more than a minute has passed", () => {
    const { Articles, Videos } = FeedViewType
    /** All changes go through this. The first tries fail as without a connection. */
    const send = vi.fn(async (_body: unknown): Promise<object> => ({}))
    let log: SyncAction[] = []

    const mark = (id: number, entryIds: string[], read: boolean) =>
      createAction({ id, data: { entryIds, read, isInbox: false, feeds: {} } })
    const star = { entryId: "entry1", feedId: "feed-1", view: Articles }
    const starRow = (id: number, isStarred: boolean) =>
      createAction({
        id,
        model: "collection",
        modelId: "entry1",
        action: isStarred ? "I" : "D",
        data: isStarred ? { ...star, createdAt: "2026-09-16T00:00:00.000Z" } : null,
      })
    const follow = (feedId: string, fields: object = {}) => ({
      feedId,
      listId: null,
      inboxId: null,
      userId: "user-1",
      view: Articles,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
      category: "Daily",
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "feed" as const,
      ...fields,
    })
    const edited = (id: number, feedId: string, data: object) =>
      createAction({ id, model: "subscription", modelId: feedId, data })
    const followed = (id: number, feedId: string, fields: object = {}) =>
      createAction({
        id,
        model: "subscription",
        modelId: feedId,
        action: "I",
        data: {
          ...follow(feedId, fields),
          feeds: { type: "feed", id: feedId, url: `https://example.com/${feedId}`, title: feedId },
        },
      })
    const unfollowed = (id: number, feedId: string) =>
      createAction({ id, model: "subscription", modelId: feedId, action: "D" })

    /** What the change log has by then. Nothing of it is known here before it is asked. */
    const loseAnswer = async (make: () => Promise<unknown>, actions: SyncAction[]) => {
      send.mockRejectedValue(new TypeError("Failed to fetch"))
      void make()
      await transactionQueue.flush()
      expect(send).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(59_000)
      // An answer to a follow has what is followed
      const feed = { type: "feed", id: "feed-1", url: "https://example.com/feed-1" }
      send.mockReset().mockResolvedValue({ code: 0, lastSyncId: 90, feed })
      log = actions.map((action) => ({ ...action, createdAt: new Date().toISOString() }))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(transactionQueue.getPendingCount()).toBe(0)
      // What was sent again stays on top until the log has it
      if (send.mock.calls.length === 0) expect(transactionQueue.getOverlays().size).toBe(0)
    }
    const getEntries = () => useEntryStore.getState().data
    const getFollowed = () => useSubscriptionStore.getState().data
    const getUnread = () => useUnreadStore.getState().data["feed-1"]

    beforeEach(async () => {
      vi.useFakeTimers()
      seedCursor(20)
      log = []
      deltaMock.mockImplementation(async ({ lastSyncId }: { lastSyncId: number }) =>
        deltaResponse(
          log.filter(({ id }) => id > lastSyncId),
          { lastSyncId: Math.max(lastSyncId, log.at(-1)?.id ?? 0) },
        ),
      )
      useEntryStore.setState((state) => ({
        ...state,
        data: {
          entry1: createEntry("entry1", "feed-1"),
          entry2: createEntry("entry2", "feed-1"),
          entry3: createEntry("entry3", "feed-1", true),
        },
        entryIdSet: new Set(["entry1", "entry2", "entry3"]),
      }))
      apiContext.provide({
        subscriptions: {
          get: subscriptionsGetMock,
          create: send,
          update: send,
          batchUpdate: send,
          delete: send,
        },
        categories: { update: send, delete: send },
        collections: { post: send, delete: send },
        reads: { get: readsGetMock, markAsRead: send, markAsUnread: send },
      } as never)
      await syncEngine.pull("interval")
      subscriptionActions.upsertManyInSession([
        follow("feed-1"),
        follow("feed-2"),
        { ...follow("list-1", { category: null }), feedId: null, listId: "list-1", type: "list" },
      ])
      unreadActions.upsertManyInSession([{ id: "feed-1", count: 5 }])
      return () => {
        transactionQueue.clearInSession()
        vi.useRealTimers()
      }
    })

    it("does not mark as read again what is unread by now", async () => {
      await loseAnswer(
        () => unreadSyncService.markEntriesAsRead(["entry1", "entry2"]),
        [mark(21, ["entry1", "entry2"], true), mark(22, ["entry1"], false)],
      )
      expect(send).not.toHaveBeenCalled()
      expect(getEntries().entry1?.read).toBe(false)
      expect(getEntries().entry2?.read).toBe(true)
    })

    it("marks only the rest if the log has some of it", async () => {
      const data = { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": 1 } }
      await loseAnswer(
        () => unreadSyncService.markEntriesAsRead(["entry1", "entry2"]),
        [createAction({ id: 21, data })],
      )

      expect(send).toHaveBeenCalledExactlyOnceWith({ entryIds: ["entry2"], isInbox: false })
      expect(getEntries().entry1?.read).toBe(true)
      expect(getEntries().entry2?.read).toBe(true)
      expect(getUnread()).toBe(3)
    })

    it("does not mark as unread again what is read by now", async () => {
      await loseAnswer(
        () => unreadSyncService.markEntryAsUnread("entry3"),
        [mark(21, ["entry3"], false), mark(22, ["entry3"], true)],
      )
      expect(send).not.toHaveBeenCalled()
      expect(getEntries().entry3?.read).toBe(true)
    })

    it("does not give a star again that is taken away by now", async () => {
      await loseAnswer(
        () => collectionSyncService.starEntry(star),
        [starRow(21, true), starRow(22, false)],
      )
      expect(send).not.toHaveBeenCalled()
      expect(useCollectionStore.getState().collections.entry1).toBeUndefined()
    })

    it("does not take a star away again that is given by now", async () => {
      await collectionActions.applyConfirmedStar("entry1", {
        ...star,
        createdAt: "2026-01-01T00:00:00.000Z",
      })
      await loseAnswer(
        () => collectionSyncService.unstarEntry({ entryId: "entry1" }),
        [starRow(21, false), starRow(22, true)],
      )
      expect(send).not.toHaveBeenCalled()
      expect(useCollectionStore.getState().collections.entry1).toBeDefined()
    })

    it("does not unfollow again what is followed by now, but the rest", async () => {
      await loseAnswer(
        () => subscriptionSyncService.unsubscribe(["feed-1", "feed-2", "list-1"]),
        [
          unfollowed(21, "feed-1"),
          followed(22, "feed-1", { title: "Again" }),
          // Its owner has deleted it
          createAction({ id: 23, model: "list", modelId: "list-1", action: "D" }),
        ],
      )
      expect(send).toHaveBeenCalledExactlyOnceWith({ feedIdList: ["feed-2"] })
      expect(getFollowed()["feed-1"]?.title).toBe("Again")
      expect(getFollowed()["feed-2"]).toBeUndefined()
      expect(getFollowed()["list-1"]).toBeUndefined()
    })

    it.each([
      {
        name: "does not follow again what is unfollowed by now",
        rows: [followed(21, "feed-1"), unfollowed(22, "feed-1")],
        sent: 0,
      },
      { name: "follows again what is only unfollowed", rows: [unfollowed(21, "feed-1")], sent: 1 },
    ])("$name", async ({ rows, sent }) => {
      const makeBoth = async () => {
        void subscriptionSyncService.unsubscribe("feed-1")
        void transactionQueue.flush()
        await vi.advanceTimersByTimeAsync(100)
        const { type: _type, inboxId: _inboxId, listId: _listId, ...form } = follow("feed-1")
        await subscriptionSyncService.undoUnsubscribe({
          url: undefined,
          listId: undefined,
          ...form,
        })
      }
      await loseAnswer(makeBoth, rows)
      expect(send).toHaveBeenCalledTimes(sent)
      if (sent === 0) expect(getFollowed()["feed-1"]).toBeUndefined()
    })

    it("does not edit again what is different by now", async () => {
      await loseAnswer(
        () => subscriptionSyncService.edit({ ...follow("feed-1"), title: "Mine" }),
        [
          // As the server logs it: all fields that were sent
          edited(21, "feed-1", {
            view: Articles,
            isPrivate: false,
            hideFromTimeline: null,
            title: "Mine",
            category: "Daily",
          }),
          edited(22, "feed-1", { title: "Theirs" }),
        ],
      )
      expect(send).not.toHaveBeenCalled()
      expect(getFollowed()["feed-1"]?.title).toBe("Theirs")
    })

    it("edits again if the log has only some of it", async () => {
      await loseAnswer(
        () => subscriptionSyncService.edit({ ...follow("feed-1"), title: "Mine", category: "New" }),
        [edited(21, "feed-1", { category: "New" })],
      )
      expect(send).toHaveBeenCalledOnce()
      expect(getFollowed()["feed-1"]).toMatchObject({ title: "Mine", category: "New" })
    })

    it("moves only the feeds that the log does not have", async () => {
      await loseAnswer(
        () =>
          subscriptionSyncService.changeCategoryView({
            category: "Daily",
            currentView: Articles,
            newView: Videos,
          }),
        [
          edited(21, "feed-1", { view: Videos, category: "Daily" }),
          edited(22, "feed-1", { view: Articles }),
        ],
      )
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ feedIds: ["feed-2"], view: Videos }),
      )
      expect(getFollowed()["feed-1"]?.view).toBe(Articles)
      expect(getFollowed()["feed-2"]?.view).toBe(Videos)
    })

    it("takes only the feeds out of a category that the log does not have", async () => {
      await loseAnswer(
        () => subscriptionSyncService.deleteCategory({ category: "Daily", view: Articles }),
        [edited(21, "feed-1", { category: null }), edited(22, "feed-1", { category: "World" })],
      )
      expect(send).toHaveBeenCalledExactlyOnceWith({
        feedIdList: ["feed-2"],
        deleteSubscriptions: false,
      })
      expect(getFollowed()["feed-1"]?.category).toBe("World")
      expect(getFollowed()["feed-2"]?.category).toBeNull()
    })

    it.each([
      {
        name: "a mark as read",
        make: () => unreadSyncService.markEntriesAsRead(["entry1"]),
        rows: [mark(21, ["entry1"], false), mark(22, ["entry2"], true)],
      },
      {
        name: "a mark as unread",
        make: () => unreadSyncService.markEntryAsUnread("entry3"),
        rows: [mark(21, ["entry3"], true)],
      },
      {
        name: "a star",
        make: () => collectionSyncService.starEntry(star),
        rows: [starRow(21, false)],
      },
      {
        name: "an unfollow",
        make: () => subscriptionSyncService.unsubscribe("feed-1"),
        rows: [edited(21, "feed-1", { title: "Theirs" }), unfollowed(22, "feed-2")],
      },
      {
        name: "an edit",
        make: () => subscriptionSyncService.edit({ ...follow("feed-1"), title: "Mine" }),
        rows: [edited(21, "feed-1", follow("feed-1", { title: "Theirs" }))],
      },
    ])("is sent again if the log has something else of the same: $name", async ({ make, rows }) => {
      await loseAnswer(make, rows)
      expect(send).toHaveBeenCalledOnce()
    })

    /** The app had all of the log before it was ended, so nothing of it comes once more. */
    describe("and the app was started again since", () => {
      const restart = async (make: () => Promise<unknown>, actions: SyncAction[]) => {
        send.mockRejectedValue(new TypeError("Failed to fetch"))
        void make()
        await transactionQueue.flush()
        log = actions
        await syncEngine.pull("interval")
        const row = vi.mocked(SyncTransactionService.insert).mock.lastCall![0]

        transactionQueue.clearInSession()
        await unreadActions.reset()
        await collectionActions.reset()
        send.mockReset().mockResolvedValue({ code: 0, lastSyncId: 90 })
        return async () => {
          transactionQueue.markSynced(log.at(-1)!.id)
          vi.mocked(SyncTransactionService.getAll).mockResolvedValueOnce([row as never])
          await transactionQueue.restore()
          await vi.advanceTimersByTimeAsync(1000)
          expect(transactionQueue.getPendingCount()).toBe(0)
        }
      }
      const setRead = (id: string, read: boolean) =>
        useEntryStore.setState(({ data }) => ({ data: { ...data, [id]: { ...data[id]!, read } } }))

      it("shows what is unread by now", async () => {
        const start = await restart(
          () => unreadSyncService.markEntriesAsRead(["entry1"]),
          [mark(21, ["entry1"], true), mark(22, ["entry1"], false)],
        )
        setRead("entry1", false)
        await start()
        expect(send).not.toHaveBeenCalled()
        expect(getEntries().entry1?.read).toBe(false)
      })

      it("shows what is read by now", async () => {
        const start = await restart(
          () => unreadSyncService.markEntryAsUnread("entry3"),
          [mark(21, ["entry3"], false), mark(22, ["entry3"], true)],
        )
        setRead("entry3", true)
        await start()
        expect(send).not.toHaveBeenCalled()
        expect(getEntries().entry3?.read).toBe(true)
      })

      it("stores what is read by now, also if it is not loaded", async () => {
        const start = await restart(
          () => unreadSyncService.markEntryAsUnread("entry3"),
          [mark(21, ["entry3"], false), mark(22, ["entry3"], true)],
        )
        useEntryStore.setState({ data: {} })
        await start()
        expect(entryPatchManyMock).toHaveBeenLastCalledWith({
          entry: { read: true },
          entryIds: ["entry3"],
        })
      })

      it("shows no star that is taken away by now", async () => {
        const start = await restart(
          () => collectionSyncService.starEntry(star),
          [starRow(21, true), starRow(22, false)],
        )
        await start()
        expect(send).not.toHaveBeenCalled()
        expect(useCollectionStore.getState().collections.entry1).toBeUndefined()
      })

      it("does not take the name of a category for its own that another one gave before", async () => {
        const createdAt = new Date(Date.now() - 60_000).toISOString()
        const start = await restart(
          () =>
            subscriptionSyncService.renameCategory({
              lastCategory: "Daily",
              newCategory: "Morning",
              view: Articles,
            }),
          ["feed-1", "feed-2"].map((id, index) => ({
            ...edited(21 + index, id, { category: "Morning" }),
            createdAt,
          })),
        )
        const [[id, firstTry]] = Object.entries<object>(
          JSON.parse(syncMetaStore.get("transactionFirstTries")!),
        ) as [[string, object]]
        const at = Date.now()
        syncMetaStore.set("transactionFirstTries", JSON.stringify({ [id]: { ...firstTry, at } }))
        await start()
        expect(send).toHaveBeenCalledOnce()
      })
    })

    describe("the new name of a category", () => {
      const rename = (lastCategory = "Daily") =>
        subscriptionSyncService.renameCategory({
          lastCategory,
          newCategory: "Morning",
          view: Articles,
        })

      it("is not sent again if none has the old one any more", async () => {
        await loseAnswer(rename, [
          edited(21, "feed-1", { category: "Morning" }),
          edited(22, "feed-2", { category: "Morning" }),
          edited(23, "feed-1", { category: "World" }),
          // What is filed there since is not meant
          followed(24, "feed-3"),
        ])
        expect(send).not.toHaveBeenCalled()
        expect(getFollowed()["feed-1"]?.category).toBe("World")
        expect(getFollowed()["feed-2"]?.category).toBe("Morning")
        expect(getFollowed()["feed-3"]?.category).toBe("Daily")
      })

      it("is not sent again either if the others had left by themselves", async () => {
        subscriptionActions.upsertManyInSession([follow("feed-3")])
        await loseAnswer(rename, [
          edited(21, "feed-2", { view: Videos }),
          unfollowed(22, "feed-3"),
          edited(23, "feed-1", { category: "Morning" }),
        ])
        expect(send).not.toHaveBeenCalled()
        expect(getFollowed()["feed-2"]).toMatchObject({ view: Videos, category: "Daily" })
      })

      it("is sent again if another device has only filed one there", async () => {
        await loseAnswer(rename, [edited(21, "feed-1", { category: "Morning" })])
        expect(send).toHaveBeenCalledExactlyOnceWith({
          from: "Daily",
          to: "Morning",
          view: Articles,
        })
        expect(getFollowed()["feed-2"]?.category).toBe("Morning")
      })

      it("is sent again if all have left it for others", async () => {
        await loseAnswer(rename, [unfollowed(21, "feed-1"), unfollowed(22, "feed-2")])
        expect(send).toHaveBeenCalledOnce()
      })

      it("is sent only for the feeds of a website that the log does not have", async () => {
        const byWebsite = ["feed-4", "feed-5"].map((id) => follow(id, { category: null }))
        subscriptionActions.upsertManyInSession(byWebsite)
        const { feedActions } = await import("../modules/feed/store")
        feedActions.upsertManyInSession(
          byWebsite.map(
            ({ feedId }) =>
              ({ type: "feed", id: feedId, siteUrl: "https://blog.example.com/" }) as never,
          ),
        )
        await loseAnswer(
          () => rename("Example.com"),
          [edited(21, "feed-4", { category: "Morning" })],
        )
        expect(send).toHaveBeenCalledExactlyOnceWith({
          feedIdList: ["feed-5"],
          category: "Morning",
        })
        expect(getFollowed()["feed-4"]?.category).toBe("Morning")
        expect(getFollowed()["feed-5"]?.category).toBe("Morning")
      })
    })
  })

  it("asks again for the starred entries when another device changes a star", async () => {
    seedCursor(20)
    let id = 20
    const pull = async (action: "I" | "D", entryId: string) => {
      invalidateEntriesQueryMock.mockClear()
      const data =
        action === "I" ? { entryId, feedId: "feed-1", view: FeedViewType.Articles } : null
      deltaMock.mockResolvedValue(
        deltaResponse([
          createAction({ id: ++id, model: "collection", modelId: entryId, action, data }),
        ]),
      )
      await syncEngine.pull("manual")
      return invalidateEntriesQueryMock.mock.calls
    }

    expect(await pull("I", "entry1")).toEqual([[{ collection: true }]])
    expect(await pull("D", "entry1")).toEqual([[{ collection: true }]])

    // What this device did itself comes back in the log
    collectionActions.upsertManyInSession([
      { entryId: "entry2", feedId: "feed-1", view: FeedViewType.Articles, createdAt: null },
    ])
    expect(await pull("I", "entry2")).toEqual([])
    collectionActions.deleteInSession("entry2")
    expect(await pull("D", "entry2")).toEqual([])
  })

  it("marks feeds dirty and refreshes unread counts on new entries, paging through the delta", async () => {
    seedCursor(30)
    deltaMock
      .mockResolvedValueOnce(
        deltaResponse(
          [
            createAction({
              id: 31,
              model: "timeline",
              modelId: "feed-1",
              action: "N",
              data: {
                feedId: "feed-1",
                count: 3,
                latestPublishedAt: "2026-09-16T00:00:00.000Z",
                from: ["feed"],
              },
            }),
          ],
          { hasMore: true },
        ),
      )
      .mockResolvedValueOnce(deltaResponse([], { lastSyncId: 31 }))

    await syncEngine.pull("interval")

    expect(deltaMock).toHaveBeenCalledTimes(2)
    expect(deltaMock).toHaveBeenLastCalledWith({ lastSyncId: 31 })
    expect(setFeedUnreadDirtyMock).toHaveBeenCalledWith("feed-1")
    expect(readsGetMock).toHaveBeenCalledTimes(1)
    expect(invalidateEntriesQueryMock).not.toHaveBeenCalled()
  })

  it("moves unread counters by what read actions report, without a recount", async () => {
    seedCursor(70)
    unreadActions.upsertManyInSession([
      { id: "feed-1", count: 5 },
      { id: "feed-2", count: 2 },
      { id: "news", count: 1 },
    ])
    useEntryStore.setState((state) => ({
      ...state,
      data: { entry1: createEntry("entry1", "feed-1") },
      entryIdSet: new Set(["entry1"]),
    }))
    deltaMock.mockResolvedValue(
      deltaResponse([
        createAction({
          id: 71,
          data: {
            // entry9 was never loaded here: its feed is only known from `feeds`.
            entryIds: ["entry1", "entry9"],
            read: true,
            isInbox: false,
            feeds: { "feed-1": 1, "feed-2": 1 },
          },
        }),
        createAction({
          id: 72,
          data: { entryIds: ["entry9"], read: false, isInbox: false, feeds: { "feed-2": 1 } },
        }),
        createAction({
          id: 73,
          data: { entryIds: ["mail1"], read: true, isInbox: true, feeds: { news: 4 } },
        }),
      ]),
    )

    await syncEngine.pull("interval")

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useUnreadStore.getState().data).toMatchObject({
      "feed-1": 4,
      "feed-2": 2,
      // Never below zero, even when this client's counter had drifted.
      news: 0,
    })
    expect(readsGetMock).not.toHaveBeenCalled()
    expect(subscriptionsGetMock).not.toHaveBeenCalled()
    expect(unreadUpsertManyMock).toHaveBeenCalledWith([
      { id: "feed-1", count: 4 },
      { id: "feed-2", count: 1 },
    ])
  })

  it("adds new unread entries to the counters and only fetches the head of visible lists", async () => {
    seedCursor(80)
    unreadActions.upsertManyInSession([{ id: "feed-1", count: 1 }])
    useSubscriptionStore.setState((state) => ({
      ...state,
      data: {
        ...state.data,
        "feed-1": {
          feedId: "feed-1",
          type: "feed",
          view: FeedViewType.Videos,
          userId: "user-1",
        } as never,
      },
    }))
    const newEntries = (id: number, unread: number) =>
      createAction({
        id,
        model: "timeline",
        modelId: "feed-1",
        action: "N",
        createdAt: "2026-09-16T08:00:00.000Z",
        data: {
          feedId: "feed-1",
          count: 3,
          unread,
          latestPublishedAt: "2026-09-16T00:00:00.000Z",
          from: ["feed"],
        },
      })

    deltaMock.mockResolvedValueOnce(deltaResponse([newEntries(81, 2)]))
    await syncEngine.pull("interval")

    expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
    expect(setFeedUnreadDirtyMock).toHaveBeenCalledWith("feed-1")
    expect(readsGetMock).not.toHaveBeenCalled()
    // The user may be reading: a background pull leaves the lists alone.
    expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

    deltaMock.mockResolvedValueOnce(deltaResponse([newEntries(82, 0)]))
    await syncEngine.pull("resume")

    expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
    expect(refreshEntriesHeadMock).toHaveBeenCalledWith({
      views: expect.arrayContaining([FeedViewType.Videos, FeedViewType.All]),
      since: Date.parse("2026-09-16T08:00:00.000Z"),
    })
    expect(invalidateEntriesQueryMock).not.toHaveBeenCalled()
    expect(readsGetMock).not.toHaveBeenCalled()
  })

  it("counts anew after a start if the app was ended while it applied changes", async () => {
    seedCursor(80)
    unreadActions.upsertManyInSession([{ id: "feed-1", count: 1 }])
    const page = deltaResponse([
      createAction({
        id: 81,
        modelId: "feed-1",
        action: "N",
        data: { feedId: "feed-1", count: 2, unread: 2, from: ["feed"] },
      }),
    ])
    // What the database has once the counts are stored, but not the cursor
    let stored = new Map<string, string>()
    unreadUpsertManyMock.mockImplementationOnce(async () => {
      stored = new Map(syncMetaStore)
    })
    deltaMock.mockResolvedValueOnce(page)
    await syncEngine.pull("interval")
    expect(stored.get("lastSyncId")).toBe("80")

    // An ordinary start after that needs no recount
    const restart = async (database: Map<string, string>) => {
      syncEngine.clearInSession()
      transactionQueue.clearInSession()
      syncMetaStore.clear()
      for (const [key, value] of database) syncMetaStore.set(key, value)
      await syncEngine.pull("launch")
    }
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 81 }))
    await restart(new Map(syncMetaStore))
    expect(readsGetMock).not.toHaveBeenCalled()
    expect(useUnreadStore.getState().data["feed-1"]).toBe(3)

    // Ended in between, the same page comes again
    readsGetMock.mockResolvedValue({ data: { "feed-1": 3 } })
    deltaMock.mockResolvedValueOnce(page)
    await restart(stored)
    expect(readsGetMock).toHaveBeenCalledTimes(1)
    expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
  })

  it("writes the counters of consecutive new-entry actions once, in order with other actions", async () => {
    seedCursor(80)
    unreadActions.upsertManyInSession([
      { id: "feed-1", count: 1 },
      { id: "feed-2", count: 0 },
    ])
    useSubscriptionStore.setState((state) => ({
      ...state,
      data: {
        ...state.data,
        "feed-1": { feedId: "feed-1", type: "feed", view: FeedViewType.Articles } as never,
        "feed-2": { feedId: "feed-2", type: "feed", view: FeedViewType.Articles } as never,
      },
    }))
    const newEntries = (id: number, feedId: string, unread: number) =>
      createAction({
        id,
        model: "timeline",
        modelId: feedId,
        action: "N",
        createdAt: "2026-09-16T08:00:00.000Z",
        data: { feedId, count: unread, unread, latestPublishedAt: "", from: ["feed"] },
      })
    unreadUpsertManyMock.mockClear()

    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        newEntries(81, "feed-1", 2),
        newEntries(82, "feed-2", 3),
        newEntries(83, "feed-1", 4),
        // Unfollowing sets the count outright, so the increments before it are applied first
        createAction({ id: 84, model: "subscription", modelId: "feed-2", action: "D" }),
        newEntries(85, "feed-1", 1),
      ]),
    )
    await syncEngine.pull("interval")

    expect(useUnreadStore.getState().data["feed-1"]).toBe(8)
    expect(useUnreadStore.getState().data["feed-2"]).toBe(0)
    expect(setFeedUnreadDirtyMock).toHaveBeenCalledWith("feed-1")
    expect(setFeedUnreadDirtyMock).toHaveBeenCalledWith("feed-2")
    // One write for the first three actions, one for the delete and one for the last action
    expect(unreadUpsertManyMock).toHaveBeenCalledTimes(3)
  })

  describe("a change that cannot be stored", () => {
    const marked = (id: number, entryId: string) =>
      createAction({
        id,
        data: { entryIds: [entryId], read: true, isInbox: false, feeds: { "feed-1": 1 } },
      })
    /** As drizzle wraps what SQLite says. */
    const full = new Error("Failed query: update `entries` …", {
      cause: new Error("Error code 13: database or disk is full"),
    })
    const pull = async (...actions: SyncAction[]) => {
      deltaMock.mockResolvedValueOnce(deltaResponse(actions))
      await syncEngine.pull("interval")
    }
    const restart = async () => {
      syncEngine.clearInSession()
      transactionQueue.clearInSession()
      stateMock.mockClear()
      deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 90 }))
      await syncEngine.pull("launch")
    }
    /** Whether the next start loads everything anew, which is a lot for the server. */
    const isAllLoaded = () => stateMock.mock.calls.length > 0 && !deltaMock.mock.calls.length

    beforeEach(() => {
      seedCursor(80)
      stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 90 } })
      deltaMock.mockReset().mockResolvedValue(deltaResponse([], { lastSyncId: 80 }))
      readsGetMock.mockResolvedValue({ data: { "feed-1": 4 } })
      const store = syncMetaSetMock.getMockImplementation()!
      return () => void syncMetaSetMock.mockImplementation(store)
    })

    beforeEach(() => {
      useEntryStore.setState((state) => ({
        ...state,
        data: { entry1: createEntry("entry1", "feed-1"), entry2: createEntry("entry2", "feed-1") },
        entryIdSet: new Set(["entry1", "entry2"]),
      }))
    })

    it("has everything loaded with the next start if the storage was full, once", async () => {
      entryPatchManyMock.mockRejectedValueOnce(full)
      await pull(marked(81, "entry1"))
      expect(useUnreadStore.getState().data["feed-1"]).toBe(4)
      // There is room again, and what comes now is stored
      await pull(marked(82, "entry2"))
      await pull(marked(83, "entry2"))
      expect(syncMetaStore.has("lastSyncId")).toBe(false)
      expect(syncEngine.getLastSyncId()).toBe(83)

      deltaMock.mockClear()
      await restart()
      expect(isAllLoaded()).toBe(true)
      expect(syncMetaStore.get("lastSyncId")).toBe("90")
      await pull(marked(91, "entry2"))
      expect(syncMetaStore.get("lastSyncId")).toBe("91")
      await restart()
      expect(isAllLoaded()).toBe(false)
    })

    it("has the counts asked for if those of new entries could not be stored", async () => {
      unreadUpsertManyMock.mockRejectedValueOnce(full)
      const data = { feedId: "feed-1", count: 1, unread: 1, from: ["feed"] }
      await pull(createAction({ id: 81, modelId: "feed-1", action: "N", data }))
      expect(readsGetMock).toHaveBeenCalledTimes(1)
      expect(useUnreadStore.getState().data["feed-1"]).toBe(4)
    })

    it("goes for all that is followed as well, when everything is loaded", async () => {
      syncMetaStore.delete("lastSyncId")
      subscriptionUpsertManyMock.mockRejectedValueOnce(full)
      await syncEngine.pull("launch")
      expect(syncEngine.getLastSyncId()).toBe(90)
      expect(syncMetaStore.has("lastSyncId")).toBe(false)

      await restart()
      expect(syncMetaStore.get("lastSyncId")).toBe("90")
      expect(subscriptionsGetMock).toHaveBeenCalledTimes(2)
    })

    it("is no reason any more once everything was loaded for another one", async () => {
      entryPatchManyMock.mockRejectedValueOnce(full)
      await pull(marked(81, "entry1"))
      deltaMock.mockResolvedValueOnce(deltaResponse([], { reset: true }))
      await syncEngine.pull("interval")
      expect(syncMetaStore.get("lastSyncId")).toBe("90")
    })

    it("comes again by itself if the app is ended before there is room", async () => {
      entryPatchManyMock.mockRejectedValueOnce(full)
      const { SyncMetaService } = await import("@follow/database/services/sync-meta")
      vi.mocked(SyncMetaService.delete).mockRejectedValueOnce(full)
      await pull(marked(81, "entry1"))
      expect(syncMetaStore.get("lastSyncId")).toBe("80")
    })

    it.each([
      { name: "nothing went wrong", fail: () => {} },
      {
        name: "the database was busy",
        fail: () => entryPatchManyMock.mockRejectedValueOnce(new Error("database is locked")),
      },
      {
        name: "the phone was locked",
        fail: () => entryPatchManyMock.mockRejectedValueOnce(new Error("disk I/O error")),
      },
      {
        name: "a row could not be read",
        fail: () =>
          entryPatchManyMock.mockRejectedValueOnce(new TypeError("Cannot read properties of null")),
      },
      {
        name: "the cursor alone could not be stored",
        fail: () =>
          syncMetaSetMock.mockImplementation(async (key, value) => {
            if (key === "lastSyncId" && value === "81") throw full
            syncMetaStore.set(key, value)
          }),
      },
      { name: "the counts could not be asked for", fail: () => readsGetMock.mockRejectedValue(1) },
      {
        name: "the log could not be asked for",
        fail: () => deltaMock.mockRejectedValueOnce(new TypeError("Failed to fetch")),
      },
    ])("never has everything loaded again if $name", async ({ fail }) => {
      fail()
      await syncEngine.pull("interval").catch(() => {})
      await pull(marked(81, "entry1"))
      await pull(
        marked(82, "entry2"),
        createAction({ id: 83, model: "unknown" }),
        createAction({ id: 84, data: null }),
        createAction({ id: 85, model: "subscription", modelId: "feed-1", action: "I", data: {} }),
      )
      await pull(marked(86, "entry2"))
      expect(syncMetaStore.get("lastSyncId")).toBe("86")
      deltaMock.mockClear()
      await restart()
      expect(isAllLoaded()).toBe(false)
    })
  })

  describe("a recount that the change log asks for", () => {
    const offline = new TypeError("Failed to fetch")
    const followed = createAction({
      id: 81,
      model: "subscription",
      modelId: "feed-1",
      action: "I",
      data: {
        feedId: "feed-1",
        userId: "user-1",
        view: FeedViewType.Articles,
        feeds: { type: "feed", id: "feed-1", url: "https://example.com/feed.xml" },
      },
    })
    const getCount = () => useUnreadStore.getState().data["feed-1"]
    const restart = async () => {
      syncEngine.clearInSession()
      transactionQueue.clearInSession()
      unreadActions.upsertManyInSession([], { reset: true })
      await syncEngine.pull("launch")
    }

    beforeEach(() => {
      seedCursor(80)
      stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 81 } })
      deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 81 }))
      deltaMock.mockResolvedValueOnce(deltaResponse([followed]))
    })

    it("is made a minute later if it failed, not with every pull until then, and then no more", async () => {
      vi.useFakeTimers()
      try {
        readsGetMock.mockRejectedValueOnce(offline).mockResolvedValue({ data: { "feed-1": 20 } })
        await syncEngine.pull("interval")
        await vi.advanceTimersByTimeAsync(2000)
        await syncEngine.pull("ack")
        expect(readsGetMock).toHaveBeenCalledTimes(1)
        expect(getCount()).toBeUndefined()

        await vi.advanceTimersByTimeAsync(60_000)
        await syncEngine.pull("interval")
        expect(getCount()).toBe(20)
        await vi.advanceTimersByTimeAsync(60_000)
        await syncEngine.pull("interval")
        expect(readsGetMock).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it("is made as well if more changes could not be fetched, and nothing else is lost", async () => {
      vi.useFakeTimers()
      try {
        await syncEngine.pull("launch")
        invalidateEntriesQueryMock.mockClear()
        const arrived = createAction({
          id: 82,
          modelId: "feed-1",
          action: "N",
          data: { feedId: "feed-1", count: 1, unread: 1, from: ["feed"] },
        })
        deltaMock
          .mockReset()
          .mockResolvedValueOnce(
            deltaResponse([{ ...followed, id: 81 }, arrived], { hasMore: true }),
          )
          .mockRejectedValueOnce(offline)
          .mockResolvedValue(deltaResponse([], { lastSyncId: 82 }))
        readsGetMock.mockReset().mockResolvedValue({ data: { "feed-1": 20 } })
        await syncEngine.pull("interval").catch(() => {})
        expect(readsGetMock).not.toHaveBeenCalled()

        await syncEngine.pull("resume")
        expect(getCount()).toBe(20)
        expect(invalidateEntriesQueryMock).toHaveBeenCalledWith({
          views: expect.arrayContaining([FeedViewType.Articles]),
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it("is made after a start if the app was ended before it was answered", async () => {
      let answer!: (value: object) => void
      readsGetMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      const pulled = syncEngine.pull("interval")
      await vi.waitFor(() => expect(readsGetMock).toHaveBeenCalledTimes(1))
      const database = new Map(syncMetaStore)
      answer({ data: {} })
      await pulled

      for (const [key, value] of database) syncMetaStore.set(key, value)
      readsGetMock.mockResolvedValue({ data: { "feed-1": 20 } })
      await restart()
      expect(getCount()).toBe(20)
      await restart()
      expect(readsGetMock).toHaveBeenCalledTimes(2)
    })

    it("is made after a start if the app was ended while more changes were asked for", async () => {
      let answer!: (value: object) => void
      deltaMock
        .mockReset()
        .mockResolvedValueOnce(deltaResponse([followed], { hasMore: true }))
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
        .mockResolvedValue(deltaResponse([], { lastSyncId: 81 }))
      const pulled = syncEngine.pull("interval")
      await vi.waitFor(() => expect(deltaMock).toHaveBeenCalledTimes(2))
      const database = new Map(syncMetaStore)
      answer(deltaResponse([], { lastSyncId: 81 }))
      await pulled

      for (const [key, value] of database) syncMetaStore.set(key, value)
      readsGetMock.mockClear()
      await restart()
      expect(readsGetMock).toHaveBeenCalledTimes(1)
    })

    it("is not made again and again for a list whose count is wrong, once it has failed", async () => {
      readsGetMock.mockRejectedValue(offline)
      await syncEngine.pull("interval")
      await syncEngine.requestUnreadCalibration()
      expect(readsGetMock).toHaveBeenCalledTimes(1)
    })

    describe("while the server cannot count", () => {
      const MINUTE = 60_000
      /** Uses the app for so many minutes, and says in which of them it asked for the counts. */
      const use = async (minutes: number, inEach: () => Promise<unknown>) => {
        const asked: number[] = []
        for (let minute = 0; minute <= minutes; minute++) {
          readsGetMock.mockClear()
          await inEach()
          for (const _ of readsGetMock.mock.calls) asked.push(minute)
          await vi.advanceTimersByTimeAsync(MINUTE)
        }
        return asked
      }
      const EACH_TWICE_AS_LONG = [0, 1, 3, 7, 15, 31, 63, 123, 183]

      beforeEach(() => {
        vi.useFakeTimers()
        deltaMock.mockReset().mockResolvedValue(deltaResponse([], { lastSyncId: 80 }))
        readsGetMock.mockReset().mockRejectedValue(offline)
        return () => void vi.useRealTimers()
      })

      it("waits twice as long after each failure, an hour at most", async () => {
        seedCursor(80, 0)
        syncMetaStore.set("subscriptionsCalibratedAt", String(Date.now()))
        expect(await use(200, () => syncEngine.pull("interval"))).toEqual(EACH_TWICE_AS_LONG)
        expect(stateMock).toHaveBeenCalledTimes(EACH_TWICE_AS_LONG.length)
      })

      it("does so whatever asks for it: changes, lists whose count is wrong, and returns", async () => {
        let id = 80
        const asked = await use(200, async () => {
          id += 1
          deltaMock.mockResolvedValueOnce(deltaResponse([{ ...followed, id }]))
          await syncEngine.pull("resume")
          await syncEngine.requestUnreadCalibration()
        })
        expect(asked).toEqual(EACH_TWICE_AS_LONG)
      })

      it("does so as well if the app is started again and again", async () => {
        seedCursor(80, 0)
        expect(await use(60, restart)).toEqual([0, 1, 3, 7, 15, 31])
      })

      it("asks once a minute for whoever pulls a list down, as the server may be back", async () => {
        const refresh = () => syncEngine.requestUnreadCalibration({ isByHand: true })
        seedCursor(80, 0)
        await use(20, () => syncEngine.pull("interval"))
        readsGetMock.mockClear()
        await refresh()
        await refresh()
        expect(readsGetMock).toHaveBeenCalledTimes(1)

        await vi.advanceTimersByTimeAsync(MINUTE)
        readsGetMock.mockResolvedValue({ data: { "feed-1": 20 } })
        await refresh()
        expect(getCount()).toBe(20)
      })

      it("counts once it can, also what was asked for meanwhile, and starts over after that", async () => {
        deltaMock.mockResolvedValueOnce(deltaResponse([followed]))
        await use(10, () => syncEngine.pull("interval"))
        deltaMock.mockResolvedValueOnce(deltaResponse([{ ...followed, id: 82 }]))
        readsGetMock.mockResolvedValue({ data: { "feed-1": 20 } })
        const recover = () => syncEngine.pull("interval")
        expect(await use(30, recover)).toEqual([4])
        expect(getCount()).toBe(20)
        expect(syncMetaStore.has("unreadRecountFailures")).toBe(false)

        readsGetMock.mockRejectedValue(offline)
        deltaMock.mockResolvedValueOnce(deltaResponse([{ ...followed, id: 83 }]))
        expect(await use(5, recover)).toEqual([0, 1, 3])
      })

      it("does not ask again while it waits for the answer", async () => {
        let fail!: (error: unknown) => void
        readsGetMock.mockImplementation(() => new Promise((_, reject) => (fail = reject)))
        await syncEngine.pull("interval")
        await vi.advanceTimersByTimeAsync(2 * MINUTE)
        const first = syncEngine.requestUnreadCalibration()
        await vi.waitFor(() => expect(readsGetMock).toHaveBeenCalledTimes(1))
        await syncEngine.requestUnreadCalibration({ isByHand: true })
        expect(readsGetMock).toHaveBeenCalledTimes(1)
        fail(offline)
        await first
      })

      it("is not held up by a clock that was set back since", async () => {
        seedCursor(80, 0)
        await use(40, () => syncEngine.pull("interval"))
        vi.setSystemTime(Date.now() - 24 * 60 * MINUTE)
        expect(await use(0, () => syncEngine.pull("interval"))).toEqual([0])
      })
    })
  })

  it("loads all that is followed again after the next start if that failed", async () => {
    seedCursor(90, Date.now() - 25 * 60 * 60 * 1000)
    deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 90 }))
    subscriptionsGetMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await syncEngine.pull("interval")
    await syncEngine.pull("interval")
    expect(subscriptionsGetMock).toHaveBeenCalledTimes(1)

    for (const _ of [1, 2]) {
      syncEngine.clearInSession()
      await syncEngine.pull("launch")
      expect(subscriptionsGetMock).toHaveBeenCalledTimes(2)
    }
  })

  it("takes full snapshots again only when a calibration is due", async () => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000
    seedCursor(90, twoHoursAgo)
    readsGetMock.mockResolvedValue({ data: { "feed-1": 7 } })
    deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 90 }))

    await syncEngine.pull("interval")

    // Unread entries age out of the retention window without an action: recount hourly.
    expect(readsGetMock).toHaveBeenCalledTimes(1)
    expect(useUnreadStore.getState().data["feed-1"]).toBe(7)
    // Feed metadata is refreshed daily, so two hours are not enough.
    expect(subscriptionsGetMock).not.toHaveBeenCalled()
    expect(Number(syncMetaStore.get("unreadCalibratedAt"))).toBeGreaterThan(twoHoursAgo)

    await syncEngine.pull("interval")
    expect(readsGetMock).toHaveBeenCalledTimes(1)

    seedCursor(90, Date.now() - 25 * 60 * 60 * 1000)
    syncEngine.clearInSession()
    await syncEngine.pull("interval")
    expect(readsGetMock).toHaveBeenCalledTimes(2)
    expect(subscriptionsGetMock).toHaveBeenCalledTimes(1)
  })

  it("does not add new-entry hints a recount already counted, even when they arrive later", async () => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000
    seedCursor(200, twoHoursAgo)
    // The crawler logged four new entries at 201, but this poll is still answered from a
    // head published before that, so the hint is not delivered yet.
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 200 }))
    // The recount that follows already sees the four entries.
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 201 } })
    readsGetMock.mockResolvedValue({ data: { "feed-1": 4 } })

    await syncEngine.pull("interval")

    expect(useUnreadStore.getState().data["feed-1"]).toBe(4)
    expect(syncMetaStore.get("unreadSnapshotSyncId")).toBe("201")

    // The user reads one of them; the next poll delivers the hint and the flip together.
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({
          id: 201,
          action: "N",
          modelId: "feed-1",
          data: {
            feedId: "feed-1",
            count: 4,
            unread: 4,
            latestPublishedAt: "2026-09-18T14:31:00.000Z",
            from: ["feed"],
          },
        }),
        createAction({
          id: 202,
          data: { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": 1 } },
        }),
      ]),
    )
    await syncEngine.pull("interval")

    // Four minus one, not four plus four minus one.
    expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
    expect(setFeedUnreadDirtyMock).toHaveBeenCalledWith("feed-1")
  })

  describe("a count that takes long to arrive", () => {
    const counts = (count: number, lastSyncId: number) => ({
      data: { "feed-1": count },
      lastSyncId,
    })
    const readRow = (id: number) =>
      createAction({
        id,
        data: { entryIds: [`entry${id}`], read: true, isInbox: false, feeds: { "feed-1": 1 } },
      })
    let answer!: (value: object) => void

    beforeEach(async () => {
      seedCursor(20)
      deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 20 }))
      await syncEngine.pull("interval")
      unreadActions.upsertManyInSession([{ id: "feed-1", count: 5 }])
      readsGetMock.mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve
        }),
      )
    })

    it("does not bring back what the log took off meanwhile", async () => {
      readsGetMock.mockResolvedValue(counts(3, 22))
      const recount = unreadSyncService.resetFromRemote()
      deltaMock.mockResolvedValueOnce(deltaResponse([readRow(21)]))
      await syncEngine.pull("interval")
      expect(useUnreadStore.getState().data["feed-1"]).toBe(4)

      answer(counts(5, 20))
      await recount
      // It was asked for again, as it was older than what is here
      expect(readsGetMock).toHaveBeenCalledTimes(2)
      expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
    })

    it("is left out when it is older again", async () => {
      readsGetMock.mockResolvedValue(counts(5, 20))
      const recount = unreadSyncService.resetFromRemote()
      deltaMock.mockResolvedValueOnce(deltaResponse([readRow(21)]))
      await syncEngine.pull("interval")

      answer(counts(5, 20))
      await recount
      expect(readsGetMock).toHaveBeenCalledTimes(2)
      expect(useUnreadStore.getState().data["feed-1"]).toBe(4)
    })

    it("waits until the changes are applied that are being applied", async () => {
      let store!: () => void
      entryPatchManyMock.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          store = resolve
        }),
      )
      readsGetMock.mockResolvedValue(counts(3, 22))
      const recount = unreadSyncService.resetFromRemote()
      deltaMock.mockResolvedValueOnce(deltaResponse([readRow(21)]))
      const pull = syncEngine.pull("interval")
      await vi.waitFor(() => expect(entryPatchManyMock).toHaveBeenCalledTimes(1))

      // The log is at 21 already, but its count has not been taken off yet
      answer(counts(5, 20))
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
      store()
      await Promise.all([pull, recount])
      expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
    })
  })

  it("takes the counts of a server that has deleted the rows which were applied here", async () => {
    const daysAgo = Date.now() - 4 * 24 * 60 * 60 * 1000
    seedCursor(300, daysAgo)
    unreadActions.upsertManyInSession([{ id: "feed-1", count: 2 }])
    // New entries are only kept in the log for three days, so the last id is a lower one now
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 250 } })
    readsGetMock.mockResolvedValue({ data: { "feed-1": 30 }, lastSyncId: 250 })
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 300 }))
    await syncEngine.pull("launch")
    expect(useUnreadStore.getState().data["feed-1"]).toBe(30)

    const data = { feedId: "feed-1", count: 2, unread: 2, latestPublishedAt: null, from: ["feed"] }
    deltaMock.mockResolvedValueOnce(
      deltaResponse([createAction({ id: 900, action: "N", modelId: "feed-1", data })]),
    )
    await syncEngine.pull("interval")
    expect(useUnreadStore.getState().data["feed-1"]).toBe(32)
  })

  it("takes the snapshot id from the recount answer and keeps it across restarts", async () => {
    seedCursor(300, Date.now() - 2 * 60 * 60 * 1000)
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 300 }))
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 301 } })
    // The server names the id its counts reflect; it beats the state read before.
    readsGetMock.mockResolvedValue({ data: { "feed-1": 2 }, lastSyncId: 305 })

    await syncEngine.pull("interval")
    expect(syncMetaStore.get("unreadSnapshotSyncId")).toBe("305")

    // A restart loads the id again: 305 is inside the snapshot, 306 is not.
    syncEngine.clearInSession()
    seedCursor(300)
    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({
          id: 305,
          action: "N",
          modelId: "feed-1",
          data: {
            feedId: "feed-1",
            count: 2,
            unread: 2,
            latestPublishedAt: "2026-09-18T00:00:00.000Z",
            from: ["feed"],
          },
        }),
        createAction({
          id: 306,
          action: "N",
          modelId: "feed-1",
          data: {
            feedId: "feed-1",
            count: 1,
            unread: 1,
            latestPublishedAt: "2026-09-18T00:00:00.000Z",
            from: ["feed"],
          },
        }),
      ]),
    )
    await syncEngine.pull("interval")

    expect(useUnreadStore.getState().data["feed-1"]).toBe(3)
    expect(readsGetMock).toHaveBeenCalledTimes(1)
  })

  it("still flips read state and settles transactions for actions inside the snapshot", async () => {
    seedCursor(400, Date.now() - 2 * 60 * 60 * 1000)
    useEntryStore.setState((state) => ({
      ...state,
      data: { entry1: createEntry("entry1", "feed-1") },
      entryIdSet: new Set(["entry1"]),
    }))
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 400 }))
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 400 } })
    // Another device read entry1 at 401, and the recount already reflects that.
    readsGetMock.mockResolvedValue({ data: { "feed-1": 1 }, lastSyncId: 401 })
    await syncEngine.pull("interval")
    expect(useUnreadStore.getState().data["feed-1"]).toBe(1)

    deltaMock.mockResolvedValueOnce(
      deltaResponse([
        createAction({
          id: 401,
          data: { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": 1 } },
        }),
      ]),
    )
    await syncEngine.pull("interval")

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(entryPatchManyMock).toHaveBeenCalledWith({ entry: { read: true }, entryIds: ["entry1"] })
    // The counter was not moved twice.
    expect(useUnreadStore.getState().data["feed-1"]).toBe(1)
  })

  it("lets callers rely on the local snapshot once a cursor exists", async () => {
    seedCursor(100)
    deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 100 }))

    expect(await syncEngine.ensureSynced()).toBe(true)
    // A second caller right after shares the pull that just finished.
    expect(await syncEngine.ensureSynced()).toBe(true)

    expect(deltaMock).toHaveBeenCalledTimes(1)
    expect(subscriptionsGetMock).not.toHaveBeenCalled()
    expect(readsGetMock).not.toHaveBeenCalled()
  })

  it("keeps answering from the local snapshot when a pull fails, and declines without sync endpoints", async () => {
    seedCursor(110)
    deltaMock.mockRejectedValueOnce(new Error("offline"))
    expect(await syncEngine.ensureSynced()).toBe(true)

    syncEngine.clearInSession()
    syncMetaStore.clear()
    stateMock.mockRejectedValue(new FollowAPIError("not found", 404))
    expect(await syncEngine.ensureSynced()).toBe(false)
    expect(await syncEngine.catchUp(0)).toBe(false)
  })

  it("says whether it could catch up with the change log", async () => {
    seedCursor(20)
    deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 20 }))
    await syncEngine.pull("interval")
    expect(await syncEngine.catchUp(0)).toBe(true)

    deltaMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    expect(await syncEngine.catchUp(0)).toBe(false)
    expect(await syncEngine.catchUp(0)).toBe(true)
  })

  it("does not blame a change for errors that the change log brings as well", async () => {
    seedCursor(20)
    const forgetServerErrors = vi.spyOn(transactionQueue, "forgetServerErrors")
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 20 }))
    await syncEngine.pull("interval")
    expect(forgetServerErrors).not.toHaveBeenCalled()

    deltaMock.mockRejectedValueOnce(new FollowAPIError("Internal error", 500))
    await syncEngine.pull("interval")
    expect(forgetServerErrors).toHaveBeenCalledTimes(1)
    forgetServerErrors.mockRestore()
  })

  it("drops the prediction of a local mark once the change log reports the real effect", async () => {
    seedCursor(120)
    deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 120 }))
    await syncEngine.pull("interval")

    unreadActions.upsertManyInSession([{ id: "feed-1", count: 5 }])
    useEntryStore.setState((state) => ({
      ...state,
      data: { entry1: createEntry("entry1", "feed-1") },
      entryIdSet: new Set(["entry1"]),
    }))
    // Another device had marked the entry already, so the server flips nothing and answers
    // with the id of that device's action.
    apiContext.provide({
      subscriptions: { get: subscriptionsGetMock },
      reads: { get: readsGetMock, markAsRead: vi.fn(async () => ({ code: 0, lastSyncId: 121 })) },
    } as unknown as FollowAPI)

    await unreadSyncService.markEntriesAsRead(["entry1"])
    expect(useUnreadStore.getState().data["feed-1"]).toBe(4)
    await transactionQueue.flush()
    // Acknowledged, but the change log has not been read up to 121 yet.
    expect(useUnreadStore.getState().data["feed-1"]).toBe(4)

    deltaMock.mockResolvedValue(
      deltaResponse([
        createAction({
          id: 121,
          data: { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": 1 } },
        }),
      ]),
    )
    await syncEngine.pull("ack")

    // One flip in total, not the other device's plus this client's prediction.
    expect(useUnreadStore.getState().data["feed-1"]).toBe(4)
    expect(unreadUpsertManyMock).toHaveBeenLastCalledWith([{ id: "feed-1", count: 4 }])
    expect(readsGetMock).not.toHaveBeenCalled()
  })

  it("counts a mark acknowledged while the first bootstrap loads its snapshots once", async () => {
    // A fresh profile replays a mark from its outbox while the engine has no cursor yet.
    unreadActions.upsertManyInSession([{ id: "feed-1", count: 19 }], { reset: true })
    useEntryStore.setState((state) => ({
      ...state,
      data: { entry1: createEntry("entry1", "feed-1") },
      entryIdSet: new Set(["entry1"]),
    }))
    apiContext.provide({
      subscriptions: { get: subscriptionsGetMock },
      reads: {
        get: readsGetMock,
        markAsRead: vi.fn(async () => ({ code: 0, lastSyncId: 463 })),
      },
    } as unknown as FollowAPI)
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 457 } })
    // The snapshot is read before the server applied the mark.
    readsGetMock.mockResolvedValue({ data: { "feed-1": 19 }, lastSyncId: 457 })
    let releaseModels: () => void = () => {}
    const unregister = registerSyncModel("widget", {
      bootstrap: () =>
        new Promise<void>((resolve) => {
          releaseModels = resolve
        }),
      apply: vi.fn(),
    })

    const bootstrap = syncEngine.pull("launch")
    await vi.waitFor(() => expect(readsGetMock).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await transactionQueue.flush()
    expect(useUnreadStore.getState().data["feed-1"]).toBe(18)

    releaseModels()
    await bootstrap
    deltaMock.mockResolvedValue(
      deltaResponse([
        createAction({
          id: 463,
          data: { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": 1 } },
        }),
      ]),
    )
    await syncEngine.pull("ack")

    // The server's count: the change log's flip, not that plus the prediction.
    expect(useUnreadStore.getState().data["feed-1"]).toBe(18)
    expect(unreadUpsertManyMock).toHaveBeenLastCalledWith([{ id: "feed-1", count: 18 }])
    unregister()
  })

  it("does not count a mark again on top of a first snapshot that already contains it", async () => {
    // A fresh profile replays a mark from its outbox while the engine has no cursor yet.
    unreadActions.upsertManyInSession([{ id: "feed-1", count: 19 }], { reset: true })
    useEntryStore.setState((state) => ({
      ...state,
      data: { entry1: createEntry("entry1", "feed-1") },
      entryIdSet: new Set(["entry1"]),
    }))
    apiContext.provide({
      subscriptions: { get: subscriptionsGetMock },
      reads: {
        get: readsGetMock,
        markAsRead: vi.fn(async () => ({ code: 0, lastSyncId: 463 })),
      },
    } as unknown as FollowAPI)
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 457 } })
    let releaseSubscriptions: () => void = () => {}
    subscriptionsGetMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSubscriptions = () => resolve({ data: [] })
        }),
    )
    // The server applied the mark before it counted the unread entries.
    readsGetMock.mockResolvedValue({ data: { "feed-1": 18 }, lastSyncId: 465 })

    const bootstrap = syncEngine.pull("launch")
    await vi.waitFor(() => expect(subscriptionsGetMock).toHaveBeenCalledTimes(1))

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await transactionQueue.flush()
    expect(useUnreadStore.getState().data["feed-1"]).toBe(18)

    releaseSubscriptions()
    await bootstrap
    // The snapshot holds the mark already, so the count is the server's at once.
    expect(useUnreadStore.getState().data["feed-1"]).toBe(18)

    deltaMock.mockResolvedValue(
      deltaResponse([
        createAction({
          id: 463,
          data: { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": 1 } },
        }),
      ]),
    )
    await syncEngine.pull("ack")

    expect(useUnreadStore.getState().data["feed-1"]).toBe(18)
  })

  it("bootstraps a registered model once and hands it its actions", async () => {
    seedCursor(130)
    const bootstrap = vi.fn(async () => {})
    const apply = vi.fn()
    const unregister = registerSyncModel("widget", { bootstrap, apply })

    const widgetAction = createAction({ id: 131, model: "widget", modelId: "w1", data: { n: 1 } })
    deltaMock.mockResolvedValueOnce(deltaResponse([widgetAction]))
    await syncEngine.pull("interval")

    expect(apply).toHaveBeenCalledWith(widgetAction)
    // The account had a cursor but never loaded this model: it is loaded in full once.
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(syncMetaStore.get("bootstrapped:widget")).toBe("1")

    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 131 }))
    await syncEngine.pull("interval")
    expect(bootstrap).toHaveBeenCalledTimes(1)

    unregister()
  })

  it("loads a model in full again after its actions went by without a handler", async () => {
    seedCursor(140)
    syncMetaStore.set("bootstrapped:widget", "1")

    deltaMock.mockResolvedValueOnce(
      deltaResponse([createAction({ id: 141, model: "widget", modelId: "w1" })]),
    )
    await syncEngine.pull("interval")
    expect(syncMetaStore.has("bootstrapped:widget")).toBe(false)

    const bootstrap = vi.fn(async () => {})
    const unregister = registerSyncModel("widget", { bootstrap, apply: vi.fn() })
    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 141 }))
    await syncEngine.pull("interval")

    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(syncMetaStore.get("bootstrapped:widget")).toBe("1")
    unregister()
  })

  it("loads a model again that the app has lost", async () => {
    const bootstrap = vi.fn(async () => {})
    const stop = registerSyncModel("lost", { bootstrap, apply: () => {} })
    seedCursor(10)
    deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 10 }))
    await syncEngine.pull("interval")
    await syncEngine.pull("interval")
    expect(bootstrap).toHaveBeenCalledTimes(1)

    await syncEngine.reloadModel("lost")
    await syncEngine.pull("interval")
    expect(bootstrap).toHaveBeenCalledTimes(2)
    stop()
  })

  it("loads registered models during the first bootstrap and retries a failed one", async () => {
    const bootstrap = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue()
    const unregister = registerSyncModel("widget", { bootstrap, apply: vi.fn() })
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 7 } })

    await syncEngine.pull("launch")
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(syncMetaStore.has("bootstrapped:widget")).toBe(false)
    expect(syncEngine.getLastSyncId()).toBe(7)

    deltaMock.mockResolvedValueOnce(deltaResponse([], { lastSyncId: 7 }))
    await syncEngine.pull("interval")
    expect(bootstrap).toHaveBeenCalledTimes(2)
    expect(syncMetaStore.get("bootstrapped:widget")).toBe("1")
    unregister()
  })

  describe("after somebody has set the clock of the device back", () => {
    const HOUR = 60 * 60_000
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
      seedCursor(150)
      deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 150 }))
      await syncEngine.pull("interval")
      deltaMock.mockClear()
      return () => {
        vi.useRealTimers()
      }
    })
    const setClock = (by: number) => vi.setSystemTime(Date.now() + by)

    it.each([
      { name: "on a return", ask: () => syncEngine.resume() },
      { name: "for who needs them", ask: () => void syncEngine.ensureSynced() },
    ])("asks for changes $name, although it was just done by the clock", async ({ ask }) => {
      setClock(-24 * HOUR)
      ask()
      await vi.waitFor(() => expect(deltaMock).toHaveBeenCalledTimes(1))
    })

    it("counts what is unread once, instead of when the clock has caught up", async () => {
      readsGetMock.mockClear()
      setClock(-24 * HOUR)
      await syncEngine.pull("interval")
      expect(readsGetMock).toHaveBeenCalledTimes(1)
      await syncEngine.pull("interval")
      expect(readsGetMock).toHaveBeenCalledTimes(1)
    })

    it("has the lists asked for that may lack entries which the server did not log", async () => {
      setClock(-24 * HOUR)
      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith({})
      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(1)
    })

    it("goes by that of the server, if its answers name the time", async () => {
      let answer!: (ctx: { response: Response }) => Response
      trackServerTime({ addResponseInterceptor: (interceptor) => (answer = interceptor) })
      let serverTime = Date.now()
      deltaMock.mockImplementation(async () => {
        const date = new Date(serverTime).toUTCString()
        answer({ response: new Response(null, { headers: { date } }) })
        return deltaResponse([], { lastSyncId: 150 })
      })
      const comeBackAfter = async (time: number, clockMovesBy: number) => {
        serverTime += time
        setClock(clockMovesBy)
        await syncEngine.pull("resume")
      }
      await syncEngine.pull("resume")
      await comeBackAfter(HOUR / 2, -24 * HOUR)
      await comeBackAfter(HOUR / 2, 24 * HOUR)
      expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

      await comeBackAfter(1.5 * HOUR, HOUR / 2)
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith({})
    })
  })

  describe("new entries for the lists on the screen", () => {
    const newEntries = (id: number, createdAt = "2026-09-18T09:00:00.000Z") =>
      createAction({
        id,
        model: "timeline",
        modelId: "feed-1",
        action: "N",
        createdAt,
        data: {
          feedId: "feed-1",
          count: 1,
          unread: 1,
          latestPublishedAt: createdAt,
          from: ["feed"],
        },
      })
    const refreshOfArticles = {
      views: expect.arrayContaining([FeedViewType.Articles, FeedViewType.All]),
      since: Date.parse("2026-09-18T09:00:00.000Z"),
    }
    /** What the log has from now on: these rows once, and then nothing. */
    const log = (...actions: SyncAction[]) =>
      deltaMock.mockResolvedValueOnce(deltaResponse(actions))

    beforeEach(() => {
      seedCursor(150)
      deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 150 }))
      useSubscriptionStore.setState((state) => ({
        ...state,
        data: {
          ...state.data,
          "feed-1": {
            feedId: "feed-1",
            type: "feed",
            view: FeedViewType.Articles,
            userId: "user-1",
          } as never,
        },
      }))
    })

    it("are asked for on the next return if they arrived while reading", async () => {
      log(newEntries(151))
      await syncEngine.pull("interval")
      expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

      // Nothing new in the log, but the entries from before are still owed to the lists.
      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith(refreshOfArticles)

      syncEngine.clearInSession()
      seedCursor(151)
      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(1)
    })

    it.each([
      {
        name: "a wrong count or a page that is opened",
        ask: () => syncEngine.ensureSynced(),
      },
      { name: "a change that the server made", ask: () => syncEngine.catchUp(0) },
    ])("wait for the next return if $name has the app ask for changes", async ({ ask }) => {
      await syncEngine.pull("interval")
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000)
      log(newEntries(151))
      expect(await ask()).toBe(true)
      now.mockRestore()
      expect(useUnreadStore.getState().data["feed-1"]).toBe(1)
      expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith(refreshOfArticles)
    })

    describe("that the server did not log, as nobody asked for changes", () => {
      const HOUR = 60 * 60_000
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
        return () => {
          vi.useRealTimers()
        }
      })
      const passTime = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds)
      const unreachable = () => deltaMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))

      it("are asked for in all lists on a return after more than an hour", async () => {
        await syncEngine.pull("interval")
        passTime(50 * 60_000)
        await syncEngine.pull("resume")
        expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

        // The requests of this time got no answer
        for (let i = 0; i < 3; i++) {
          passTime(HOUR)
          unreachable()
          await syncEngine.pull("interval")
        }
        await syncEngine.pull("resume")
        expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith({})

        await syncEngine.pull("resume")
        expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(1)
      })

      it("wait for the next return if the app asks by itself after that time", async () => {
        await syncEngine.pull("interval")
        passTime(2 * HOUR)
        // As in the background
        await syncEngine.pull("interval")
        expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

        passTime(60_000)
        await syncEngine.pull("resume")
        expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith({})
      })

      it("are not asked for at a start, which loads the lists by itself", async () => {
        await syncEngine.pull("launch")
        expect(refreshEntriesHeadMock).not.toHaveBeenCalled()
      })
    })

    it("are asked for once more on the next return if that failed", async () => {
      log(newEntries(151))
      refreshEntriesHeadMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(1)

      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(2)
      expect(refreshEntriesHeadMock).toHaveBeenLastCalledWith(refreshOfArticles)
      await syncEngine.pull("resume")
      expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(2)
    })

    it("are asked for on a return right after the app asked for changes", async () => {
      log(newEntries(151))
      await syncEngine.pull("interval")

      // A return brings more than one event
      syncEngine.resume()
      syncEngine.resume()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith(refreshOfArticles)
      expect(deltaMock).toHaveBeenCalledTimes(1)
    })

    /** Comes back while the app asks for changes, which ends as it is told then. */
    const comeBackMeanwhile = async (
      end: () => ReturnType<typeof deltaResponse>,
      come: () => void = () => {
        // A return brings more than one event
        syncEngine.resume()
        syncEngine.resume()
      },
    ) => {
      let answer: () => void = () => {}
      deltaMock.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => (answer = resolve))
        return end()
      })
      void syncEngine.pull("interval")
      await vi.waitFor(() => expect(deltaMock).toHaveBeenCalled())
      come()
      answer()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const cutOff = () => {
      throw new TypeError("Failed to fetch")
    }

    it.each([
      { name: "a return", come: undefined },
      { name: "a start", come: () => void syncEngine.pull("launch") },
    ])("are asked for on $name while the app asks for changes", async ({ come }) => {
      await comeBackMeanwhile(() => deltaResponse([newEntries(151)]), come)
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith(refreshOfArticles)
      expect(deltaMock).toHaveBeenCalledTimes(1)
    })

    it("are asked for on a return whose request was cut off in the background", async () => {
      // It asks once more at once
      const more = vi.fn(async () => deltaResponse([newEntries(151)]))
      await comeBackMeanwhile(() => {
        deltaMock.mockImplementationOnce(more)
        return cutOff()
      })
      expect(more).toHaveBeenCalledTimes(1)
      expect(deltaMock).toHaveBeenCalledTimes(2)
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith(refreshOfArticles)
    })

    it("are asked for with the next answer if the return got none", async () => {
      await comeBackMeanwhile(() => {
        deltaMock.mockImplementationOnce(async () => cutOff())
        return cutOff()
      })
      expect(deltaMock).toHaveBeenCalledTimes(2)
      expect(refreshEntriesHeadMock).not.toHaveBeenCalled()

      log(newEntries(151))
      await syncEngine.pull("interval")
      await vi.waitFor(() => expect(refreshEntriesHeadMock).toHaveBeenCalled())
      expect(refreshEntriesHeadMock).toHaveBeenCalledExactlyOnceWith(refreshOfArticles)

      // The return is over then
      log(newEntries(152))
      await syncEngine.pull("interval")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(refreshEntriesHeadMock).toHaveBeenCalledTimes(1)
    })
  })

  it("bootstraps again when the server asks for a reset", async () => {
    seedCursor(5)
    deltaMock.mockResolvedValue(deltaResponse([], { reset: true, lastSyncId: 5 }))
    stateMock.mockResolvedValue({ code: 0, data: { lastSyncId: 99 } })

    await syncEngine.pull("interval")

    expect(stateMock).toHaveBeenCalledTimes(1)
    expect(subscriptionsGetMock).toHaveBeenCalledTimes(1)
    expect(syncEngine.getLastSyncId()).toBe(99)
  })

  it("falls back to the full refetch behaviour when the server has no sync endpoints", async () => {
    stateMock.mockRejectedValue(new FollowAPIError("not found", 404))

    await syncEngine.pull("launch")
    await syncEngine.pull("interval")

    expect(stateMock).toHaveBeenCalledTimes(1)
    expect(syncEngine.isAvailable()).toBe(false)
    expect(isSyncEngineActive()).toBe(false)
    expect(subscriptionsGetMock).not.toHaveBeenCalled()
  })

  // The last of them, as the time of the server is known from here on
  describe("everything that is marked as read without a connection", () => {
    const HOUR = 60 * 60_000
    const TAP = Date.parse("2026-12-28T10:00:00.000Z")
    const mail = { ...createEntry("mail1", ""), feedId: null, inboxHandle: "inbox-1" }
    const markAll = vi.fn()
    let clock: typeof import("./server-clock")
    /** An answer names what time it is at the server. The clock of the device is an hour ahead. */
    const answer = (ahead = HOUR) => {
      clock.trackServerTime({
        addResponseInterceptor: (interceptor) => {
          const date = new Date(Date.now() - ahead).toUTCString()
          interceptor({ response: new Response(null, { headers: { date } }) })
        },
      })
    }
    const getCount = () => useUnreadStore.getState().data["feed-1"]
    const arrive = (id: number) =>
      createAction({
        id,
        modelId: "feed-1",
        action: "N",
        data: { feedId: "feed-1", count: 1, unread: 1, from: ["feed"] },
      })
    const marked = (id: number, count: number) =>
      createAction({
        id,
        data: { entryIds: ["entry1"], read: true, isInbox: false, feeds: { "feed-1": count } },
      })

    beforeEach(async () => {
      vi.useFakeTimers({ now: TAP + HOUR })
      clock = await import("./server-clock")
      answer()
      seedCursor(20)
      useEntryStore.setState((state) => ({
        ...state,
        data: { entry1: createEntry("entry1", "feed-1"), mail1: mail },
        entryIdSet: new Set(["entry1", "mail1"]),
      }))
      apiContext.provide({
        subscriptions: { get: subscriptionsGetMock },
        reads: { get: readsGetMock, markAllAsRead: markAll, markAsRead: markAll },
      } as never)
      markAll.mockReset().mockRejectedValue(new TypeError("Failed to fetch"))
      deltaMock.mockResolvedValue(deltaResponse([], { lastSyncId: 20 }))
      await syncEngine.pull("interval")
      unreadActions.upsertManyInSession([{ id: "feed-1", count: 5 }])
      return () => {
        transactionQueue.clearInSession()
        vi.useRealTimers()
      }
    })

    it("is read up to the tap, however late the request comes, and with every try", async () => {
      await unreadSyncService.markFeedAsRead("feed-1")
      expect(getCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      answer()
      await vi.advanceTimersByTimeAsync(10 * 60_000)

      const bodies = markAll.mock.calls.map(([body]) => body)
      expect(bodies.length).toBeGreaterThan(5)
      for (const body of bodies) {
        expect(body).toMatchObject({ feedIdList: ["feed-1"], insertedBefore: TAP })
      }
    })

    it("is read up to the tap also if somebody sets the clock of the device since", async () => {
      await unreadSyncService.markFeedAsRead("feed-1")
      markAll.mockClear()
      vi.setSystemTime(Date.now() - 24 * HOUR)
      await vi.advanceTimersByTimeAsync(5000)
      expect(markAll).toHaveBeenCalled()
      for (const [body] of markAll.mock.calls) expect(body).toMatchObject({ insertedBefore: TAP })
    })

    it("is read up to the tap also if that clock was set forward right before it", async () => {
      vi.setSystemTime(Date.now() + 2 * HOUR)
      await unreadSyncService.markFeedAsRead("feed-1")
      await vi.advanceTimersByTimeAsync(1000)
      markAll.mockClear()
      clock.trackServerTime({
        addResponseInterceptor: (interceptor) => {
          const date = new Date(TAP + 1000).toUTCString()
          interceptor({ response: new Response(null, { headers: { date } }) })
        },
      })
      await vi.advanceTimersByTimeAsync(5000)
      expect(markAll).toHaveBeenCalled()
      for (const [body] of markAll.mock.calls) expect(body).toMatchObject({ insertedBefore: TAP })
    })

    it("does not count what came after it as read, on the screen or in the database", async () => {
      await unreadSyncService.markFeedAsRead("feed-1")
      await vi.advanceTimersByTimeAsync(1000)
      markAll.mockResolvedValue({ code: 0, data: { read: { "feed-1": 5 } }, lastSyncId: 22 })
      readsGetMock.mockResolvedValue({ data: { "feed-1": 1 }, lastSyncId: 22 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(entryPatchManyMock).toHaveBeenLastCalledWith({
        feedIds: ["feed-1"],
        entry: { read: true },
        time: { insertedBefore: TAP },
      })

      deltaMock.mockResolvedValueOnce(deltaResponse([arrive(21), marked(22, 5)]))
      await syncEngine.pull("interval")
      expect(getCount()).toBe(1)
      // It is counted once more, as nobody can tell whether that is what came or was wrong before
      expect(readsGetMock).toHaveBeenCalledTimes(1)
    })

    it("does not cover what was marked as unread elsewhere since, when the log is faster", async () => {
      let answerMark!: (value: object) => void
      markAll.mockImplementationOnce(() => new Promise((resolve) => (answerMark = resolve)))
      await unreadSyncService.markFeedAsRead("feed-1")
      await vi.advanceTimersByTimeAsync(1000)
      const unread = createAction({
        id: 22,
        data: { entryIds: ["entry9"], read: false, isInbox: false, feeds: { "feed-1": 1 } },
      })
      deltaMock.mockResolvedValueOnce(deltaResponse([marked(21, 5), unread]))
      await syncEngine.pull("interval")
      entryPatchManyMock.mockClear()
      answerMark({ code: 0, data: { read: { "feed-1": 5 } }, lastSyncId: 21 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(transactionQueue.getPendingCount()).toBe(0)
      expect(entryPatchManyMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ feedIds: ["feed-1"] }),
      )
    })

    it("needs no recount if nothing is left", async () => {
      markAll.mockResolvedValue({ code: 0, data: { read: { "feed-1": 5 } }, lastSyncId: 21 })
      await unreadSyncService.markFeedAsRead("feed-1")
      await vi.advanceTimersByTimeAsync(1000)
      deltaMock.mockResolvedValueOnce(deltaResponse([marked(21, 5)]))
      await syncEngine.pull("interval")
      expect(getCount()).toBe(0)
      expect(readsGetMock).not.toHaveBeenCalled()
    })

    it("has 0 even if the count was wrong before", async () => {
      markAll.mockResolvedValue({ code: 0, data: { read: { "feed-1": 3 } }, lastSyncId: 21 })
      readsGetMock.mockResolvedValue({ data: {}, lastSyncId: 21 })
      await unreadSyncService.markFeedAsRead("feed-1")
      await vi.advanceTimersByTimeAsync(1000)
      deltaMock.mockResolvedValueOnce(deltaResponse([marked(21, 3)]))
      await syncEngine.pull("interval")
      await vi.advanceTimersByTimeAsync(0)
      expect(getCount() ?? 0).toBe(0)
    })

    it("has the time of the tap also after a restart, even from a version that did not note it", async () => {
      const row = {
        id: "left",
        kind: "reads.mark-all-read",
        payload: {
          ids: ["feed-1"],
          entryIds: ["entry1"],
          args: { feedIdList: ["feed-1"], excludePrivate: false },
          unreadCountById: { "feed-1": 5 },
          unreadBefore: { "feed-1": 5 },
        },
        createdAt: new Date(TAP + HOUR),
        userId: "user-1",
      }
      vi.mocked(SyncTransactionService.getAll).mockResolvedValue([row])
      await vi.advanceTimersByTimeAsync(3 * HOUR)
      answer()
      // What has come since, and is stored on the device
      useEntryStore.setState(({ data }) => ({
        data: { ...data, entry2: createEntry("entry2", "feed-1") },
        entryIdSet: new Set([...Object.keys(data), "entry2"]),
      }))
      for (const _ of [1, 2]) {
        transactionQueue.clearInSession()
        await transactionQueue.restore()
        await vi.advanceTimersByTimeAsync(3000)
        await vi.advanceTimersByTimeAsync(HOUR)
        // The time that was noted counts, and not another guess by this clock
        vi.setSystemTime(Date.now() + 5 * HOUR)
        answer(6 * HOUR)
      }
      vi.mocked(SyncTransactionService.getAll).mockResolvedValue([])

      expect(markAll.mock.calls.length).toBeGreaterThan(4)
      for (const [body] of markAll.mock.calls) expect(body).toMatchObject({ insertedBefore: TAP })
      const { data } = useEntryStore.getState()
      expect([data.entry1?.read, data.entry2?.read]).toEqual([true, false])
    })

    it("is the end of the range in an inbox, and a mail that is dated ahead is marked by itself", async () => {
      useEntryStore.setState(({ data }) => ({
        data: {
          ...data,
          mail2: { ...mail, id: "mail2", publishedAt: new Date(TAP + 24 * HOUR) },
        },
        entryIdSet: new Set([...Object.keys(data), "mail2"]),
      }))
      markAll.mockResolvedValue({ code: 0, data: { read: {} } })
      await unreadSyncService.markBatchAsRead({
        view: FeedViewType.Articles,
        excludePrivate: false,
        filter: { inboxId: "inbox-1" },
      })
      await vi.advanceTimersByTimeAsync(1000)
      expect(markAll.mock.calls.map(([body]) => body)).toEqual([
        { entryIds: ["mail2"], isInbox: true, readHistories: [] },
        expect.objectContaining({ inboxId: "inbox-1", endTime: TAP }),
      ])
      expect(markAll.mock.calls[1]![0]).not.toHaveProperty("insertedBefore")
    })
  })
})
