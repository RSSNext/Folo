import { ListService } from "@follow/database/services/list"
import type { WithLastSyncId } from "@follow-app/client-sdk"
import { FollowAPIError } from "@follow-app/client-sdk"

import { api } from "../../context"
import type { Hydratable, Resetable } from "../../lib/base"
import { createImmerSetter, createTransaction, createZustandStore } from "../../lib/helper"
import { apiMorph } from "../../morph/api"
import { storeDbMorph } from "../../morph/store-db"
import { catchUpThroughEngine } from "../../sync/sync-status"
import { classifyTransactionError, transactionQueue } from "../../sync/transaction-queue"
import { feedActions } from "../feed/store"
import {
  sendSubscriptionChanges,
  subscriptionActions,
  subscriptionSyncService,
} from "../subscription/store"
import { unreadSyncService } from "../unread/store"
import { whoami } from "../user/getters"
import type { CreateListModel, ListModel } from "./types"

type ListId = string
interface ListState {
  lists: Record<ListId, ListModel>
  listIds: ListId[]
}

const defaultState: ListState = {
  lists: {},
  listIds: [],
}

export const useListStore = createZustandStore<ListState>("list")(() => defaultState)

const get = useListStore.getState
const set = useListStore.setState
const immerSet = createImmerSetter(useListStore)

const FRESH_LIST_DELAY_MS = 1500

/** New lists that got no answer, each with the lists that were known before it was sent */
const unansweredLists = new Map<string, Set<ListId>>()

const getUnansweredKey = ({ title, view }: Pick<ListModel, "title" | "view">) =>
  JSON.stringify([title.trim(), view])

class ListActions implements Hydratable, Resetable {
  async hydrate() {
    const lists = await ListService.getListAll()
    listActions.upsertManyInSession(
      lists.map((list) => ({
        ...list,
        feedIds: JSON.parse(list.feedIds || "[]") as string[],
        type: "list" as const,
      })),
    )
  }

  upsertManyInSession(lists: ListModel[]) {
    const state = get()

    set({
      ...state,
      lists: { ...state.lists, ...Object.fromEntries(lists.map((list) => [list.id, list])) },
      listIds: [...state.listIds, ...lists.map((list) => list.id)],
    })
  }

  removeInSession(listId: ListId) {
    immerSet((draft) => {
      delete draft.lists[listId]
      draft.listIds = draft.listIds.filter((id) => id !== listId)
    })
  }

  async upsertMany(lists: ListModel[]) {
    const tx = createTransaction()
    tx.store(() => {
      this.upsertManyInSession(lists)
    })

    tx.persist(() => {
      return ListService.upsertMany(lists.map((list) => storeDbMorph.toListSchema(list)))
    })
    await tx.run()
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      unansweredLists.clear()
      set(defaultState)
    })

    tx.persist(() => {
      return ListService.reset()
    })

    await tx.run()
  }
}

export const listActions = new ListActions()

/** The fields that a form really changes. An empty text in it is as good as none. */
const getListChanges = (current: ListModel, next: CreateListModel) => {
  const changes: Partial<CreateListModel> = {}
  if (next.title !== current.title) changes.title = next.title
  if (next.view !== current.view) changes.view = next.view
  for (const field of ["description", "image"] as const) {
    if ((next[field] || null) !== (current[field] || null)) changes[field] = next[field]
  }
  return changes
}

class ListSyncServices {
  async fetchListById(params: { id: string | undefined }) {
    if (!params.id) return null
    const list = await api().lists.get({ listId: params.id })

    await listActions.upsertMany([apiMorph.toList(list.data.list)])

    return list.data
  }

  async fetchOwnedLists() {
    const res = await api().lists.list({})
    await listActions.upsertMany(res.data.map((list) => apiMorph.toList(list)))

    return res.data.map((list) => apiMorph.toList(list))
  }

