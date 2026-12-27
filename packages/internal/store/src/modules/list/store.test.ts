import { FeedViewType } from "@follow/constants"
import { FollowAPIError } from "@follow-app/client-sdk"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { apiContext, queryClientContext } from "../../context"
import { clearAccountInSession, startSessionCheck } from "../../sync/account"
import { registerSyncEngine } from "../../sync/sync-status"
import { transactionQueue } from "../../sync/transaction-queue"
import type { FollowAPI } from "../../types"
import {
  subscriptionActions,
  subscriptionSyncService,
  useSubscriptionStore,
} from "../subscription/store"
import type { SubscriptionModel } from "../subscription/types"
import { unreadActions, useUnreadStore } from "../unread/store"
import { useUserStore } from "../user/store"
import { listActions, listSyncServices, useListStore } from "./store"
import type { ListModel } from "./types"

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  removeFeed: vi.fn(),
  readsGet: vi.fn(),
  subscriptionUpdate: vi.fn(),
  subscriptionDelete: vi.fn(),
  deleteListRow: vi.fn(async () => {}),
  deleteSubscriptionRows: vi.fn(async () => {}),
}))

vi.mock("@follow/database/services/list", () => ({
  ListService: {
    upsertMany: vi.fn(async () => {}),
    deleteList: mocks.deleteListRow,
    reset: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/subscription", () => ({
  SubscriptionService: {
    upsertMany: vi.fn(async () => {}),
    delete: mocks.deleteSubscriptionRows,
    reset: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/unread", () => ({
  UnreadService: { upsertMany: vi.fn(async () => {}), reset: vi.fn(async () => {}) },
}))

vi.mock("@follow/database/services/sync-transaction", () => ({
  SyncTransactionService: { insert: vi.fn(async () => {}), deleteMany: vi.fn(async () => {}) },
}))

vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  },
}))

const { Articles, Videos } = FeedViewType

const list = {
  id: "list-1",
  type: "list",
  title: "Reading",
  description: null,
  image: null,
  view: Articles,
  feedIds: ["feed-1", "feed-2"],
  userId: "user-1",
  ownerUserId: "user-1",
  fee: 0,
} as unknown as ListModel

const subscription: SubscriptionModel = {
  feedId: null,
  listId: list.id,
  inboxId: null,
  userId: "user-1",
  view: Articles,
  isPrivate: false,
  hideFromTimeline: null,
  title: null,
  category: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  type: "list",
}

const getList = () => useListStore.getState().lists[list.id]
const getSubscription = () => useSubscriptionStore.getState().data[list.id]

