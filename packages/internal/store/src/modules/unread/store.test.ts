import { FeedViewType } from "@follow/constants"
import { FollowAPIError } from "@follow-app/client-sdk"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { apiContext } from "../../context"
import { clearAccountInSession, startSessionCheck } from "../../sync/account"
import type { SyncEngineHandle } from "../../sync/sync-status"
import { registerSyncEngine, setSyncEngineActive } from "../../sync/sync-status"
import { transactionQueue } from "../../sync/transaction-queue"
import type { FollowAPI } from "../../types"
import { entryActions, useEntryStore } from "../entry/store"
import type { EntryModel } from "../entry/types"
import { useInboxStore } from "../inbox/store"
import { useSubscriptionStore } from "../subscription/store"
import { unreadActions, unreadSyncService, useUnreadStore } from "./store"

const { entryPatchManyMock, unreadUpsertManyMock } = vi.hoisted(() => ({
  entryPatchManyMock: vi.fn(),
  unreadUpsertManyMock: vi.fn(),
}))

vi.mock("@follow/database/services/entry", () => ({
  EntryService: {
    patchMany: entryPatchManyMock,
  },
}))

vi.mock("@follow/database/services/unread", () => ({
  UnreadService: {
    getUnreadAll: vi.fn(),
    reset: vi.fn(),
    upsertMany: unreadUpsertManyMock,
  },
}))

vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    reset: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/sync-transaction", () => ({
  SyncTransactionService: {
    insert: vi.fn(async () => {}),
    deleteMany: vi.fn(async () => {}),
    getAll: vi.fn(async () => []),
    reset: vi.fn(async () => {}),
  },
}))

/** Counters as the server confirmed them, which is what a hydrated client starts from. */
const seedUnread = (counts: Record<string, number>) => {
  unreadActions.upsertManyInSession(
    Object.entries(counts).map(([id, count]) => ({ id, count })),
    { reset: true },
  )
}

const flushQueue = async () => {
  await vi.advanceTimersByTimeAsync(100)
  await transactionQueue.whenIdle()
}

const createEntry = (
  id: string,
  feedId: string,
  read = false,
  publishedAt = new Date("2026-01-01T00:00:00.000Z"),
): EntryModel => ({
  id,
  guid: `${id}-guid`,
  insertedAt: new Date("2026-01-01T00:00:00.000Z"),
  publishedAt,
  feedId,
  read,
})

