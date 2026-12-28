import { FeedViewType } from "@follow/constants"
import { FollowAPIError } from "@follow-app/client-sdk"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { apiContext, queryClientContext } from "../../context"
import { clearAccountInSession, startSessionCheck } from "../../sync/account"
import type { SyncEngineHandle } from "../../sync/sync-status"
import { registerSyncEngine, setSyncEngineActive } from "../../sync/sync-status"
import type { TransactionRecord } from "../../sync/transaction-queue"
import { transactionQueue } from "../../sync/transaction-queue"
import type { FollowAPI } from "../../types"
import { useCollectionStore } from "../collection/store"
import { useEntryStore } from "../entry/store"
import type { EntryModel } from "../entry/types"
import { getFeedByIdOrUrl } from "../feed/getter"
import { feedActions, feedSyncServices, useFeedStore } from "../feed/store"
import type { FeedModel } from "../feed/types"
import { useListStore } from "../list/store"
import type { ListModel } from "../list/types"
import { unreadActions, unreadSyncService, useUnreadStore } from "../unread/store"
import { useUserStore } from "../user/store"
import { getSortedGroupedSubscriptionSelector, getSubscriptionByFeedId } from "./getter"
import { subscriptionActions, subscriptionSyncService, useSubscriptionStore } from "./store"
import type { SubscriptionForm, SubscriptionModel } from "./types"

const mocks = vi.hoisted(() => ({
  upsertSubscriptionRows: vi.fn(),
  deleteSubscriptions: vi.fn(),
  deleteSubscriptionRows: vi.fn(),
  unreadUpsertMany: vi.fn(),
  batchUpdate: vi.fn(),
  update: vi.fn(),
  updateCategory: vi.fn(),
  deleteCategory: vi.fn(),
  create: vi.fn(),
  moveStars: vi.fn(async () => {}),
  outbox: [] as Array<Omit<TransactionRecord, "createdAt"> & { createdAt: Date }>,
}))

vi.mock("i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("i18next")>()),
  t: (key: string) => key,
}))

