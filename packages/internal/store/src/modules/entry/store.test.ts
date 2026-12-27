import { FeedViewType } from "@follow/constants"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { apiContext } from "../../context"
import { trackServerTime } from "../../sync/server-clock"
import type { FollowAPI } from "../../types"
import { useCollectionStore } from "../collection/store"
import { useFeedStore } from "../feed/store"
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
