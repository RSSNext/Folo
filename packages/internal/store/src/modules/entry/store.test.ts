import { FeedViewType } from "@follow/constants"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { apiContext } from "../../context"
import { clearAccountInSession, startSessionCheck } from "../../sync/account"
import { trackServerTime } from "../../sync/server-clock"
import type { FollowAPI } from "../../types"
import { collectionActions, useCollectionStore } from "../collection/store"
import { useFeedStore } from "../feed/store"
import { subscriptionActions } from "../subscription/store"
import { unreadActions } from "../unread/store"
import { useUserStore } from "../user/store"
import { entrySyncServices, useEntryStore } from "./store"

const {
  collectionDeleteManyMock,
  collectionUpsertManyMock,
  entryGetManyMock,
  entryUpsertManyMock,
  feedUpsertManyMock,
} = vi.hoisted(() => ({
  collectionDeleteManyMock: vi.fn(),
  collectionUpsertManyMock: vi.fn(),
  entryGetManyMock: vi.fn(),
  entryUpsertManyMock: vi.fn(),
  feedUpsertManyMock: vi.fn(),
}))

vi.mock("@follow/database/services/collection", () => ({
  CollectionService: {
    deleteMany: collectionDeleteManyMock,
    getCollectionAll: vi.fn(),
    reset: vi.fn(),
    upsertMany: collectionUpsertManyMock,
  },
}))

vi.mock("@follow/database/services/entry", () => ({
  EntryService: {
    getEntryMany: entryGetManyMock,
    getEntriesToHydrate: vi.fn(),
    patchMany: vi.fn(async () => {}),
    upsertMany: entryUpsertManyMock,
  },
}))

vi.mock("@follow/database/services/feed", () => ({
  FEED_EXTRA_DATA_KEYS: [],
  FeedService: {
    getFeedAll: vi.fn(),
    reset: vi.fn(),
    upsertMany: feedUpsertManyMock,
  },
}))

vi.mock("@follow/database/services/subscription", () => ({
  SubscriptionService: { reset: vi.fn(async () => {}) },
}))

const createCollectionResponseItem = (index: number) => ({
  read: true,
  feeds: {
    id: "feed-1",
    title: "Feed",
    url: "https://example.com/feed.xml",
    image: null,
    description: null,
    ownerUserId: null,
    errorAt: null,
    errorMessage: null,
    siteUrl: "https://example.com",
  },
  entries: {
    id: `entry-${index}`,
    title: `Entry ${index}`,
    url: `https://example.com/${index}`,
    description: null,
    guid: `entry-${index}`,
    author: null,
    authorUrl: null,
    authorAvatar: null,
    insertedAt: "2026-03-01T00:00:00.000Z",
    publishedAt: "2026-02-01T00:00:00.000Z",
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: null,
  },
  collections: {
    createdAt: `2026-03-${String(index).padStart(2, "0")}T00:00:00.000Z`,
  },
})