  async createList({ list }: { list: CreateListModel }) {
    await sendSubscriptionChanges()
    // Sent again, the form would make a second list
    if (await this.wasCreated(list)) return

    const knownIds = new Set(Object.keys(get().lists))
    const res = await api()
      .lists.create({
        title: list.title,
        description: list.description,
        image: list.image,
        view: list.view,
        fee: 0,
      })
      .catch(async (error) => {
        if (classifyTransactionError(error) !== "retry") throw error
        const key = getUnansweredKey(list)
        if (!unansweredLists.has(key)) unansweredLists.set(key, knownIds)
        // The change log hides what is younger than a second
        if (!(await this.wasCreated(list, [0, FRESH_LIST_DELAY_MS]))) throw error
      })
    // Only the answer was lost
    if (!res) return

    unansweredLists.delete(getUnansweredKey(list))
    await listActions.upsertMany([apiMorph.toList(res.data)])
    await subscriptionActions.upsertMany([
      {
        isPrivate: false,
        listId: res.data.id,
        type: "list",
        userId: res.data.ownerUserId || "",
        view: res.data.view,
        createdAt: new Date().toISOString(),
      },
    ])
  }

  /**
   * Whether the server made a list that got no answer. The change log has it then, and brings it.
   * It is asked after each of the delays, but not again once it cannot be fetched.
   */
  private async wasCreated(list: CreateListModel, delays = [0]) {
    const key = getUnansweredKey(list)
    const knownIds = unansweredLists.get(key)
    if (!knownIds) return false

    for (const delay of delays) {
      if (!(await catchUpThroughEngine(delay))) return false
      const isThere = Object.values(get().lists).some(
        (other) =>
          !knownIds.has(other.id) &&
          other.ownerUserId === whoami()?.id &&
          getUnansweredKey(other) === key,
      )
      if (isThere) {
        unansweredLists.delete(key)
        return true
      }
    }
    return false
  }

  /** One request changes the list for everybody who follows it. Nothing changes before the answer. */
  async updateList({ listId, list }: { listId: string; list: CreateListModel }) {
    const current = get().lists[listId]
    if (!current) return
    const changes = getListChanges(current, list)
    if (Object.keys(changes).length === 0) return

    await sendSubscriptionChanges()
    const answer = await api().lists.update({ listId, ...changes })
    if (!(await transactionQueue.isInLog(answer.lastSyncId))) {
      await listActions.upsertMany([{ ...(get().lists[listId] ?? current), ...changes }])
    }
    if (changes.view !== undefined) {
      await subscriptionSyncService.moveWithList(listId, changes.view, answer)
    }
  }

  /** One request deletes the list for everybody who follows it. Nothing changes before the answer. */
  async deleteList(listId: string) {
    await sendSubscriptionChanges()
    let answer: WithLastSyncId = {}
    try {
      answer = await api().lists.delete({ listId })
    } catch (error) {
      const isGoneAlready = error instanceof FollowAPIError && error.status === 404
      if (!isGoneAlready) throw error
    }

    await subscriptionSyncService.endWithList(listId, answer)
    listActions.removeInSession(listId)
    await ListService.deleteList(listId)
  }

  async addFeedsToFeedList(
    params: { listId: string; feedIds: string[] } | { listId: string; feedId: string },
  ) {
    const feeds = await api().lists.addFeeds(params)
    const list = get().lists[params.listId]
    if (!list) return

    feeds.data.forEach((feed) => {
      feedActions.upsertMany([apiMorph.toFeedFromAddFeeds(feed)])
    })
    await listActions.upsertMany([
      {
        ...list,
        feedIds: Array.from(new Set([...list.feedIds, ...feeds.data.map((feed) => feed.id)])),
      },
    ])
  }

  async removeFeedFromFeedList(params: { listId: string; feedId: string }) {
    await api().lists.removeFeed(params)
    const list = get().lists[params.listId]
    if (!list) return

    const feedIds = list.feedIds.filter((id) => id !== params.feedId)
    await listActions.upsertMany([{ ...list, feedIds }])
    // The server took the entries only this list brought out of the timeline, which changes
    // the unread counts of the feed for whoever follows the list, the owner included
    void unreadSyncService.refresh().catch((error) => {
      console.error("[list] failed to refresh unread counts", error)
    })
  }
}

export const listSyncServices = new ListSyncServices()