describe("unreadSyncService", () => {
  const markAsReadMock = vi.fn()
  const markAllAsReadMock = vi.fn()
  const markAsUnreadMock = vi.fn()
  const getUnreadMock = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    transactionQueue.clearInSession()
    // Signed in as the account the local data belongs to.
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
    seedUnread({})
    apiContext.provide({
      reads: {
        markAllAsRead: markAllAsReadMock,
        markAsRead: markAsReadMock,
        markAsUnread: markAsUnreadMock,
        get: getUnreadMock,
      },
    } as unknown as FollowAPI)
  })

  afterEach(() => {
    transactionQueue.clearInSession()
    setSyncEngineActive(false)
    vi.useRealTimers()
  })

  it("marks multiple feed entries as read with one request and one local patch", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
      entry2: createEntry("entry2", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 2 })
    markAsReadMock.mockResolvedValue({ data: null })

    await unreadSyncService.markEntriesAsRead(["entry1", "entry2"])
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useUnreadStore.getState().data.feed1).toBe(0)
    expect(markAsReadMock).not.toHaveBeenCalled()

    await flushQueue()

    expect(markAsReadMock).toHaveBeenCalledTimes(1)
    expect(markAsReadMock).toHaveBeenCalledWith({
      entryIds: ["entry1", "entry2"],
      isInbox: false,
    })
    expect(entryPatchManyMock).toHaveBeenCalledTimes(1)
    expect(entryPatchManyMock).toHaveBeenCalledWith({
      entry: { read: true },
      entryIds: ["entry1", "entry2"],
    })
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useEntryStore.getState().data.entry2?.read).toBe(true)
    expect(useUnreadStore.getState().data.feed1).toBe(0)
  })

  it("optimistically decrements unread count for time-limited batch reads", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1", false, new Date("2026-01-01T00:05:00.000Z")),
      entry2: createEntry("entry2", "feed1", false, new Date("2026-01-01T00:03:00.000Z")),
      entry3: createEntry("entry3", "feed1", false, new Date("2026-01-01T00:01:00.000Z")),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 3 })

    let resolveMarkAllAsRead!: (value: { data: { read: Record<string, number> } }) => void
    markAllAsReadMock.mockReturnValue(
      new Promise((resolve) => {
        resolveMarkAllAsRead = resolve
      }),
    )

    await unreadSyncService.markBatchAsRead({
      view: FeedViewType.Articles,
      filter: {
        feedIdList: ["feed1"],
      },
      time: {
        startTime: new Date("2026-01-01T00:02:00.000Z").getTime(),
        endTime: new Date("2026-01-01T00:06:00.000Z").getTime(),
      },
      excludePrivate: false,
    })

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useEntryStore.getState().data.entry2?.read).toBe(true)
    expect(useEntryStore.getState().data.entry3?.read).toBe(false)
    expect(useUnreadStore.getState().data.feed1).toBe(1)

    await vi.advanceTimersByTimeAsync(100)
    expect(markAllAsReadMock).toHaveBeenCalledTimes(1)
    resolveMarkAllAsRead({ data: { read: { feed1: 2 } } })
    await transactionQueue.whenIdle()

    expect(useUnreadStore.getState().data.feed1).toBe(1)
    expect(entryPatchManyMock).toHaveBeenCalledWith({
      feedIds: ["feed1"],
      entry: { read: true },
      time: {
        startTime: new Date("2026-01-01T00:02:00.000Z").getTime(),
        endTime: new Date("2026-01-01T00:06:00.000Z").getTime(),
      },
    })
  })

  it("leaves the mails unread when Articles is marked read, as its list has none", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
      mail1: { ...createEntry("mail1", "feed1"), feedId: null, inboxHandle: "inbox1" },
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    useSubscriptionStore.setState((state) => ({
      ...state,
      feedIdByView: { ...state.feedIdByView, [FeedViewType.Articles]: new Set(["feed1"]) },
    }))
    useInboxStore.setState({
      inboxes: { inbox1: { type: "inbox", id: "inbox1", title: "Mail", secret: "" } },
    })
    seedUnread({ feed1: 1, inbox1: 1 })
    markAllAsReadMock.mockResolvedValue({ code: 0, data: { read: { feed1: 1 } } })

    await unreadSyncService.markViewAsRead(FeedViewType.Articles, false)
    await flushQueue()

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useEntryStore.getState().data.mail1?.read).toBe(false)
    expect(useUnreadStore.getState().data).toEqual({ feed1: 0, inbox1: 1 })
  })

  describe("markSeenAsRead", () => {
    const list = { view: FeedViewType.Articles, filter: { feedId: "feed1" }, excludePrivate: false }

    beforeEach(() => {
      const entries = {
        entry1: createEntry("entry1", "feed1"),
        entry2: createEntry("entry2", "feed1", true),
        entry3: createEntry("entry3", "feed1"),
      }
      useEntryStore.setState((state) => ({
        ...state,
        data: entries,
        entryIdSet: new Set(Object.keys(entries)),
      }))
      seedUnread({ feed1: 7 })
      markAllAsReadMock.mockResolvedValue({ code: 0, data: { read: {} } })
      markAsReadMock.mockResolvedValue({ code: 0 })
    })

    it("marks what the server had when the list was asked for", async () => {
      const fetchedTime = Date.parse("2026-01-02T00:00:00.000Z")
      await unreadSyncService.markSeenAsRead({
        ...list,
        entryIds: ["entry1", "entry2", "entry3"],
        fetchedTime,
      })
      await flushQueue()

      expect(markAllAsReadMock.mock.calls).toEqual([
        [
          {
            view: FeedViewType.Articles,
            feedId: "feed1",
            excludePrivate: false,
            insertedBefore: fetchedTime,
          },
        ],
      ])
      expect(markAsReadMock).not.toHaveBeenCalled()
    })

    it("marks only what is shown while the list has nothing from the server", async () => {
      await unreadSyncService.markSeenAsRead({ ...list, entryIds: ["entry1", "entry2"] })

      expect(useEntryStore.getState().data.entry1?.read).toBe(true)
      expect(useEntryStore.getState().data.entry3?.read).toBe(false)
      expect(useUnreadStore.getState().data.feed1).toBe(6)
      await flushQueue()

      expect(markAllAsReadMock).not.toHaveBeenCalled()
      // Passed by, not read: the person does not become one of the readers of the entry
      expect(markAsReadMock.mock.calls).toEqual([
        [{ entryIds: ["entry1"], isInbox: false, readHistories: [] }],
      ])
    })

    describe("above or below an entry", () => {
      const at = (time: string) => Date.parse(`2026-01-01T${time}:00.000Z`)
      const fetchedTime = at("12:00")
      const isRead = () =>
        Object.values(useEntryStore.getState().data)
          .filter((entry) => entry.read)
          .map((entry) => entry.id)

      beforeEach(() => {
        // Newest first. "late" came to the server only after the list was loaded
        const entries = Object.fromEntries(
          [
            ["newest", "11:00", "11:30"],
            ["late", "10:00", "12:30"],
            ["middle", "09:00", "09:30"],
            ["oldest", "08:00", "08:30"],
          ].map(([id, publishedAt, insertedAt]) => [
            id,
            {
              ...createEntry(id!, "feed1", false, new Date(at(publishedAt!))),
              insertedAt: new Date(at(insertedAt!)),
            },
          ]),
        )
        useEntryStore.setState((state) => ({
          ...state,
          data: entries,
          entryIdSet: new Set(Object.keys(entries)),
        }))
      })

      it.each([
        ["desc", "above", { startTime: at("09:00") + 1 }, ["newest"]],
        ["desc", "below", { endTime: at("09:00") - 1 }, ["oldest"]],
        ["asc", "above", { endTime: at("09:00") - 1 }, ["oldest"]],
        ["asc", "below", { startTime: at("09:00") + 1 }, ["newest"]],
      ] as const)(
        "leaves unread what came after a %s list was loaded and is %s",
        async (sortOrder, position, range, read) => {
          const entryIds = ["newest", "middle", "oldest"]
          await unreadSyncService.markSeenAsRead({
            ...list,
            entryIds: sortOrder === "asc" ? entryIds.toReversed() : entryIds,
            fetchedTime,
            side: { entryId: "middle", position, sortOrder },
          })
          expect(isRead()).toEqual(read)
          await flushQueue()

          expect(markAllAsReadMock.mock.calls).toEqual([
            [
              {
                view: FeedViewType.Articles,
                feedId: "feed1",
                excludePrivate: false,
                ...range,
                insertedBefore: fetchedTime,
              },
            ],
          ])
          expect(entryPatchManyMock).toHaveBeenCalledWith({
            feedIds: ["feed1"],
            entry: { read: true },
            time: { ...range, insertedBefore: fetchedTime },
          })
        },
      )

      it("marks what came late but is in the list, where a later page brought it", async () => {
        await unreadSyncService.markSeenAsRead({
          ...list,
          entryIds: ["newest", "late", "middle", "oldest"],
          fetchedTime,
        })
        expect(isRead()).toEqual(["newest", "late", "middle", "oldest"])
        await flushQueue()

        expect(markAllAsReadMock).toHaveBeenCalledTimes(1)
        expect(markAllAsReadMock.mock.calls[0]![0].insertedBefore).toBe(fetchedTime)
        expect(markAsReadMock.mock.calls).toEqual([
          [{ entryIds: ["late"], isInbox: false, readHistories: [] }],
        ])
      })

      // As all entries of a feed that dates them into the future: they get the time they came at
      it.each([
        ["above", ["same1", "same2"]],
        ["below", ["same4"]],
      ] as const)("marks what is %s and was published at the same time", async (position, ids) => {
        const entries = Object.fromEntries(
          ["same1", "same2", "same3", "same4"].map((id) => [id, createEntry(id, "feed1")]),
        )
        useEntryStore.setState((state) => ({
          ...state,
          data: entries,
          entryIdSet: new Set(Object.keys(entries)),
        }))

        await unreadSyncService.markSeenAsRead({
          ...list,
          entryIds: ["same1", "same2", "same3", "same4"],
          fetchedTime,
          side: { entryId: "same3", position, sortOrder: "desc" },
        })
        expect(isRead()).toEqual(ids)
        await flushQueue()

        expect(markAsReadMock.mock.calls).toEqual([
          [{ entryIds: ids, isInbox: false, readHistories: [] }],
        ])
      })

      it("marks what is shown above while the list has nothing from the server", async () => {
        await unreadSyncService.markSeenAsRead({
          ...list,
          entryIds: ["newest", "middle", "oldest"],
          side: { entryId: "oldest", position: "above", sortOrder: "desc" },
        })
        await flushQueue()

        expect(markAllAsReadMock).not.toHaveBeenCalled()
        expect(markAsReadMock.mock.calls).toEqual([
          [{ entryIds: ["newest", "middle"], isInbox: false, readHistories: [] }],
        ])
      })

      it("marks what is below up to the newest that is stored, as not all of it is", async () => {
        await unreadSyncService.markSeenAsRead({
          ...list,
          entryIds: ["newest", "middle"],
          side: { entryId: "newest", position: "below", sortOrder: "desc" },
        })
        await flushQueue()

        expect(markAllAsReadMock.mock.calls).toEqual([
          [
            {
              view: FeedViewType.Articles,
              feedId: "feed1",
              excludePrivate: false,
              endTime: at("11:00") - 1,
              insertedBefore: at("11:30") + 1,
            },
          ],
        ])
      })
    })

    describe("in an inbox", () => {
      const at = (time: string) => Date.parse(`2026-01-01T${time}:00.000Z`)
      const fetchedTime = at("12:00")
      const inbox = {
        ...list,
        filter: { inboxId: "inbox1" },
        entryIds: ["mail2", "mail1"],
        fetchedTime,
      }
      const sentRanges = () =>
        markAllAsReadMock.mock.calls.map(([{ view: _, inboxId, excludePrivate: __, ...range }]) => {
          expect(inboxId).toBe("inbox1")
          return range
        })

      beforeEach(() => {
        // "mail3" arrived after the list was loaded
        const mails = Object.fromEntries(
          [
            ["mail1", "10:00"],
            ["mail2", "11:00"],
            ["mail3", "13:00"],
          ].map(([id, publishedAt]) => [
            id,
            {
              ...createEntry(id!, "feed1", false, new Date(at(publishedAt!))),
              feedId: null,
              inboxHandle: "inbox1",
            },
          ]),
        )
        useEntryStore.setState((state) => ({
          ...state,
          data: mails,
          entryIdSet: new Set(Object.keys(mails)),
        }))
        seedUnread({ inbox1: 3 })
      })

      // The server knows no `insertedBefore` for an inbox, and would mark all of it
      it("leaves later mails unread by their date", async () => {
        await unreadSyncService.markSeenAsRead(inbox)
        expect(useUnreadStore.getState().data.inbox1).toBe(1)
        expect(useEntryStore.getState().data.mail3?.read).toBe(false)
        await flushQueue()

        expect(sentRanges()).toEqual([{ endTime: fetchedTime }])
      })

      it.each([
        ["above", "mail1", { startTime: at("10:00") + 1, endTime: fetchedTime }],
        ["below", "mail2", { endTime: at("11:00") - 1 }],
        // Nothing can be newer than this one and older than the list
        ["above", "mail3", undefined],
      ] as const)("does so %s %s", async (position, entryId, range) => {
        await unreadSyncService.markSeenAsRead({
          ...inbox,
          side: { entryId, position, sortOrder: "desc" },
        })
        await flushQueue()

        expect(sentRanges()).toEqual(range ? [range] : [])
      })
    })

    it("marks starred entries one by one, as the server cannot mark all of them", async () => {
      await unreadSyncService.markSeenAsRead({
        ...list,
        filter: { feedId: "collections", isCollection: true },
        entryIds: ["entry1", "entry2"],
        fetchedTime: Date.now(),
      })
      await flushQueue()

      expect(markAllAsReadMock).not.toHaveBeenCalled()
      expect(markAsReadMock.mock.calls).toEqual([
        [{ entryIds: ["entry1"], isInbox: false, readHistories: [] }],
      ])
    })

    it("still names who read what is sent along with it", async () => {
      await unreadSyncService.markEntryAsRead("entry3")
      await unreadSyncService.markSeenAsRead({ ...list, entryIds: ["entry1", "entry2"] })
      await flushQueue()

      expect(markAsReadMock.mock.calls).toEqual([
        [{ entryIds: ["entry3", "entry1"], isInbox: false, readHistories: ["entry3"] }],
      ])
    })
  })

  it("queues rapid read marks into one batched request", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
      entry2: createEntry("entry2", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 2 })
    markAsReadMock.mockResolvedValue({ data: null })

    await unreadSyncService.queueEntriesAsRead(["entry1"])
    await unreadSyncService.queueEntriesAsRead(["entry2"])

    expect(markAsReadMock).not.toHaveBeenCalled()

    await flushQueue()

    expect(markAsReadMock).toHaveBeenCalledTimes(1)
    expect(markAsReadMock).toHaveBeenCalledWith({
      entryIds: ["entry1", "entry2"],
      isInbox: false,
    })
  })

  it("keeps optimistic read marks and retries when the network is down", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 1 })
    markAsReadMock
      .mockRejectedValueOnce(new TypeError("Network request failed"))
      .mockResolvedValue({ data: null })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(0)

    expect(markAsReadMock).toHaveBeenCalledTimes(1)
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useUnreadStore.getState().data.feed1).toBe(0)
    expect(entryPatchManyMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    await transactionQueue.whenIdle()

    expect(markAsReadMock).toHaveBeenCalledTimes(2)
    expect(entryPatchManyMock).toHaveBeenCalledTimes(1)
  })

  it("rolls back read marks the server rejects", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 1 })
    markAsReadMock.mockRejectedValue(new FollowAPIError("forbidden", 403))

    await unreadSyncService.markEntriesAsRead(["entry1"])
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    expect(useUnreadStore.getState().data.feed1).toBe(0)

    await flushQueue()

    expect(useEntryStore.getState().data.entry1?.read).toBe(false)
    expect(useUnreadStore.getState().data.feed1).toBe(1)
    expect(entryPatchManyMock).not.toHaveBeenCalled()
  })

  it.each([
    ["rejects it", () => new FollowAPIError("unprocessable", 422)],
    ["rejects it and the recount fails too", () => new FollowAPIError("bad request", 400)],
  ])("restores the counts of a mark-all-read when the server %s", async (label, error) => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
      entry2: createEntry("entry2", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 17, feed2: 3 })
    markAllAsReadMock.mockRejectedValue(error())
    // The recount returns what the client already confirmed, or nothing at all.
    if (label.includes("recount fails")) {
      getUnreadMock.mockRejectedValue(new Error("fetch failed: offline"))
    } else {
      getUnreadMock.mockResolvedValue({ data: { feed1: 17, feed2: 3 } })
    }

    await unreadSyncService.markFeedAsRead("feed1")
    expect(useUnreadStore.getState().data.feed1).toBe(0)

    await flushQueue()

    expect(useUnreadStore.getState().data).toMatchObject({ feed1: 17, feed2: 3 })
    expect(useEntryStore.getState().data.entry1?.read).toBe(false)
    expect(useEntryStore.getState().data.entry2?.read).toBe(false)
  })

  it("commits the predicted effect when the server has no change log", async () => {
    const entries = { entry1: createEntry("entry1", "feed1") }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 3 })
    markAsReadMock.mockResolvedValue({ code: 0 })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await flushQueue()

    expect(useUnreadStore.getState().data.feed1).toBe(2)
    expect(unreadUpsertManyMock).toHaveBeenLastCalledWith([{ id: "feed1", count: 2 }])

    // Releasing the acknowledged transaction later must not apply or undo it again.
    await vi.advanceTimersByTimeAsync(31_000)
    transactionQueue.getOverlays()
    expect(useUnreadStore.getState().data.feed1).toBe(2)
  })

  it("leaves the counters to the change log when the server numbered the mark", async () => {
    const entries = { entry1: createEntry("entry1", "feed1") }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 3 })
    setSyncEngineActive(true)
    markAsReadMock.mockResolvedValue({ code: 0, lastSyncId: 12 })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await flushQueue()

    // Still shown as read by this client, but nothing was written as confirmed state.
    expect(useUnreadStore.getState().data.feed1).toBe(2)
    expect(unreadUpsertManyMock).not.toHaveBeenCalled()

    // The change log reports the flip before the engine moves its cursor past it.
    await unreadActions.applyConfirmedDelta({ feed1: -1 })
    expect(unreadUpsertManyMock).toHaveBeenLastCalledWith([{ id: "feed1", count: 2 }])
    transactionQueue.markSynced(12)

    expect(useUnreadStore.getState().data.feed1).toBe(2)
  })

  it("restores the counter when the server reports that a mark flipped nothing", async () => {
    const entries = { entry1: createEntry("entry1", "feed1") }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 3 })
    setSyncEngineActive(true)
    markAsReadMock.mockResolvedValue({ code: 0, lastSyncId: 12 })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await flushQueue()
    expect(useUnreadStore.getState().data.feed1).toBe(2)

    // The entry was outside the retention window: no action, so the confirmed count stands.
    transactionQueue.markSynced(12)

    expect(useUnreadStore.getState().data.feed1).toBe(3)
  })

  it("has whole feeds that were marked as read at zero for good if there is no change log", async () => {
    seedUnread({ feed1: 12, feed2: 4 })
    markAllAsReadMock.mockResolvedValue({ code: 0, data: { read: { feed1: 10 } } })
    await unreadSyncService.markFeedAsRead("feed1")
    await flushQueue()
    await vi.advanceTimersByTimeAsync(60_000)
    unreadActions.syncDisplayedCounts()

    expect(useUnreadStore.getState().data).toEqual({ feed1: 0, feed2: 4 })
    expect(unreadUpsertManyMock).toHaveBeenLastCalledWith([{ id: "feed1", count: 0 }], {
      reset: undefined,
    })
  })

  it("counts what is left after marking whole feeds as read, as the counter may have drifted", async () => {
    seedUnread({ feed1: 12, feed2: 4 })
    setSyncEngineActive(true)
    getUnreadMock.mockResolvedValue({ data: { feed2: 4 }, lastSyncId: 20 })
    markAllAsReadMock.mockResolvedValue({ code: 0, data: { read: { feed1: 10 } }, lastSyncId: 20 })

    await unreadSyncService.markFeedAsRead("feed1")
    await flushQueue()

    expect(useUnreadStore.getState().data).toMatchObject({ feed1: 0, feed2: 4 })
    expect(getUnreadMock).not.toHaveBeenCalled()

    // The local counter had drifted to 12 while the server only had 10 unread rows.
    await unreadActions.applyConfirmedDelta({ feed1: -10 })
    transactionQueue.markSynced(20)
    await vi.advanceTimersByTimeAsync(0)
    expect(getUnreadMock).toHaveBeenCalledTimes(1)
    expect(useUnreadStore.getState().data).toEqual({ feed2: 4 })
  })

  it("rebases pending read marks on top of unread counts fetched from the server", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
      entry2: createEntry("entry2", "feed2"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 3, feed2: 1 })
    markAsReadMock.mockReturnValue(new Promise(() => {}))
    getUnreadMock.mockResolvedValue({ data: { feed1: 3, feed2: 1, feed3: 4 } })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    expect(useUnreadStore.getState().data.feed1).toBe(2)

    await unreadSyncService.resetFromRemote()

    expect(useUnreadStore.getState().data).toEqual({ feed1: 2, feed2: 1, feed3: 4 })
    expect(unreadUpsertManyMock).toHaveBeenLastCalledWith(
      [
        { id: "feed1", count: 3 },
        { id: "feed2", count: 1 },
        { id: "feed3", count: 4 },
      ],
      { reset: true },
    )
  })

  it("keeps entries locally read when a stale entry fetch returns during the request", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 1 })

    let resolveMarkAsRead!: () => void
    markAsReadMock.mockReturnValue(
      new Promise((resolve) => {
        resolveMarkAsRead = () => resolve({ data: null })
      }),
    )

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await vi.advanceTimersByTimeAsync(100)
    expect(markAsReadMock).toHaveBeenCalledTimes(1)

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
    entryActions.upsertManyInSession([createEntry("entry1", "feed1")])
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)

    resolveMarkAsRead()
    await transactionQueue.whenIdle()

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
  })

  it("keeps entries locally read when a stale entry fetch returns after the request", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 1 })
    markAsReadMock.mockResolvedValue({ data: null })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await flushQueue()
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)

    entryActions.upsertManyInSession([createEntry("entry1", "feed1")])

    expect(useEntryStore.getState().data.entry1?.read).toBe(true)
  })

  it("allows remote unread after the acknowledgement grace window expires", async () => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))

    const entries = {
      entry1: createEntry("entry1", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 1 })
    markAsReadMock.mockResolvedValue({ data: null })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await flushQueue()
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)

    vi.advanceTimersByTime(31_000)
    entryActions.upsertManyInSession([createEntry("entry1", "feed1")])

    expect(useEntryStore.getState().data.entry1?.read).toBe(false)
  })

  it("stops protecting a read mark once the sync engine passed its sync id", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1"),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 1 })
    markAsReadMock.mockResolvedValue({ code: 0, lastSyncId: 12 })

    await unreadSyncService.markEntriesAsRead(["entry1"])
    await flushQueue()

    entryActions.upsertManyInSession([createEntry("entry1", "feed1")])
    expect(useEntryStore.getState().data.entry1?.read).toBe(true)

    transactionQueue.markSynced(12)
    entryActions.upsertManyInSession([createEntry("entry1", "feed1")])
    expect(useEntryStore.getState().data.entry1?.read).toBe(false)
  })

  it("keeps a pending unread mark when a stale fetch says the entry is read", async () => {
    const entries = {
      entry1: createEntry("entry1", "feed1", true),
    }
    useEntryStore.setState((state) => ({
      ...state,
      data: entries,
      entryIdSet: new Set(Object.keys(entries)),
    }))
    seedUnread({ feed1: 0 })
    markAsUnreadMock.mockReturnValue(new Promise(() => {}))

    await unreadSyncService.markEntryAsUnread("entry1")
    expect(useEntryStore.getState().data.entry1?.read).toBe(false)
    expect(useUnreadStore.getState().data.feed1).toBe(1)

    entryActions.upsertManyInSession([createEntry("entry1", "feed1", true)])
    expect(useEntryStore.getState().data.entry1?.read).toBe(false)
  })

  describe("with the sync engine", () => {
    const engine = (): SyncEngineHandle & {
      requestUnreadCalibration: ReturnType<typeof vi.fn>
      recordUnreadSnapshot: ReturnType<typeof vi.fn>
    } => ({
      ensureSynced: vi.fn(async () => true),
      catchUp: vi.fn(async () => true),
      reloadModel: vi.fn(async () => {}),
      requestUnreadCalibration: vi.fn(async () => {}),
      recordUnreadSnapshot: vi.fn(async () => {}),
      noteFailedWrite: vi.fn(),
      whenPageApplied: vi.fn(async () => {}),
      whenApplied: vi.fn(async () => {}),
    })

    afterEach(() => {
      registerSyncEngine(null)
    })

    it("recounts through the engine only when the refresh asks for it", async () => {
      const handle = engine()
      registerSyncEngine(handle)
      setSyncEngineActive(true)

      await unreadSyncService.refresh()
      expect(handle.ensureSynced).toHaveBeenCalledTimes(1)
      expect(handle.requestUnreadCalibration).not.toHaveBeenCalled()
      expect(getUnreadMock).not.toHaveBeenCalled()

      await unreadSyncService.refresh({ calibrate: true })
      expect(handle.requestUnreadCalibration).toHaveBeenCalledExactlyOnceWith({ isByHand: true })
      expect(getUnreadMock).not.toHaveBeenCalled()
    })

    it("tells the engine which sync id a snapshot reflects", async () => {
      const handle = engine()
      registerSyncEngine(handle)
      setSyncEngineActive(true)
      getUnreadMock.mockResolvedValue({ data: { feed1: 2 }, lastSyncId: 42 })

      await unreadSyncService.resetFromRemote({ fallbackSyncId: 7 })
      expect(handle.recordUnreadSnapshot).toHaveBeenCalledWith(42)

      // Without an id in the answer the caller's fallback stands in.
      getUnreadMock.mockResolvedValue({ data: { feed1: 2 } })
      await unreadSyncService.resetFromRemote({ fallbackSyncId: 7 })
      expect(handle.recordUnreadSnapshot).toHaveBeenLastCalledWith(7)

      // A snapshot that changes nothing is still a snapshot.
      handle.recordUnreadSnapshot.mockClear()
      await unreadSyncService.resetFromRemote()
      expect(handle.recordUnreadSnapshot).not.toHaveBeenCalled()
      expect(useUnreadStore.getState().data).toEqual({ feed1: 2 })
    })
  })
})