describe("entrySyncServices.fetchEntries", () => {
  const inboxListEntriesMock = vi.fn()
  const listEntriesMock = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    entryGetManyMock.mockResolvedValue([])
    entryUpsertManyMock.mockImplementation(async () => {})
    collectionUpsertManyMock.mockImplementation(async () => {})
    collectionDeleteManyMock.mockImplementation(async () => {})
    feedUpsertManyMock.mockImplementation(async () => {})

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
    useCollectionStore.setState({ collections: {} })
    useFeedStore.setState({ feeds: {} })
    apiContext.provide({
      entries: {
        inbox: {
          list: inboxListEntriesMock,
        },
        list: listEntriesMock,
      },
    } as unknown as FollowAPI)
  })

  it("keeps known collection entries when the first collection page can have more pages", async () => {
    useCollectionStore.setState({
      collections: Object.fromEntries(
        Array.from({ length: 25 }, (_, index) => {
          const entryId = `entry-${index + 1}`
          return [
            entryId,
            {
              entryId,
              feedId: "feed-1",
              view: FeedViewType.Articles,
              createdAt: `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
            },
          ]
        }),
      ),
    })
    listEntriesMock.mockResolvedValue({
      data: Array.from({ length: 20 }, (_, index) => createCollectionResponseItem(index + 6)),
    })

    await entrySyncServices.fetchEntries({
      feedId: "collections",
      view: FeedViewType.Articles,
      limit: 20,
    })

    expect(Object.keys(useCollectionStore.getState().collections)).toHaveLength(25)
    expect(useCollectionStore.getState().collections["entry-1"]).toBeDefined()
  })

  it("takes stars away only from entries of the timeline that have none at the server", async () => {
    const star = { feedId: "feed-1", view: FeedViewType.Articles, createdAt: "" }
    useCollectionStore.setState({
      collections: Object.fromEntries(
        ["entry-1", "entry-2"].map((entryId) => [entryId, { ...star, entryId }]),
      ),
    })
    const [first, second] = [1, 2].map((index) => {
      const { collections: _, ...item } = createCollectionResponseItem(index)
      return item
    })
    listEntriesMock.mockResolvedValue({ data: [{ ...first, from: ["feed"] }, second] })

    await entrySyncServices.fetchEntries({ feedId: "feed-1", view: FeedViewType.Articles })

    expect(Object.keys(useCollectionStore.getState().collections)).toEqual(["entry-2"])
    expect(collectionDeleteManyMock).toHaveBeenCalledExactlyOnceWith(["entry-1"])
  })

  it("says when a page was asked for, not when it came", async () => {
    vi.useFakeTimers({ now: 1000 })
    listEntriesMock.mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(5000)
      return { data: [] }
    })

    const page = await entrySyncServices.fetchEntries({ view: FeedViewType.Articles })

    expect(page.requestedAt).toBe(1000)

    // By the clock of the server, once it has named one
    let answer!: (ctx: { response: Response }) => Response
    trackServerTime({ addResponseInterceptor: (interceptor) => (answer = interceptor) })
    listEntriesMock.mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(5000)
      const date = "Sun, 01 Mar 2026 12:00:05 GMT"
      answer({ response: new Response(null, { headers: { date } }) })
      return { data: [] }
    })
    const { requestedAt } = await entrySyncServices.fetchEntries({ view: FeedViewType.Articles })
    expect(requestedAt).toBe(Date.parse("2026-03-01T12:00:00.000Z"))
    vi.useRealTimers()
  })

  it("uses the forward cursor when entries are sorted oldest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      feedId: "feed-1",
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      feedId: "feed-1",
      publishedBefore: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedAfter")
  })

  it("uses the forward cursor for oldest-first unread list timelines", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      listId: "list-1",
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      listId: "list-1",
      publishedBefore: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedAfter")
  })

  it("forces all-content timelines to newest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      feedId: "feed-1",
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      feedId: "feed-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
  })

  it("uses the backward cursor when entries are sorted newest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      feedId: "feed-1",
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      feedId: "feed-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
  })

  it("forces inbox entries to newest first", async () => {
    inboxListEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      inboxId: "inbox-1",
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(inboxListEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      inboxId: "inbox-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
    })
    expect(inboxListEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
    expect(inboxListEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("sortOrder")
  })

  it("uses the backward cursor when inbox entries are sorted newest first", async () => {
    inboxListEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      inboxId: "inbox-1",
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })

    expect(inboxListEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      inboxId: "inbox-1",
      publishedAfter: "2026-03-01T00:00:00.000Z",
    })
    expect(inboxListEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
    expect(inboxListEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("sortOrder")
  })

  describe("while nobody is signed in", () => {
    // To a visitor every entry is read, and none has a star. Both devices know better here
    const visitorItem = () => {
      const { collections: _, ...item } = createCollectionResponseItem(1)
      return { ...item, from: ["feed"] }
    }
    const load = async () => {
      useCollectionStore.setState({
        collections: {
          "entry-1": {
            entryId: "entry-1",
            feedId: "feed-1",
            view: FeedViewType.Articles,
            createdAt: "2026-03-01T00:00:00.000Z",
          },
        },
      })
      entryGetManyMock.mockResolvedValue([{ id: "entry-1", read: false }])
      listEntriesMock.mockResolvedValue({ data: [visitorItem()] })
      await entrySyncServices.fetchEntries({ view: FeedViewType.Articles })
      return {
        read: useEntryStore.getState().data["entry-1"]?.read,
        isStarred: "entry-1" in useCollectionStore.getState().collections,
      }
    }

    beforeEach(() => {
      clearAccountInSession()
      return () => {
        clearAccountInSession()
        useUserStore.setState({ whoami: null })
      }
    })

    it("changes nothing that the device knows of an account whose session has ended", async () => {
      startSessionCheck().confirm("user-1")
      expect(await load()).toEqual({ read: false, isStarred: true })
      expect(collectionDeleteManyMock).not.toHaveBeenCalled()
      expect(entryUpsertManyMock).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: "entry-1", read: false }),
      ])
    })

    it("takes what the server says once the account is signed in again", async () => {
      startSessionCheck().confirm("user-1")
      useUserStore.setState({ whoami: { id: "user-1" } as never })
      expect(await load()).toEqual({ read: true, isStarred: false })
    })

    it("takes what the server says where nobody has ever signed in", async () => {
      expect(await load()).toEqual({ read: true, isStarred: false })
    })
  })

  describe("with the page of the starred entries", () => {
    const { All, Articles, Videos } = FeedViewType
    const star = (index: number, view: FeedViewType, feedId = "feed-1") => ({
      entryId: `entry-${index}`,
      feedId,
      view,
      createdAt: `2026-03-0${index}T00:00:00.000Z`,
    })
    const load = async (view: FeedViewType, indexes: number[], options: object = {}) => {
      listEntriesMock.mockResolvedValue({ data: indexes.map(createCollectionResponseItem) })
      await entrySyncServices.fetchEntries({ view, isCollection: true, ...options })
    }
    const setStars = (...stars: ReturnType<typeof star>[]) =>
      useCollectionStore.setState({
        collections: Object.fromEntries(stars.map((one) => [one.entryId, one])),
      })
    const getStars = () =>
      Object.values(useCollectionStore.getState().collections)
        .map(({ entryId, view }) => [entryId, view])
        .sort()

    beforeEach(async () => {
      await subscriptionActions.reset()
      subscriptionActions.upsertManyInSession([
        {
          feedId: "feed-1",
          listId: null,
          inboxId: null,
          userId: "user-1",
          view: Videos,
          isPrivate: false,
          hideFromTimeline: null,
          title: null,
          category: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          type: "feed",
        },
      ])
    })

    it("takes away the stars that its view has lost, and none of other views", async () => {
      setStars(star(1, Articles), star(2, Articles), star(3, Videos))
      await load(Articles, [1])
      expect(getStars()).toEqual([
        ["entry-1", Articles],
        ["entry-3", Videos],
      ])
      expect(collectionDeleteManyMock).toHaveBeenCalledExactlyOnceWith(["entry-2"])
      expect(collectionUpsertManyMock).toHaveBeenCalledExactlyOnceWith([star(1, Articles)])
    })

    it("takes away all of its view if none is left, and of all views on the page for all", async () => {
      setStars(star(1, Articles), star(2, Videos))
      await load(Articles, [])
      expect(getStars()).toEqual([["entry-2", Videos]])
      expect(collectionDeleteManyMock).toHaveBeenLastCalledWith(["entry-1"])
      await load(All, [])
      expect(getStars()).toEqual([])
      expect(collectionDeleteManyMock).toHaveBeenLastCalledWith(["entry-2"])
    })

    it("does not take any away if it may not have all of them", async () => {
      setStars(star(1, Articles), star(2, Articles))
      await load(Articles, [1], { limit: 1 })
      await load(Articles, [1], { pageParam: "2026-03-01T00:00:00.000Z" })
      // It leaves out those of private feeds then
      await load(Articles, [1], { excludePrivate: true })
      expect(getStars()).toHaveLength(2)
      expect(collectionDeleteManyMock).not.toHaveBeenCalled()
    })

    it("does not say on the page for all views which one a star is in", async () => {
      setStars(star(1, Articles))
      await load(All, [1, 2])
      expect(getStars()).toEqual([
        // The device knows it, or else it is that of the feed
        ["entry-1", Articles],
        ["entry-2", Videos],
      ])
    })

    it("does not say that an entry is read which the device knows to be unread", async () => {
      entryGetManyMock.mockResolvedValue([
        { id: "entry-1", read: false },
        { id: "entry-2", read: true },
      ])
      await load(Articles, [1, 2, 3])
      const { data } = useEntryStore.getState()
      expect([data["entry-1"]?.read, data["entry-2"]?.read, data["entry-3"]?.read]).toEqual([
        false,
        true,
        true,
      ])
      expect(entryUpsertManyMock).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: "entry-1", read: false }),
        expect.objectContaining({ id: "entry-2", read: true }),
        expect.objectContaining({ id: "entry-3", read: true }),
      ])

      // What was only loaded in this session counts as well
      entryGetManyMock.mockResolvedValue([])
      await load(Articles, [1])
      expect(useEntryStore.getState().data["entry-1"]?.read).toBe(false)

      // All other pages do know it
      listEntriesMock.mockResolvedValue({ data: [createCollectionResponseItem(1)] })
      await entrySyncServices.fetchEntries({ view: Articles })
      expect(useEntryStore.getState().data["entry-1"]?.read).toBe(true)
    })

    it("has nothing to do with the view of the timeline that a starred entry is in", async () => {
      setStars(star(1, Articles))
      listEntriesMock.mockResolvedValue({ data: [1, 2].map(createCollectionResponseItem) })
      await entrySyncServices.fetchEntries({ view: All })
      expect(getStars()).toEqual([
        ["entry-1", Articles],
        ["entry-2", Videos],
      ])
    })
  })

  describe("that takes long", () => {
    const { Articles } = FeedViewType
    /** Asks for a list, and gives the way to answer it. */
    const ask = (options: object = {}) => {
      let answer!: (value: object) => void
      listEntriesMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      const loaded = entrySyncServices.fetchEntries({ view: Articles, ...options })
      return async (...entries: { index: number; read?: boolean; isStarred?: boolean }[]) => {
        const data = entries.map(({ index, read = false, isStarred = false }) => {
          const { collections, ...item } = createCollectionResponseItem(index)
          return { ...item, read, from: ["feed"], ...(isStarred && { collections }) }
        })
        answer({ data })
        await loaded
      }
    }
    const star = (index: number) => ({
      entryId: `entry-${index}`,
      feedId: "feed-1",
      view: Articles,
      createdAt: "2026-03-01T00:00:00.000Z",
    })
    const isRead = (index: number) => useEntryStore.getState().data[`entry-${index}`]?.read
    const getStars = () => Object.keys(useCollectionStore.getState().collections).sort()

    it("does not undo what the change log has said since", async () => {
      await ask()({ index: 1 }, { index: 2, read: true }, { index: 4, isStarred: true })
      const answer = ask()
      await unreadActions.applyConfirmedReads(["entry-1"], true)
      await unreadActions.applyConfirmedReads(["entry-2"], false)
      await collectionActions.applyConfirmedStar("entry-3", star(3))
      await collectionActions.applyConfirmedStar("entry-4", null)
      collectionDeleteManyMock.mockClear()
      collectionUpsertManyMock.mockClear()

      await answer(
        { index: 1 },
        { index: 2, read: true },
        { index: 3 },
        { index: 4, isStarred: true },
      )
      expect([isRead(1), isRead(2)]).toEqual([true, false])
      expect(getStars()).toEqual(["entry-3"])
      // Nor in the database, as no row will come to mend it
      expect(entryUpsertManyMock.mock.lastCall![0]).toMatchObject([
        { id: "entry-1", read: true },
        { id: "entry-2", read: false },
        { id: "entry-3", read: false },
        { id: "entry-4", read: false },
      ])
      expect(collectionDeleteManyMock).not.toHaveBeenCalled()
      expect(collectionUpsertManyMock.mock.calls.flat(2)).toEqual([])
    })

    it("does not undo it either if it changed nothing here, as after an own change", async () => {
      await ask()({ index: 1, read: true }, { index: 2, isStarred: true })
      const answer = ask()
      await unreadActions.applyConfirmedReads(["entry-1"], true)
      await collectionActions.applyConfirmedStar("entry-2", star(2))
      await answer({ index: 1 }, { index: 2 })
      expect(isRead(1)).toBe(true)
      expect(getStars()).toEqual(["entry-2"])
    })

    it("does not undo it for an entry that only this list has", async () => {
      const answer = ask()
      await unreadActions.applyConfirmedReads(["entry-1"], true)
      await answer({ index: 1 })
      expect(isRead(1)).toBe(true)
    })

    it("counts for everything else, also of the same entry", async () => {
      await unreadActions.applyConfirmedReads(["entry-2"], true)
      const answer = ask()
      await unreadActions.applyConfirmedReads(["entry-1"], true)
      await collectionActions.applyConfirmedStar("entry-2", star(2))
      await answer({ index: 1, isStarred: true }, { index: 2 })
      expect([isRead(1), isRead(2)]).toEqual([true, false])
      expect(getStars()).toEqual(["entry-1", "entry-2"])
    })

    it("does not take away stars on the page of all of them that have come since", async () => {
      await collectionActions.applyConfirmedStar("entry-1", star(1))
      const answer = ask({ isCollection: true })
      await collectionActions.applyConfirmedStar("entry-2", star(2))
      await answer()
      expect(getStars()).toEqual(["entry-2"])
    })

    it("does not undo what a list has said that was asked for later", async () => {
      const answerFirst = ask()
      const answerSecond = ask({ feedId: "feed-1" })
      await answerSecond({ index: 1, read: true }, { index: 2, isStarred: true }, { index: 3 })
      await answerFirst({ index: 1 }, { index: 2 }, { index: 3, isStarred: true })
      expect([isRead(1), isRead(2)]).toEqual([true, false])
      expect(getStars()).toEqual(["entry-2"])

      // The other way round the last one counts
      const answerThird = ask()
      const answerFourth = ask({ feedId: "feed-1" })
      await answerThird({ index: 1 }, { index: 2 })
      await answerFourth({ index: 1, read: true }, { index: 2, isStarred: true })
      expect(isRead(1)).toBe(true)
      expect(getStars()).toEqual(["entry-2"])
    })

    it("counts as well after a page of stars, which does not know what is read", async () => {
      await ask()({ index: 1 })
      const answerFirst = ask()
      const answerStars = ask({ isCollection: true })
      await answerStars({ index: 1, read: true, isStarred: true })
      await answerFirst({ index: 1, read: true })
      expect(isRead(1)).toBe(true)
      expect(getStars()).toEqual(["entry-1"])
    })
  })

  it("forces collection queries to newest first", async () => {
    listEntriesMock.mockResolvedValue({ data: [] })

    await entrySyncServices.fetchEntries({
      isCollection: true,
      read: false,
      pageParam: "2026-03-01T00:00:00.000Z",
      sortOrder: "asc",
    })

    expect(listEntriesMock.mock.calls[0]?.[0]).toMatchObject({
      isCollection: true,
      publishedAfter: "2026-03-01T00:00:00.000Z",
      sortOrder: "desc",
    })
    expect(listEntriesMock.mock.calls[0]?.[0]).not.toHaveProperty("publishedBefore")
  })
})