describe("listSyncServices", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    transactionQueue.clearInSession()
    clearAccountInSession()
    startSessionCheck().confirm("user-1")
    useUserStore.setState((state) => ({ ...state, whoami: { id: "user-1" } as never }))
    queryClientContext.provide(new QueryClient())
    mocks.removeFeed.mockResolvedValue({ code: 0 })
    mocks.readsGet.mockResolvedValue({ code: 0, data: { "feed-1": 3 } })
    apiContext.provide({
      lists: {
        create: mocks.create,
        update: mocks.update,
        delete: mocks.delete,
        removeFeed: mocks.removeFeed,
      },
      subscriptions: { update: mocks.subscriptionUpdate, delete: mocks.subscriptionDelete },
      reads: { get: mocks.readsGet },
    } as unknown as FollowAPI)

    await Promise.all([subscriptionActions.reset(), listActions.reset()])
    subscriptionActions.upsertManyInSession([
      subscription,
      { ...subscription, listId: null, feedId: "feed-1", type: "feed" },
    ])
    useListStore.setState({ lists: { [list.id]: list }, listIds: [list.id] })
    unreadActions.upsertManyInSession(
      [
        { id: "feed-1", count: 3 },
        { id: "feed-2", count: 5 },
      ],
      { reset: true },
    )
  })

  afterEach(() => {
    registerSyncEngine(null)
    transactionQueue.clearInSession()
  })

  it("counts the unread entries again after a feed was taken out of a list", async () => {
    await listSyncServices.removeFeedFromFeedList({ listId: list.id, feedId: "feed-2" })

    expect(mocks.removeFeed).toHaveBeenCalledWith({ listId: list.id, feedId: "feed-2" })
    expect(getList()?.feedIds).toEqual(["feed-1"])
    // The server took the feed's entries out of the timeline
    await vi.waitFor(() => expect(mocks.readsGet).toHaveBeenCalledTimes(1))
  })

  describe("an edit", () => {
    const edit = (changes: Partial<ListModel>) =>
      listSyncServices.updateList({
        listId: list.id,
        list: { ...list, ...changes } as ListModel & { title: string },
      })

    it("is one request with what was changed, and shows with the answer", async () => {
      mocks.update.mockImplementation(async () => {
        expect(getList()).toEqual(list)
        expect(getSubscription()?.view).toBe(Articles)
        return { code: 0, lastSyncId: 7 }
      })
      await edit({ title: "Watching", view: Videos })

      expect(mocks.update.mock.calls).toEqual([
        [{ listId: list.id, title: "Watching", view: Videos }],
      ])
      expect(getList()).toEqual({ ...list, title: "Watching", view: Videos })
      // The server moves the subscriptions to the list with it
      expect(mocks.subscriptionUpdate).not.toHaveBeenCalled()
      expect(getSubscription()?.view).toBe(Videos)
      expect(useSubscriptionStore.getState().listIdByView[Videos].has(list.id)).toBe(true)
      expect(useSubscriptionStore.getState().listIdByView[Articles].has(list.id)).toBe(false)
      // What the server says of the time before does not move it back
      await subscriptionActions.upsertMany([subscription])
      expect(getSubscription()?.view).toBe(Videos)
    })

    it("does not undo a newer one of another device that the change log has brought", async () => {
      mocks.update.mockImplementation(async () => {
        await listActions.upsertMany([{ ...list, title: "Theirs", view: Videos }])
        await subscriptionActions.patch(list.id, { view: Videos })
        transactionQueue.markSynced(12)
        return { code: 0, lastSyncId: 11 }
      })
      await edit({ title: "Watching", view: FeedViewType.Pictures })

      expect(getList()).toMatchObject({ title: "Theirs", view: Videos })
      expect(getSubscription()?.view).toBe(Videos)
    })

    it("changes nothing if it is refused", async () => {
      const error = new FollowAPIError("List title cannot be empty", 400)
      mocks.update.mockRejectedValue(error)

      await expect(edit({ title: " ", view: Videos })).rejects.toBe(error)
      expect(getList()).toEqual(list)
      expect(getSubscription()?.view).toBe(Articles)
    })

    it("is not sent if nothing was changed", async () => {
      // The desktop form has empty texts
      await edit({ description: "", image: "" })
      expect(mocks.update).not.toHaveBeenCalled()
    })
  })

  describe("a deletion", () => {
    it("is one request, which ends the subscription as well", async () => {
      mocks.delete.mockImplementation(async () => {
        expect(getList()).toEqual(list)
        expect(getSubscription()).toBeDefined()
        return { code: 0, lastSyncId: 7 }
      })
      await listSyncServices.deleteList(list.id)

      expect(mocks.delete.mock.calls).toEqual([[{ listId: list.id }]])
      expect(mocks.subscriptionDelete).not.toHaveBeenCalled()
      expect(getList()).toBeUndefined()
      expect(getSubscription()).toBeUndefined()
      expect(mocks.deleteListRow).toHaveBeenCalledWith(list.id)
      expect(mocks.deleteSubscriptionRows).toHaveBeenCalledWith([`list/${list.id}`])
      // The other feed is followed besides the list
      expect(useUnreadStore.getState().data).toEqual({ "feed-1": 3, "feed-2": 0 })
    })

    it("changes nothing if it fails", async () => {
      const error = new TypeError("Failed to fetch")
      mocks.delete.mockRejectedValue(error)

      await expect(listSyncServices.deleteList(list.id)).rejects.toBe(error)
      expect(getList()).toEqual(list)
      expect(getSubscription()).toBeDefined()
      expect(mocks.deleteListRow).not.toHaveBeenCalled()
    })

    it("is as good as done if the list is gone already", async () => {
      mocks.delete.mockRejectedValue(new FollowAPIError("List not found", 404))
      await listSyncServices.deleteList(list.id)
      expect(getList()).toBeUndefined()
      expect(getSubscription()).toBeUndefined()
    })

    it("waits for the changes that were made before it", async () => {
      const sent: string[] = []
      const answer = (name: string) => async () => {
        sent.push(name)
        return { code: 0 }
      }
      mocks.subscriptionUpdate.mockImplementation(answer("edit"))
      mocks.delete.mockImplementation(answer("delete"))
      await subscriptionSyncService.edit({ ...subscription, title: "Mine" })
      await listSyncServices.deleteList(list.id)
      expect(sent).toEqual(["edit", "delete"])
    })
  })

  describe("a new list", () => {
    const form = { title: "Mine", description: null, image: null, view: Articles }
    const created = { ...list, id: "list-2", title: "Mine", feedIds: [] }
    const lost = new TypeError("Failed to fetch")
    /** What the change log brings when it is asked, and how often it was. */
    let log: ListModel[] = []
    const catchUp = vi.fn()

    const create = () => listSyncServices.createList({ list: form })
    const getMine = () =>
      Object.values(useListStore.getState().lists).filter(({ title }) => title === "Mine")

    beforeEach(() => {
      log = []
      mocks.create.mockRejectedValue(lost)
      catchUp.mockImplementation(async () => {
        await listActions.upsertMany(log)
        return true
      })
      registerSyncEngine({ catchUp } as never)
    })

    it("is there if the change log has it, although the answer was lost", async () => {
      log = [created]
      await create()
      expect(getMine()).toEqual([created])
      expect(mocks.create).toHaveBeenCalledTimes(1)
    })

    it("is there if it was too new for the change log at first", async () => {
      catchUp.mockResolvedValueOnce(true)
      log = [created]
      await create()
      expect(getMine()).toEqual([created])
      expect(catchUp).toHaveBeenCalledTimes(2)
    })

    it("fails at once if the change log cannot be fetched either", async () => {
      catchUp.mockResolvedValue(false)
      await expect(create()).rejects.toBe(lost)
      expect(catchUp.mock.calls).toEqual([[0]])
    })

    it("is looked for once more before it is sent again", async () => {
      await expect(create()).rejects.toBe(lost)

      log = [created]
      await create()
      expect(getMine()).toEqual([created])
      expect(mocks.create).toHaveBeenCalledTimes(1)
    })

    it("is sent again if it never arrived", async () => {
      await expect(create()).rejects.toBe(lost)

      mocks.create.mockResolvedValue({ code: 0, data: { ...created, owner: null } })
      await create()
      expect(getMine().map(({ id }) => id)).toEqual(["list-2"])
      expect(mocks.create).toHaveBeenCalledTimes(2)

      // Another one of the same name is made on purpose
      mocks.create.mockResolvedValue({ code: 0, data: { ...created, id: "list-3", owner: null } })
      await create()
      expect(getMine().map(({ id }) => id)).toEqual(["list-2", "list-3"])
    })

    it.each([
      { name: "of the same name that was there before", other: { ...created, id: "older" } },
      { name: "of somebody else", other: { ...created, ownerUserId: "user-2" }, isNew: true },
      { name: "in another view", other: { ...created, view: Videos }, isNew: true },
    ])("is not mistaken for one $name", async ({ other, isNew }) => {
      if (isNew) log = [other]
      else await listActions.upsertMany([other])
      await expect(create()).rejects.toBe(lost)
    })

    it("is not looked for if the server refused it", async () => {
      const error = new FollowAPIError("List limit exceeded", 402)
      mocks.create.mockRejectedValue(error)
      log = [created]
      await expect(create()).rejects.toBe(error)
      expect(getMine()).toEqual([])
    })
  })
})