vi.mock("@follow/database/services/feed", () => ({
  FEED_EXTRA_DATA_KEYS: [],
  FeedService: {
    upsertMany: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/unread", () => ({
  UnreadService: {
    upsertMany: mocks.unreadUpsertMany,
  },
}))

vi.mock("@follow/database/services/subscription", () => ({
  SubscriptionService: {
    upsertMany: mocks.upsertSubscriptionRows,
    delete: mocks.deleteSubscriptionRows,
    reset: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/collection", () => ({
  CollectionService: { moveFeed: mocks.moveStars },
}))

vi.mock("@follow/database/services/sync-transaction", () => ({
  SyncTransactionService: {
    insert: vi.fn(async (row: (typeof mocks.outbox)[number]) => {
      // As in the database, where it is JSON
      mocks.outbox.push({ ...row, payload: JSON.parse(JSON.stringify(row.payload)) })
    }),
    deleteMany: vi.fn(async (ids: string[]) => {
      mocks.outbox = mocks.outbox.filter(({ id }) => !ids.includes(id))
    }),
    getAll: vi.fn(async () => [...mocks.outbox]),
    reset: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  },
}))

/** All changes that wait were sent, and answered. */
const send = () => transactionQueue.flush()

const createListSubscription = (listId: string): SubscriptionModel => ({
  ...createSubscription("", FeedViewType.Articles, null),
  feedId: null,
  listId,
  type: "list",
})

const createSubscription = (
  feedId: string,
  view: FeedViewType,
  category: string | null,
): SubscriptionModel => ({
  feedId,
  listId: null,
  inboxId: null,
  userId: "user",
  view,
  isPrivate: false,
  hideFromTimeline: null,
  title: null,
  category,
  createdAt: new Date(0).toISOString(),
  type: "feed",
})

const seed = (subscriptions: SubscriptionModel[]) => {
  const state = useSubscriptionStore.getState()
  const feedIdByView = Object.fromEntries(
    Object.keys(state.feedIdByView).map((view) => [view, new Set<string>()]),
  ) as Record<FeedViewType, Set<string>>
  const categories = Object.fromEntries(
    Object.keys(state.categories).map((view) => [view, new Set<string>()]),
  ) as Record<FeedViewType, Set<string>>

  for (const subscription of subscriptions) {
    feedIdByView[subscription.view].add(subscription.feedId!)
    feedIdByView[FeedViewType.All].add(subscription.feedId!)
    if (subscription.category) {
      categories[subscription.view].add(subscription.category)
      categories[FeedViewType.All].add(subscription.category)
    }
  }

  useSubscriptionStore.setState({
    data: Object.fromEntries(subscriptions.map((s) => [s.feedId!, s])),
    feedIdByView,
    categories,
  })
}

describe("subscriptionSyncService", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.outbox = []
    transactionQueue.clearInSession()
    await subscriptionActions.reset()
    unreadActions.upsertManyInSession([], { reset: true })
    clearAccountInSession()
    startSessionCheck().confirm("user")
    mocks.batchUpdate.mockResolvedValue({})
    mocks.updateCategory.mockResolvedValue({})
    mocks.deleteCategory.mockResolvedValue({})
    mocks.update.mockResolvedValue({})
    mocks.deleteSubscriptions.mockResolvedValue({})
    mocks.deleteSubscriptionRows.mockResolvedValue(undefined)
    mocks.upsertSubscriptionRows.mockResolvedValue(undefined)
    mocks.unreadUpsertMany.mockResolvedValue(undefined)
    queryClientContext.provide(new QueryClient())
    apiContext.provide({
      subscriptions: {
        batchUpdate: mocks.batchUpdate,
        create: mocks.create,
        delete: mocks.deleteSubscriptions,
        update: mocks.update,
      },
      categories: { update: mocks.updateCategory, delete: mocks.deleteCategory },
    } as unknown as FollowAPI)
  })

  afterEach(() => {
    transactionQueue.clearInSession()
    vi.useRealTimers()
  })

  test("skips a subscription in a view the app has no list for, keeping the others", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    seed([])

    subscriptionActions.upsertManyInSession([
      createSubscription("a", FeedViewType.Articles, "Tech"),
      createSubscription("broken", 99 as FeedViewType, "Tech"),
      createSubscription("b", FeedViewType.Pictures, null),
    ])

    const state = useSubscriptionStore.getState()
    expect(Object.keys(state.data).sort()).toEqual(["a", "b"])
    expect([...state.feedIdByView[FeedViewType.All]].sort()).toEqual(["a", "b"])

    // A change to such a view keeps the subscription where it is
    await subscriptionActions.patch("a", { view: 99 as FeedViewType, title: "Renamed" })
    expect(useSubscriptionStore.getState().data.a).toMatchObject({
      view: FeedViewType.Articles,
      title: "Renamed",
    })
    expect(useSubscriptionStore.getState().feedIdByView[FeedViewType.Articles].has("a")).toBe(true)
  })

  describe("a feed that moves to another view", () => {
    const { Articles, Pictures } = FeedViewType
    const star = (entryId: string, feedId: string) => ({
      entryId,
      feedId,
      view: Articles,
      createdAt: "2026-03-01T00:00:00.000Z",
    })
    const getViews = () =>
      Object.values(useCollectionStore.getState().collections).map(({ view }) => view)

    beforeEach(() => {
      seed([createSubscription("a", Articles, null), createSubscription("b", Articles, null)])
      useCollectionStore.setState({
        collections: { one: star("one", "a"), two: star("two", "b") },
      })
    })

    test("takes its stars along, as at the server", async () => {
      await subscriptionActions.patch("a", { view: Pictures })
      expect(getViews()).toEqual([Pictures, Articles])
      expect(mocks.moveStars).toHaveBeenCalledExactlyOnceWith("a", Pictures)

      // Nothing else that is said of it does
      await subscriptionActions.patch("a", { title: "Mine", category: "News" })
      expect(mocks.moveStars).toHaveBeenCalledTimes(1)
    })

    test("does so when this device moves it, once the server has done it", async () => {
      await subscriptionSyncService.batchUpdateSubscription({ feedIds: ["a"], view: Pictures })
      expect(getViews()).toEqual([Articles, Articles])
      await send()
      expect(getViews()).toEqual([Pictures, Articles])
    })

    test("leaves them where they were if it was followed again there", async () => {
      await subscriptionActions.upsertMany([
        { ...createSubscription("a", Pictures, null), createdAt: "2026-04-01T00:00:00.000Z" },
        createSubscription("b", Pictures, null),
      ])
      expect(getViews()).toEqual([Articles, Pictures])
      await subscriptionActions.removeMany(["b"])
      await subscriptionActions.upsertMany([createSubscription("b", Articles, null)])
      expect(getViews()).toEqual([Articles, Pictures])
    })
  })

  describe("when all that is followed is loaded", () => {
    const get = vi.fn()
    const rowOf = (feedId: string, userId?: string) => ({
      ...createSubscription(feedId, FeedViewType.Articles, null),
      userId,
      feeds: { id: feedId, url: `https://example.com/${feedId}.xml` },
    })
    const load = () => subscriptionSyncService.fetch()
    const getFollowed = () => Object.keys(useSubscriptionStore.getState().data).sort()

    beforeEach(() => {
      vi.useFakeTimers()
      get.mockReset()
      apiContext.provide({ subscriptions: { get } } as unknown as FollowAPI)
      useUserStore.setState({ whoami: { id: "user" } as never })
      seed([createSubscription("a", FeedViewType.Articles, null)])
      return () => useUserStore.setState({ whoami: null })
    })

    test("does not take what a visitor sees for that of the account, and asks again", async () => {
      // A request without the session gets the subscriptions of a demo account
      get.mockResolvedValueOnce({ code: 0, data: [rowOf("demo", "somebody")] })
      get.mockResolvedValueOnce({ code: 0, data: [rowOf("b", "user"), rowOf("inbox")] })
      const loaded = load()
      await vi.advanceTimersByTimeAsync(0)
      expect(getFollowed()).toEqual(["a"])
      await vi.advanceTimersByTimeAsync(1000)
      await loaded
      expect(getFollowed()).toEqual(["b", "inbox"])
      expect(getFeedByIdOrUrl({ id: "demo" })).toBeUndefined()
    })

    test("fails if that goes on", async () => {
      get.mockResolvedValue({ code: 0, data: [rowOf("demo", "somebody")] })
      const loaded = expect(load()).rejects.toThrow("another account")
      await vi.advanceTimersByTimeAsync(10_000)
      await loaded
      expect(get).toHaveBeenCalledTimes(3)
      expect(getFollowed()).toEqual(["a"])
    })

    test("keeps what the account follows after its session has ended, and asks only once", async () => {
      // Its data is still here, and is there again once it signs in
      useUserStore.setState({ whoami: null })
      get.mockResolvedValue({ code: 0, data: [rowOf("demo", "somebody")] })
      await load()
      expect(getFollowed()).toEqual(["a"])
      expect(getFeedByIdOrUrl({ id: "demo" })).toBeUndefined()
      expect(get).toHaveBeenCalledTimes(1)

      // The answer can also be faster than the one that says who has signed in
      get.mockResolvedValue({ code: 0, data: [rowOf("b", "user")] })
      await load()
      expect(getFollowed()).toEqual(["b"])
    })

    test("takes it where nobody has ever signed in", async () => {
      useUserStore.setState({ whoami: null })
      clearAccountInSession()
      get.mockResolvedValue({ code: 0, data: [rowOf("demo", "somebody")] })
      await load()
      expect(getFollowed()).toEqual(["demo"])
    })
  })

  test("takes feeds out of their category when the category is null", async () => {
    seed([
      createSubscription("a", FeedViewType.Articles, "Tech"),
      createSubscription("b", FeedViewType.Articles, "News"),
      createSubscription("c", FeedViewType.Articles, "News"),
    ])

    await subscriptionSyncService.batchUpdateSubscription({
      feedIds: ["a", "b"],
      category: null,
      view: FeedViewType.Articles,
    })

    const state = useSubscriptionStore.getState()
    expect(state.data.a!.category).toBeNull()
    expect(state.data.b!.category).toBeNull()
    expect(state.data.c!.category).toBe("News")
    expect([...state.categories[FeedViewType.Articles]]).toEqual(["News"])
  })

  test("keeps the category when only the view changes", async () => {
    seed([createSubscription("a", FeedViewType.Articles, "Tech")])

    await subscriptionSyncService.batchUpdateSubscription({
      feedIds: ["a"],
      view: FeedViewType.Pictures,
    })

    const state = useSubscriptionStore.getState()
    expect(state.data.a!.view).toBe(FeedViewType.Pictures)
    expect(state.data.a!.category).toBe("Tech")
  })

  test("files feeds of several views under a category without moving them to one of these", async () => {
    seed([
      createSubscription("a", FeedViewType.Articles, null),
      createSubscription("b", FeedViewType.Pictures, "News"),
    ])

    await subscriptionSyncService.batchUpdateSubscription({ feedIds: ["a", "b"], category: "Tech" })
    await send()

    expect(mocks.batchUpdate).toHaveBeenCalledExactlyOnceWith({
      feedIds: ["a", "b"],
      category: "Tech",
    })
    const { data } = useSubscriptionStore.getState()
    expect(data.a).toMatchObject({ view: FeedViewType.Articles, category: "Tech" })
    expect(data.b).toMatchObject({ view: FeedViewType.Pictures, category: "Tech" })
  })

  test("asks again for the entries of the views that feeds are moved between, and of no other", async () => {
    const client = new QueryClient()
    queryClientContext.provide(client)
    const { All, Articles, SocialMedia, Pictures, Videos } = FeedViewType
    const views = [All, Articles, SocialMedia, Pictures, Videos]
    const keyOf = (view: FeedViewType) => ["entries", undefined, undefined, undefined, view]
    const staleAfter = async (change: Promise<void>) => {
      await change
      await transactionQueue.flush()
      const stale = views.filter((view) => client.getQueryState(keyOf(view))?.isInvalidated)
      // Entries that were asked for again are no longer stale
      for (const view of views) client.setQueryData(keyOf(view), [])
      return stale
    }
    await staleAfter(Promise.resolve())
    seed([
      createSubscription("a", Articles, null),
      createSubscription("b", Articles, "Tech"),
      createSubscription("c", Pictures, "Tech"),
    ])

    expect(
      await staleAfter(
        subscriptionSyncService.batchUpdateSubscription({
          feedIds: ["a", "b"],
          category: "Tech",
          view: Articles,
        }),
      ),
    ).toEqual([])
    expect(
      await staleAfter(
        subscriptionSyncService.batchUpdateSubscription({ feedIds: ["a", "c"], view: Pictures }),
      ),
    ).toEqual([All, Articles, Pictures])
    // A folder of the All view, whose feeds come from several views
    expect(
      await staleAfter(
        subscriptionSyncService.changeCategoryView({
          category: "Tech",
          currentView: All,
          newView: Videos,
        }),
      ),
    ).toEqual([All, Articles, Pictures, Videos])
  })

  test("renames a folder of the All view in every view it spans", async () => {
    seed([
      createSubscription("a", FeedViewType.Articles, "Tech"),
      createSubscription("b", FeedViewType.Pictures, "Tech"),
    ])

    await subscriptionSyncService.renameCategory({
      lastCategory: "Tech",
      newCategory: "Science",
      view: FeedViewType.All,
    })

    const state = useSubscriptionStore.getState()
    expect(state.data.a!.category).toBe("Science")
    expect(state.data.b!.category).toBe("Science")
    expect([...state.categories[FeedViewType.Articles]]).toEqual(["Science"])
    expect([...state.categories[FeedViewType.Pictures]]).toEqual(["Science"])
    await send()
    expect(mocks.updateCategory).toHaveBeenCalledWith({
      from: "Tech",
      to: "Science",
      view: FeedViewType.All,
    })
  })

  test("names the feeds of an auto-grouped folder, which have no category on the server", async () => {
    useFeedStore.setState({
      feeds: {
        a: {
          type: "feed",
          id: "a",
          url: "https://example.com/a.xml",
          siteUrl: "https://example.com",
        },
        b: {
          type: "feed",
          id: "b",
          url: "https://example.com/b.xml",
          siteUrl: "https://example.com",
        },
      } as unknown as Record<string, FeedModel>,
    })
    // "a" is in the folder by its site, "b" by name
    seed([
      createSubscription("a", FeedViewType.Articles, null),
      createSubscription("b", FeedViewType.Articles, "Example.com"),
    ])

    // Which feeds get the new name is known then, also without a word from the change log
    setSyncEngineActive(true)
    try {
      await subscriptionSyncService.renameCategory({
        lastCategory: "Example.com",
        newCategory: "Blogs",
        view: FeedViewType.Articles,
      })
      await send()
    } finally {
      setSyncEngineActive(false)
      useFeedStore.setState({ feeds: {} })
    }

    expect(mocks.updateCategory).toHaveBeenCalledWith({ feedIdList: ["a", "b"], category: "Blogs" })
    const state = useSubscriptionStore.getState()
    expect(state.data.a!.category).toBe("Blogs")
    expect(state.data.b!.category).toBe("Blogs")
  })

  test("sends only the fields an edit changed, so another device's edit is kept", async () => {
    // The local copy still has the category another device just changed.
    seed([{ ...createSubscription("a", FeedViewType.Articles, "World"), title: null }])

    await subscriptionSyncService.edit({
      ...createSubscription("a", FeedViewType.Articles, "World"),
      title: "BBC W",
    })
    await send()

    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.update).toHaveBeenCalledWith({ title: "BBC W", feedId: "a", listId: undefined })
    expect(useSubscriptionStore.getState().data.a).toMatchObject({
      title: "BBC W",
      category: "World",
    })
  })

  test("moves a feed to another category with only that field", async () => {
    seed([createSubscription("a", FeedViewType.Articles, "News")])

    await subscriptionSyncService.edit({
      ...createSubscription("a", FeedViewType.Articles, "News"),
      category: "Blogs",
    })
    await send()

    expect(mocks.update).toHaveBeenCalledWith({ category: "Blogs", feedId: "a", listId: undefined })
    const state = useSubscriptionStore.getState()
    expect(state.data.a!.category).toBe("Blogs")
    expect(state.categories[FeedViewType.Articles].has("Blogs")).toBe(true)
  })

  test("sends nothing when a form only spells the same values differently", async () => {
    seed([createSubscription("a", FeedViewType.Articles, null)])

    await subscriptionSyncService.edit({
      ...createSubscription("a", FeedViewType.Articles, null),
      category: "",
      title: "",
      hideFromTimeline: undefined,
      isPrivate: false,
    })

    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(useSubscriptionStore.getState().data.a!.category).toBeNull()
  })

  test("renames also what another device files under the old name before that is sent", async () => {
    seed([
      createSubscription("a", FeedViewType.Articles, "CatB2"),
      createSubscription("b", FeedViewType.Articles, null),
      createSubscription("c", FeedViewType.Articles, "CatB2"),
      createSubscription("other view", FeedViewType.Pictures, "CatB2"),
    ])
    await subscriptionSyncService.renameCategory({
      lastCategory: "CatB2",
      newCategory: "CatB3",
      view: FeedViewType.Articles,
    })
    await subscriptionActions.patch("b", { category: "CatB2" })
    // It was taken out of the category before that
    await subscriptionActions.patch("c", { category: "Other" })

    const { data, categories } = useSubscriptionStore.getState()
    expect(Object.values(data).map((s) => s.category)).toEqual(["CatB3", "CatB3", "Other", "CatB2"])
    expect([...categories[FeedViewType.Articles]].sort()).toEqual(["CatB3", "Other"])
    // The database has what the server says until it has answered
    expect(mocks.upsertSubscriptionRows).toHaveBeenCalledWith([
      expect.objectContaining({ id: "feed/b", category: "CatB2" }),
    ])

    await send()
    // By name, so the server renames all of them as well
    expect(mocks.updateCategory.mock.calls).toEqual([
      [{ from: "CatB2", to: "CatB3", view: FeedViewType.Articles }],
    ])
    expect(mocks.upsertSubscriptionRows).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: "feed/a", category: "CatB3" }),
      expect.objectContaining({ id: "feed/b", category: "CatB3" }),
    ])
  })

  test("forgets a category renamed on another device once no feed uses it", async () => {
    seed([
      createSubscription("a", FeedViewType.Articles, "CatB4"),
      createSubscription("b", FeedViewType.Articles, "CatB4"),
      createSubscription("c", FeedViewType.Pictures, "CatB4"),
    ])

    // The change log delivers the rename as one category change per feed.
    await subscriptionActions.patch("a", { category: "CatB5" })
    let { categories } = useSubscriptionStore.getState()
    expect(categories[FeedViewType.Articles].has("CatB4")).toBe(true)

    await subscriptionActions.patch("b", { category: "CatB5" })
    categories = useSubscriptionStore.getState().categories
    expect([...categories[FeedViewType.Articles]]).toEqual(["CatB5"])
    // Another view still has a folder of that name.
    expect(categories[FeedViewType.Pictures].has("CatB4")).toBe(true)
    expect(categories[FeedViewType.All].has("CatB4")).toBe(true)

    await subscriptionActions.patch("c", { category: "CatB5" })
    categories = useSubscriptionStore.getState().categories
    expect(categories[FeedViewType.All].has("CatB4")).toBe(false)
  })

  test("forgets the category a feed left when it was moved to another one", async () => {
    seed([createSubscription("a", FeedViewType.Articles, "News")])

    await subscriptionSyncService.edit({
      ...createSubscription("a", FeedViewType.Articles, "News"),
      category: "Blogs",
    })

    expect([...useSubscriptionStore.getState().categories[FeedViewType.Articles]]).toEqual([
      "Blogs",
    ])
  })

  test("moves a list to its new view when the list is edited", async () => {
    const list = createListSubscription("list1")
    const state = useSubscriptionStore.getState()
    useSubscriptionStore.setState({
      data: { list1: list },
      listIdByView: {
        ...state.listIdByView,
        [FeedViewType.Articles]: new Set(["list1"]),
        [FeedViewType.Pictures]: new Set(),
      },
    })

    await subscriptionSyncService.edit({ ...list, view: FeedViewType.Pictures })

    const { listIdByView } = useSubscriptionStore.getState()
    expect(listIdByView[FeedViewType.Articles].has("list1")).toBe(false)
    expect(listIdByView[FeedViewType.Pictures].has("list1")).toBe(true)
  })

  test("clears the unread counts of feeds followed only through an unfollowed list", async () => {
    seed([createSubscription("direct", FeedViewType.Articles, null)])
    subscriptionActions.upsertManyInSession([createListSubscription("list1")])
    useListStore.setState({
      lists: { list1: { id: "list1", feedIds: ["direct", "listOnly"] } as ListModel },
    })
    await unreadActions.upsertMany({ direct: 3, listOnly: 5 })

    await subscriptionSyncService.unsubscribe("list1")
    expect(useUnreadStore.getState().data).toEqual({ direct: 3, listOnly: 0 })
    // It counts as read for good once the server has the unfollow
    expect(mocks.unreadUpsertMany).toHaveBeenCalledTimes(1)
    await send()
    expect(mocks.unreadUpsertMany.mock.lastCall![0]).toEqual([{ id: "listOnly", count: 0 }])
    expect(useUnreadStore.getState().data).toEqual({ direct: 3, listOnly: 0 })
  })

  test("keeps the unread count of an unfollowed feed that a followed list has as well", async () => {
    seed([
      createSubscription("inList", FeedViewType.Articles, null),
      createSubscription("alone", FeedViewType.Articles, null),
    ])
    subscriptionActions.upsertManyInSession([createListSubscription("list1")])
    useListStore.setState({
      lists: { list1: { id: "list1", feedIds: ["inList"] } as ListModel },
    })
    await unreadActions.upsertMany({ inList: 3, alone: 5 })

    await subscriptionSyncService.unsubscribe(["inList", "alone"])
    await send()
    expect(useUnreadStore.getState().data).toEqual({ inList: 3, alone: 0 })
  })

  test("unfollows the selected feeds and lists in one request", async () => {
    const feeds = [
      createSubscription("feed1", FeedViewType.Articles, null),
      createSubscription("feed2", FeedViewType.Articles, null),
    ]
    const lists = [createListSubscription("list1"), createListSubscription("list2")]
    subscriptionActions.upsertManyInSession([...feeds, ...lists])
    mocks.deleteSubscriptions.mockResolvedValue({ code: 0 })

    await subscriptionSyncService.unsubscribe(["feed1", "list1", "feed2", "list2"])
    const getIds = () => {
      const { data, listIdByView, feedIdByView, subscriptionIdSet } =
        useSubscriptionStore.getState()
      return [Object.keys(data), feedIdByView, listIdByView, subscriptionIdSet].flatMap((ids) =>
        Array.isArray(ids) ? ids : ids instanceof Set ? [...ids] : [...ids[FeedViewType.Articles]],
      )
    }
    expect(getIds()).toEqual([])
    // The database keeps them until the server has the unfollow
    expect(mocks.deleteSubscriptionRows).not.toHaveBeenCalled()

    await send()
    expect(mocks.deleteSubscriptions.mock.calls).toEqual([
      [{ feedIdList: ["feed1", "feed2"], listIdList: ["list1", "list2"] }],
    ])
    expect(mocks.deleteSubscriptionRows).toHaveBeenCalledWith([
      "feed/feed1",
      "feed/feed2",
      "list/list1",
      "list/list2",
    ])

    // An answer with everything that is followed can be from before the unfollow
    await subscriptionActions.upsertMany([...feeds, ...lists], { resetBeforeUpsert: true })
    expect(getIds()).toEqual([])
  })

  test("puts back what the server refused to unfollow", async () => {
    subscriptionActions.upsertManyInSession([
      createSubscription("leaving", FeedViewType.Articles, "News"),
      createListSubscription("failingList"),
    ])
    await unreadActions.upsertMany({ leaving: 3 })
    const onFailure = vi.fn()
    const stopListening = transactionQueue.onFailure(onFailure)
    const error = new FollowAPIError("No", 422)
    // The server unfollows the feeds and lists of one request together, or none of them
    mocks.deleteSubscriptions.mockRejectedValue(error)

    await subscriptionSyncService.unsubscribe(["leaving", "failingList"])
    expect(useSubscriptionStore.getState().data).toEqual({})
    expect(useUnreadStore.getState().data).toEqual({ leaving: 0 })
    await send()
    stopListening()

    const state = useSubscriptionStore.getState()
    expect(Object.keys(state.data).sort()).toEqual(["failingList", "leaving"])
    expect(state.listIdByView[FeedViewType.Articles].has("failingList")).toBe(true)
    expect(state.feedIdByView[FeedViewType.Articles].has("leaving")).toBe(true)
    expect(state.categories[FeedViewType.Articles].has("News")).toBe(true)
    expect(useUnreadStore.getState().data).toEqual({ leaving: 3 })
    expect(mocks.deleteSubscriptionRows).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error }))
  })

  describe("without an answer", () => {
    const offline = new TypeError("Failed to fetch")
    const broken = new FollowAPIError("Internal error", 500)

    beforeEach(() => {
      vi.useFakeTimers()
      subscriptionActions.upsertManyInSession([
        createSubscription("a", FeedViewType.Articles, "News"),
        createSubscription("b", FeedViewType.Articles, "News"),
        createSubscription("c", FeedViewType.Articles, null),
      ])
      for (const request of [
        mocks.update,
        mocks.batchUpdate,
        mocks.updateCategory,
        mocks.deleteCategory,
        mocks.deleteSubscriptions,
      ]) {
        request.mockRejectedValue(offline)
      }
    })

    /** What each is filed under, with its view. */
    const getShown = () =>
      Object.fromEntries(
        Object.entries(useSubscriptionStore.getState().data).map(
          ([id, { view, category, title }]) => [id, [view, category, title]],
        ),
      )

    const { Articles, Videos } = FeedViewType
    const changes = [
      {
        name: "an unfollow",
        make: () => subscriptionSyncService.unsubscribe("a"),
        request: mocks.deleteSubscriptions,
        shown: { b: [Articles, "News", null], c: [Articles, null, null] },
      },
      {
        name: "an edit",
        make: () =>
          subscriptionSyncService.edit({
            ...createSubscription("a", Videos, "Clips"),
            title: "Mine",
          }),
        request: mocks.update,
        shown: {
          a: [Videos, "Clips", "Mine"],
          b: [Articles, "News", null],
          c: [Articles, null, null],
        },
      },
      {
        name: "a new name of a category",
        make: () =>
          subscriptionSyncService.renameCategory({
            lastCategory: "News",
            newCategory: "Daily",
            view: Articles,
          }),
        request: mocks.updateCategory,
        shown: {
          a: [Articles, "Daily", null],
          b: [Articles, "Daily", null],
          c: [Articles, null, null],
        },
      },
      {
        name: "another view of a category",
        make: () =>
          subscriptionSyncService.changeCategoryView({
            category: "News",
            currentView: Articles,
            newView: Videos,
          }),
        request: mocks.batchUpdate,
        shown: {
          a: [Videos, "News", null],
          b: [Videos, "News", null],
          c: [Articles, null, null],
        },
      },
      {
        name: "the end of a category",
        make: () => subscriptionSyncService.deleteCategory({ category: "News", view: Articles }),
        request: mocks.deleteCategory,
        shown: {
          a: [Articles, null, null],
          b: [Articles, null, null],
          c: [Articles, null, null],
        },
      },
    ]

    test.each(changes)("keeps $name, and sends it again", async ({ make, request, shown }) => {
      await make()
      await send()
      expect(request).toHaveBeenCalledTimes(1)
      expect(getShown()).toEqual(shown)

      request.mockRejectedValue(broken)
      await vi.advanceTimersByTimeAsync(5000)
      expect(request.mock.calls.length).toBeGreaterThan(1)
      expect(getShown()).toEqual(shown)

      request.mockResolvedValue({ code: 0, lastSyncId: 7 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(transactionQueue.getPendingCount()).toBe(0)
      expect(getShown()).toEqual(shown)
    })

    test.each(changes)("has $name again after a restart", async ({ make, request, shown }) => {
      const stored = Object.values(useSubscriptionStore.getState().data)
      await make()
      await send()
      expect(mocks.outbox).toHaveLength(1)

      transactionQueue.clearInSession()
      await subscriptionActions.reset()
      subscriptionActions.upsertManyInSession(stored)
      await transactionQueue.restore()
      expect(getShown()).toEqual(shown)

      const [body] = request.mock.calls[0]!
      request.mockClear()
      request.mockResolvedValue({ code: 0, lastSyncId: 7 })
      await send()
      expect(request.mock.calls).toEqual([[body]])
      expect(mocks.outbox).toEqual([])
      expect(getShown()).toEqual(shown)
    })

    test("sends changes that build on each other in their order", async () => {
      const rename = (lastCategory: string, newCategory: string, view: FeedViewType) =>
        subscriptionSyncService.renameCategory({ lastCategory, newCategory, view })
      await rename("News", "Morning", Articles)
      await subscriptionSyncService.changeCategoryView({
        category: "Morning",
        currentView: Articles,
        newView: Videos,
      })
      await rename("Morning", "Evening", Videos)
      await subscriptionSyncService.unsubscribe("b")
      const shown = { a: [Videos, "Evening", null], c: [Articles, null, null] }
      expect(getShown()).toEqual(shown)

      const sent: unknown[] = []
      for (const [name, request] of Object.entries({
        updateCategory: mocks.updateCategory,
        batchUpdate: mocks.batchUpdate,
        deleteSubscriptions: mocks.deleteSubscriptions,
      })) {
        request.mockImplementation(async (body: unknown) => {
          sent.push([name, body])
          expect(getShown()).toEqual(shown)
          return { code: 0, lastSyncId: sent.length }
        })
      }
      await send()
      expect(sent).toEqual([
        ["updateCategory", { from: "News", to: "Morning", view: Articles }],
        ["batchUpdate", { feedIds: ["a", "b"], view: Videos }],
        ["updateCategory", { from: "Morning", to: "Evening", view: Videos }],
        ["deleteSubscriptions", { feedIdList: ["b"] }],
      ])
      expect(getShown()).toEqual(shown)
    })

    test("takes back one that is refused, and keeps those after it", async () => {
      await subscriptionSyncService.renameCategory({
        lastCategory: "News",
        newCategory: "Daily",
        view: Articles,
      })
      await subscriptionSyncService.edit({ ...createSubscription("c", Videos, null), title: "C" })
      // Another device gave it a title meanwhile
      await subscriptionActions.patch("a", { title: "Theirs" })

      mocks.updateCategory.mockRejectedValue(new FollowAPIError("No", 422))
      await send()
      expect(getShown()).toEqual({
        a: [Articles, "News", "Theirs"],
        b: [Articles, "News", null],
        c: [Videos, null, "C"],
      })
    })

    test("says nothing about an edit of what is not followed any more", async () => {
      const onFailure = vi.fn()
      const stopListening = transactionQueue.onFailure(onFailure)
      mocks.update.mockRejectedValue(new FollowAPIError("Feed not found", 404))
      await subscriptionSyncService.edit({
        ...createSubscription("c", Articles, null),
        title: "Mine",
      })
      await send()
      stopListening()

      expect(transactionQueue.getPendingCount()).toBe(0)
      expect(getShown().c).toEqual([Articles, null, null])
      expect(onFailure).not.toHaveBeenCalled()
    })

    test("takes marks off the counts once after a restart, also behind an unfollow", async () => {
      const entries = Object.fromEntries(
        ["b1", "b2"].map((id) => [id, { id, feedId: "b", read: false } as EntryModel]),
      )
      const counts = { a: 3, b: 4 }
      const stored = Object.values(useSubscriptionStore.getState().data)
      useEntryStore.setState({ data: entries })
      await unreadActions.upsertMany(counts)
      await subscriptionSyncService.unsubscribe("a")
      await unreadSyncService.markEntriesAsRead(["b1", "b2"])
      expect(useUnreadStore.getState().data).toEqual({ a: 0, b: 2 })

      transactionQueue.clearInSession()
      await subscriptionActions.reset()
      subscriptionActions.upsertManyInSession(stored)
      unreadActions.upsertManyInSession(
        Object.entries(counts).map(([id, count]) => ({ id, count })),
        { reset: true },
      )
      useEntryStore.setState({ data: entries })
      await transactionQueue.restore()
      expect(useUnreadStore.getState().data).toEqual({ a: 0, b: 2 })
      expect(getShown().a).toBeUndefined()
    })

    const form: SubscriptionForm = {
      url: undefined,
      feedId: "a",
      listId: undefined,
      view: Articles,
      category: "News",
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
    }
    const feed = { type: "feed", id: "a", url: "https://example.com/a.xml", title: "A" }

    describe("an unfollow that is undone", () => {
      beforeEach(async () => {
        await unreadActions.upsertMany({ a: 3 })
        mocks.create.mockResolvedValue({ code: 0, feed, list: null, unread: { a: 3 } })
      })
      const isBack = () => {
        expect(getShown().a).toEqual([Articles, "News", null])
        expect(useUnreadStore.getState().data.a).toBe(3)
      }

      test("is forgotten if it was not sent yet", async () => {
        await subscriptionSyncService.unsubscribe("a")
        await subscriptionSyncService.unsubscribe("b")
        await subscriptionSyncService.undoUnsubscribe(form)
        isBack()
        expect(mocks.deleteSubscriptions).not.toHaveBeenCalled()

        // Others go on
        expect(getShown().b).toBeUndefined()
        mocks.deleteSubscriptions.mockReset().mockResolvedValue({ code: 0 })
        await vi.advanceTimersByTimeAsync(120_000)
        expect(mocks.deleteSubscriptions.mock.calls).toEqual([[{ feedIdList: ["b"] }]])
        expect(mocks.create).not.toHaveBeenCalled()
        expect(mocks.outbox).toEqual([])
        isBack()
      })

      test("is followed again if the server has it", async () => {
        mocks.deleteSubscriptions.mockResolvedValue({ code: 0 })
        await subscriptionSyncService.unsubscribe("a")
        await send()
        await subscriptionSyncService.undoUnsubscribe(form)
        // Without waiting for the answer
        expect(getShown().a).toEqual([Articles, "News", null])
        expect(mocks.create).not.toHaveBeenCalled()

        await send()
        expect(mocks.create).toHaveBeenCalledExactlyOnceWith(form)
        isBack()
        expect(mocks.outbox).toEqual([])
      })

      test("is followed again as well if the server may have it without an answer", async () => {
        await subscriptionSyncService.unsubscribe("a")
        await send()
        await subscriptionSyncService.undoUnsubscribe(form)
        isBack()
        mocks.deleteSubscriptions.mockClear()
        await vi.advanceTimersByTimeAsync(120_000)
        expect(mocks.create).toHaveBeenCalledExactlyOnceWith(form)
        expect(mocks.deleteSubscriptions).not.toHaveBeenCalled()
        isBack()
      })

      test("is kept until it gets an answer, also after a restart", async () => {
        const stored = Object.values(useSubscriptionStore.getState().data)
        mocks.create.mockRejectedValue(offline)
        await subscriptionSyncService.unsubscribe("a")
        await send()
        await subscriptionSyncService.undoUnsubscribe(form)
        await vi.advanceTimersByTimeAsync(120_000)
        expect(mocks.create.mock.calls.length).toBeGreaterThan(1)
        expect(getShown().a).toEqual([Articles, "News", null])

        // The change log has brought the unfollow meanwhile
        transactionQueue.clearInSession()
        await subscriptionActions.reset()
        subscriptionActions.upsertManyInSession(stored.filter(({ feedId }) => feedId !== "a"))
        await transactionQueue.restore()
        expect(getShown().a).toEqual([Articles, "News", null])

        mocks.create.mockReset().mockResolvedValue({ code: 0, feed, list: null, unread: { a: 3 } })
        await send()
        expect(mocks.create).toHaveBeenCalledExactlyOnceWith(form)
        expect(mocks.outbox).toEqual([])
        isBack()
      })

      test("stays unfollowed if the server refuses, and says so", async () => {
        const onFailure = vi.fn()
        const stopListening = transactionQueue.onFailure(onFailure)
        mocks.deleteSubscriptions.mockResolvedValue({ code: 0 })
        const error = new FollowAPIError("No", 402)
        mocks.create.mockRejectedValue(error)
        await subscriptionSyncService.unsubscribe("a")
        await send()
        await subscriptionSyncService.undoUnsubscribe(form)
        await send()
        stopListening()
        expect(getShown().a).toBeUndefined()
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error }))
      })

      test("can be made once more, and undone again", async () => {
        mocks.deleteSubscriptions.mockResolvedValue({ code: 0 })
        await subscriptionSyncService.unsubscribe("a")
        await send()
        await subscriptionSyncService.undoUnsubscribe(form)
        await subscriptionSyncService.unsubscribe("a")
        expect(getShown().a).toBeUndefined()
        await subscriptionSyncService.undoUnsubscribe(form)
        await send()
        expect(mocks.deleteSubscriptions).toHaveBeenCalledTimes(1)
        expect(mocks.create).toHaveBeenCalledTimes(1)
        isBack()
      })

      test("is waited for while it is on its way", async () => {
        let answer!: { resolve: (value: object) => void; reject: (error: unknown) => void }
        mocks.deleteSubscriptions.mockImplementation(
          () => new Promise((resolve, reject) => (answer = { resolve, reject })),
        )
        for (const settle of [() => answer.resolve({ code: 0 }), () => answer.reject(offline)]) {
          mocks.create.mockClear()
          await subscriptionSyncService.unsubscribe("a")
          void transactionQueue.flush()
          await vi.advanceTimersByTimeAsync(0)
          const undone = subscriptionSyncService.undoUnsubscribe(form)
          await vi.advanceTimersByTimeAsync(0)
          expect(getShown().a).toBeUndefined()
          settle()
          await undone
          await vi.advanceTimersByTimeAsync(5000)
          expect(mocks.create).toHaveBeenCalledTimes(1)
          isBack()
        }
      })
    })

    test("follows a feed only after it was unfollowed at the server", async () => {
      await subscriptionSyncService.unsubscribe("a")

      // The app says then that the server cannot be reached
      await expect(subscriptionSyncService.subscribe(form)).rejects.toThrow("fetch failed")
      expect(mocks.create).not.toHaveBeenCalled()
      expect(getShown().a).toBeUndefined()

      // The change log has neither of them yet, so both are still on top of what it says
      setSyncEngineActive(true)
      mocks.deleteSubscriptions.mockImplementation(async () => {
        expect(mocks.create).not.toHaveBeenCalled()
        return { code: 0, lastSyncId: 12 }
      })
      mocks.create.mockResolvedValue({
        code: 0,
        feed,
        list: null,
        unread: { a: 4 },
        lastSyncId: 13,
      })
      await subscriptionSyncService.subscribe(form)
      setSyncEngineActive(false)
      expect(mocks.create).toHaveBeenCalledTimes(1)
      expect(getShown().a).toEqual([Articles, "News", null])
      expect(useUnreadStore.getState().data.a).toBe(4)
    })

    describe("to a follow", () => {
      const catchUp = vi.fn<SyncEngineHandle["catchUp"]>()
      /** The server has it, and the change log brings it. */
      const bring = (followed: SubscriptionModel, url: string) => async () => {
        feedActions.upsertManyInSession([{ type: "feed", id: followed.feedId!, url } as FeedModel])
        await subscriptionActions.upsertMany([followed])
        return true
      }

      beforeEach(() => {
        seed([])
        mocks.create.mockReset().mockRejectedValue(offline)
        catchUp.mockReset().mockResolvedValue(true)
        registerSyncEngine({
          catchUp,
          whenApplied: async () => {},
        } as unknown as SyncEngineHandle)
        return () => registerSyncEngine(null)
      })

      test("closes the form if the change log has the feed, at once or a moment later", async () => {
        const bringIt = bring(createSubscription("a", Articles, "News"), form.url!)
        for (const askedBefore of [0, 1]) {
          await subscriptionActions.reset()
          catchUp.mockReset().mockResolvedValue(true)
          if (askedBefore > 0) catchUp.mockResolvedValueOnce(true)
          catchUp.mockImplementationOnce(bringIt)
          await subscriptionSyncService.subscribe(form)
          expect(catchUp.mock.calls).toEqual([[0], [1500]].slice(0, askedBefore + 1))
        }
        expect(mocks.create).toHaveBeenCalledTimes(2)
        expect(getShown().a).toEqual([Articles, "News", null])
      })

      test("finds a feed by its address if the server had not stored it before", async () => {
        const url = "rsshub://test/new"
        catchUp.mockImplementation(bring(createSubscription("b", Articles, null), url))
        await subscriptionSyncService.subscribe({ ...form, feedId: undefined, url })
        expect(getShown().b).toEqual([Articles, null, null])
      })

      test("finds a list as well", async () => {
        catchUp.mockImplementation(async () => {
          await subscriptionActions.upsertMany([createListSubscription("list")])
          return true
        })
        const followed = { ...form, feedId: undefined, url: undefined, listId: "list" }
        await expect(subscriptionSyncService.subscribe(followed)).resolves.toBeUndefined()
      })

      test("says that it failed if the change log does not have it", async () => {
        catchUp.mockImplementation(bring(createSubscription("other", Articles, null), "https://o"))
        await expect(subscriptionSyncService.subscribe(form)).rejects.toBe(offline)
        expect(catchUp).toHaveBeenCalledTimes(2)
      })

      test("says so at once without a connection, or if the server refused it", async () => {
        catchUp.mockResolvedValue(false)
        await expect(subscriptionSyncService.subscribe(form)).rejects.toBe(offline)
        expect(catchUp.mock.calls).toEqual([[0]])

        const refused = new FollowAPIError("Feed subscription limit exceeded", 402)
        mocks.create.mockRejectedValue(refused)
        await expect(subscriptionSyncService.subscribe(form)).rejects.toBe(refused)
        expect(catchUp).toHaveBeenCalledTimes(1)
      })
    })

    test("leaves it to the next pull if an import cannot be asked for", async () => {
      registerSyncEngine({ catchUp: async () => false } as unknown as SyncEngineHandle)
      setSyncEngineActive(true)
      const get = vi.fn().mockRejectedValue(offline)
      apiContext.provide({ subscriptions: { get } } as unknown as FollowAPI)
      try {
        await subscriptionSyncService.refresh(undefined, { afterServerChange: true })
        expect(get).not.toHaveBeenCalled()
      } finally {
        registerSyncEngine(null)
        setSyncEngineActive(false)
      }
    })
  })

  test("follows a feed the server has not stored by its URL, not by its nonce id", async () => {
    const url = "rsshub://test/sort"
    useFeedStore.setState({
      feeds: {
        nonce: { type: "feed", id: "nonce", nonce: "nonce", url, title: "Sort" } as FeedModel,
      },
    })
    seed([])
    mocks.create.mockResolvedValue({
      code: 0,
      feed: { type: "feed", id: "feed-sort", url, title: "Sort" },
      list: null,
      unread: {},
    })

    await subscriptionSyncService.subscribe({
      url,
      feedId: "nonce",
      listId: undefined,
      view: FeedViewType.Articles,
      category: null,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
    })

    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({ url })
    expect(mocks.create.mock.calls[0]![0].feedId).toBeUndefined()
    // The followed feed takes the place of its preview
    expect(Object.keys(useFeedStore.getState().feeds)).toEqual(["feed-sort"])
    expect(useSubscriptionStore.getState().data["feed-sort"]?.feedId).toBe("feed-sort")
  })

  test("fails a follow the server answered without what it followed, storing nothing", async () => {
    const url = "https://example.com/new-feed.xml"
    seed([])
    mocks.create.mockResolvedValue({ code: 0, feed: null, list: null, unread: {} })

    await expect(
      subscriptionSyncService.subscribe({
        url,
        feedId: undefined,
        listId: undefined,
        view: FeedViewType.Articles,
        category: null,
        isPrivate: false,
        hideFromTimeline: null,
        title: null,
      }),
    ).rejects.toThrow("feed.follow_failed")

    expect(useSubscriptionStore.getState().data).toEqual({})
    expect(mocks.upsertSubscriptionRows).not.toHaveBeenCalled()
  })

  test("finds the subscription of a feed followed by its RSSHub instance address", async () => {
    const address = "http://localhost:1200/test/sort"
    const url = "rsshub://test/sort"
    useFeedStore.setState({ feeds: {}, resolvedUrls: {} })
    seed([])
    const getFeed = vi.fn(async () => ({
      data: { feed: { type: "feed", id: "", title: "", url } },
    }))
    apiContext.provide({
      feeds: { get: getFeed },
      subscriptions: { create: mocks.create },
    } as unknown as FollowAPI)
    mocks.create.mockResolvedValue({
      code: 0,
      feed: { type: "feed", id: "feed-sort", url, title: "Sort" },
      list: null,
      unread: {},
    })

    const { feed } = await feedSyncServices.fetchFeedByUrl({ url: address })
    await subscriptionSyncService.subscribe({
      url: feed.url,
      feedId: feed.id,
      listId: undefined,
      view: FeedViewType.Articles,
      category: null,
      isPrivate: false,
      hideFromTimeline: null,
      title: null,
    })

    // A search result for the typed address looks the feed up by that address
    const feedId = getFeedByIdOrUrl({ url: address })?.id
    expect(feedId).toBe("feed-sort")
    expect(getSubscriptionByFeedId(feedId)?.feedId).toBe("feed-sort")
  })

  test("refetching one view keeps the other views' subscriptions", async () => {
    seed([
      createSubscription("article", FeedViewType.Articles, null),
      createSubscription("dropped", FeedViewType.Articles, null),
      createSubscription("picture", FeedViewType.Pictures, null),
    ])
    useSubscriptionStore.setState({
      subscriptionIdSet: new Set(["feed/article", "feed/dropped", "feed/picture"]),
    })

    await subscriptionActions.upsertMany(
      [createSubscription("article", FeedViewType.Articles, null)],
      { resetBeforeUpsert: FeedViewType.Articles },
    )

    const state = useSubscriptionStore.getState()
    expect([...state.subscriptionIdSet].sort()).toEqual(["feed/article", "feed/picture"])
    expect(Object.keys(state.data).sort()).toEqual(["article", "picture"])
    expect([...state.feedIdByView[FeedViewType.All]].sort()).toEqual(["article", "picture"])
  })
})

describe("getSortedGroupedSubscriptionSelector", () => {
  test("sorts folders by the unread total of their feeds and hides read ones", () => {
    useUnreadStore.setState({ data: { a: 1, b: 1, c: 5, d: 0 } })
    const grouped = { Two: ["a", "b"], Five: ["c"], Read: ["d"] }
    const select = getSortedGroupedSubscriptionSelector(useSubscriptionStore.getState())

    expect(
      select({
        view: FeedViewType.Articles,
        grouped,
        sortBy: "count",
        sortOrder: "desc",
        hideAllReadSubscriptions: true,
      }).map((group) => group.category),
    ).toEqual(["Five", "Two"])
  })
})
