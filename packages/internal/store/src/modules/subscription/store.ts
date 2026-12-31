import { FeedViewType } from "@follow/constants"
import { SubscriptionService } from "@follow/database/services/subscription"
import { tracker } from "@follow/tracker"
import { sleep } from "@follow/utils/utils"
import type { WithLastSyncId } from "@follow-app/client-sdk"
import { FollowAPIError } from "@follow-app/client-sdk"
import { isEqual, omit } from "es-toolkit"
import { t } from "i18next"

import { api } from "../../context"
import type { Hydratable, Resetable } from "../../lib/base"
import { createImmerSetter, createTransaction, createZustandStore } from "../../lib/helper"
import { apiMorph } from "../../morph/api"
import { dbStoreMorph } from "../../morph/db-store"
import { storeDbMorph } from "../../morph/store-db"
import { getLocalDataOwner } from "../../sync/account"
import { findEach } from "../../sync/find-each"
import {
  catchUpThroughEngine,
  ensureSyncedThroughEngine,
  isInChangeLog,
  isSyncEngineActive,
  noteFailedWriteInEngine,
  willSyncEngineDeliver,
} from "../../sync/sync-status"
import type {
  AcknowledgedChangeKind,
  LoggedActions,
  TransactionKind,
  TransactionPersistContext,
  TransactionRecord,
} from "../../sync/transaction-queue"
import {
  classifyTransactionError,
  defineTransactionKind,
  transactionQueue,
} from "../../sync/transaction-queue"
import type { SyncAction } from "../../sync/types"
import { collectionActions } from "../collection/store"
import { invalidateEntriesQuery } from "../entry/hooks"
import { getFeedById, getFeedServerId } from "../feed/getter"
import { feedActions } from "../feed/store"
import { inboxActions } from "../inbox/store"
import { getListById, getListFeedIds } from "../list/getters"
import { listActions } from "../list/store"
import { unreadActions } from "../unread/store"
import { whoami } from "../user/getters"
import { getCategoryFeedIds } from "./getter"
import type { SubscriptionForm, SubscriptionModel, SubscriptionRows } from "./types"
import { getSubscriptionDBId, getSubscriptionStoreId } from "./utils"

type FeedId = string
type ListId = string

export interface SubscriptionState {
  /**
   * Key: FeedId, ListId, `inbox/${inboxId}`
   * Value: SubscriptionPlainModel
   */
  data: Record<string, SubscriptionModel>

  feedIdByView: Record<FeedViewType, Set<FeedId>>

  listIdByView: Record<FeedViewType, Set<ListId>>

  /**
   * All named categories names set
   */
  categories: Record<FeedViewType, Set<string>>
  /**
   * All subscription ids set
   */
  subscriptionIdSet: Set<string>

  categoryOpenStateByView: Record<FeedViewType, Record<string, boolean>>
}

const emptyDataSetByView: Record<FeedViewType, Set<FeedId>> = {
  [FeedViewType.All]: new Set(),
  [FeedViewType.Articles]: new Set(),
  [FeedViewType.Audios]: new Set(),
  [FeedViewType.Notifications]: new Set(),
  [FeedViewType.Pictures]: new Set(),
  [FeedViewType.SocialMedia]: new Set(),
  [FeedViewType.Videos]: new Set(),
}
const emptyCategoryOpenStateByView: Record<FeedViewType, Record<string, boolean>> = {
  [FeedViewType.All]: {},
  [FeedViewType.Articles]: {},
  [FeedViewType.Audios]: {},
  [FeedViewType.Notifications]: {},
  [FeedViewType.Pictures]: {},
  [FeedViewType.SocialMedia]: {},
  [FeedViewType.Videos]: {},
}

const defaultState: SubscriptionState = {
  data: {},
  feedIdByView: { ...emptyDataSetByView },
  listIdByView: { ...emptyDataSetByView },
  categories: { ...emptyDataSetByView },
  subscriptionIdSet: new Set(),
  categoryOpenStateByView: { ...emptyCategoryOpenStateByView },
}

const invalidateViews = (...views: (FeedViewType | undefined)[]) => {
  const viewSet = new Set<FeedViewType>()

  for (const view of views) {
    if (view === undefined) continue
    viewSet.add(view)
  }

  if (viewSet.size === 0) return

  viewSet.add(FeedViewType.All)

  invalidateEntriesQuery({
    views: Array.from(viewSet),
  })
}
export const useSubscriptionStore = createZustandStore<SubscriptionState>("subscription")(
  () => defaultState,
)

const get = useSubscriptionStore.getState

const immerSet = createImmerSetter(useSubscriptionStore)

/** What is followed: a feed itself, or the feeds of a list */
type FollowedIds = Pick<SubscriptionModel, "feedId" | "listId">

const getFeedIds = ({ feedId, listId }: FollowedIds) =>
  feedId ? [feedId] : listId ? (getListFeedIds(listId) ?? []) : []

/**
 * The feeds of what was unfollowed, but for those that a followed list has as well, or that are
 * followed besides the list: the server goes on counting their entries.
 */
const getEndedFeedIds = (unfollowed: FollowedIds[]) => {
  const followedIds = new Set(Object.values(get().data).flatMap(getFeedIds))
  return unfollowed.flatMap(getFeedIds).filter((feedId) => !followedIds.has(feedId))
}

/**
 * The feeds that ended with what was unfollowed no longer count as unread.
 *
 * Returns whether that were all of them. Some entries of a feed that is still followed may have
 * come with the ended subscription alone, and are gone with it. Only a recount can tell.
 */
export const clearUnreadOfUnfollowed = async (unfollowed: FollowedIds[]) => {
  const endedIds = getEndedFeedIds(unfollowed)
  await Promise.all(endedIds.map((feedId) => unreadActions.updateById(feedId, 0)))
  return endedIds.length === unfollowed.flatMap(getFeedIds).length
}

const getIndexByView = (state: SubscriptionState, { type }: SubscriptionModel) =>
  type === "feed" ? state.feedIdByView : type === "list" ? state.listIdByView : undefined

/** Replace subscriptions in memory, and keep the sets by view and category in step. */
const setInSession = (rows: SubscriptionRows) => {
  const { data: previous } = get()
  const changed = [...rows].filter(([id, next]) => next !== (previous[id] ?? null))
  if (changed.length === 0) return

  const data = { ...previous }
  for (const [id, next] of changed) {
    if (next) data[id] = next
    else delete data[id]
  }

  immerSet((draft) => {
    draft.data = data
    /** One of the subscriptions that left a category, for each of these */
    const left = new Map<string, SubscriptionModel>()
    for (const [id, next] of changed) {
      const current = previous[id]
      if (current && current.view !== next?.view) {
        getIndexByView(draft, current)?.[current.view]?.delete(id)
      }
      if (current && !next) {
        getIndexByView(draft, current)?.[FeedViewType.All]?.delete(id)
        draft.subscriptionIdSet.delete(getSubscriptionDBId(current))
      }
      if (current && (current.category !== next?.category || current.view !== next?.view)) {
        left.set(`${current.view}/${current.category}`, current)
      }
      if (next) {
        const indexByView = getIndexByView(draft, next)
        indexByView?.[next.view]?.add(id)
        indexByView?.[FeedViewType.All]?.add(id)
        draft.subscriptionIdSet.add(getSubscriptionDBId(next))
        if (next.type === "feed" && next.category) draft.categories[next.view]?.add(next.category)
      }
    }
    for (const { category, view } of left.values()) dropUnusedCategory(draft, category, view)
  })
}

/**
 * Forget a category name no subscription uses any more: in its view once no subscription there
 * has it, and in the All view, which lists every view's folders, once none has it at all.
 * Menus such as "Move to Category" list these names, so a renamed-away one would come back.
 */
const dropUnusedCategory = (
  draft: SubscriptionState,
  category: string | null | undefined,
  view: FeedViewType,
) => {
  if (!category) return
  const subscriptions = Object.values(draft.data)
  if (!subscriptions.some((s) => s.view === view && s.category === category)) {
    draft.categories[view]?.delete(category)
  }
  if (!subscriptions.some((s) => s.category === category)) {
    draft.categories[FeedViewType.All]?.delete(category)
  }
}

const KNOWN_VIEWS = new Set<number>(
  Object.values(FeedViewType).filter((value): value is FeedViewType => typeof value === "number"),
)

/**
 * Whether the store keeps indexes for a view. A subscription in any other one, such as a row a
 * server stored before it checked views, would fail every update of the store and empty the app.
 */
const isKnownView = (view: unknown): view is FeedViewType =>
  typeof view === "number" && KNOWN_VIEWS.has(view)

const toRows = (subscriptions: SubscriptionModel[]): SubscriptionRows => {
  const rows: SubscriptionRows = new Map()
  for (const subscription of subscriptions) {
    if (isKnownView(subscription.view)) {
      rows.set(getSubscriptionStoreId(subscription), subscription)
    } else {
      console.warn(
        `[subscription] Skipped ${getSubscriptionStoreId(subscription)} in unknown view ${subscription.view}`,
      )
    }
  }
  return rows
}

type EditableSubscriptionField = "view" | "category" | "isPrivate" | "hideFromTimeline" | "title"

/**
 * How each editable field is compared. Forms write "no value" in their own ways: an empty
 * string or `null` for no category or title, `undefined` or `false` for an unset flag.
 */
const editableSubscriptionFields: Record<
  EditableSubscriptionField,
  (value: SubscriptionModel[EditableSubscriptionField]) => unknown
> = {
  view: (value) => value,
  category: (value) => value || null,
  title: (value) => value || null,
  isPrivate: (value) => !!value,
  hideFromTimeline: (value) => !!value,
}

/**
 * The fields an edit really changes. A form fills every field from the local copy, which can
 * be a pull behind an edit made on another device, so sending the fields the user left alone
 * would write their old values back over that edit. What a form does not have is `undefined`.
 */
export const getSubscriptionChanges = (current: SubscriptionModel, next: SubscriptionModel) => {
  const changes: Partial<Record<EditableSubscriptionField, unknown>> = {}
  for (const field of Object.keys(editableSubscriptionFields) as EditableSubscriptionField[]) {
    const normalize = editableSubscriptionFields[field]
    if (next[field] !== undefined && normalize(next[field]) !== normalize(current[field])) {
      changes[field] = next[field]
    }
  }
  return changes as Partial<Pick<SubscriptionModel, EditableSubscriptionField>>
}

// ---------------------------------------------------------------------------
// Changes of this device
// ---------------------------------------------------------------------------

const changeRows = (
  rows: SubscriptionRows,
  ids: Iterable<string>,
  changes: Partial<SubscriptionModel>,
) => {
  for (const id of ids) {
    const subscription = rows.get(id)
    if (subscription) rows.set(id, { ...subscription, ...changes })
  }
}

interface ChangePayload {
  /** The views that have other entries once the server has the change */
  views: FeedViewType[]
}

/**
 * A change to what is followed, which is shown at once, kept until the server has answered, and
 * sent in one order with all other changes. The callbacks add to what all of them do.
 */
const defineSubscriptionChange = <
  P extends ChangePayload,
  R extends WithLastSyncId = WithLastSyncId,
>({
  send,
  onAcknowledged,
  isByName,
  ...change
}: Pick<
  TransactionKind<P>,
  "kind" | "rebaseSubscriptions" | "rebaseUnread" | "isSilentRejection" | "noteFirstTry"
> &
  Required<Pick<TransactionKind<P, R>, "findAnswer">> &
  Partial<Pick<TransactionKind<P>, "apply" | "rollback">> & {
    send: (payload: P) => Promise<R>
    onAcknowledged?: (payload: P, answer: R, isInLog: boolean) => Promise<unknown>
    /** It covers whatever has a name at the server, so what it did is for the change log to tell. */
    isByName?: (payload: P) => boolean
  }) => {
  const finish = async (payload: P, answer: R, isInLog: boolean) => {
    if (isInLog || (isByName?.(payload) && willSyncEngineDeliver())) releaseChanges()
    else await subscriptionActions.commitChange(change, payload)
    await onAcknowledged?.(payload, answer, isInLog)
    invalidateViews(...payload.views)
  }
  const definition = {
    ...change,
    apply(payload: P) {
      subscriptionActions.showChanges()
      change.apply?.(payload)
    },
    rollback(payload: P) {
      subscriptionActions.showChanges()
      return change.rollback?.(payload)
    },
    execute: ([payload]: P[]) => send(payload!),
    syncIdOf: ({ lastSyncId }: R) => lastSyncId,
    persist: ([payload]: P[], answer: R, { isInLog }: TransactionPersistContext) =>
      finish(payload!, answer, isInLog),
    canBeGivenUp: true,
  }
  defineTransactionKind<P, R>(definition)
  return { ...definition, finish }
}

const isSubscriptionAction = ({ model }: SyncAction) =>
  model === "subscription" || model === "list_subscription"

/** The change log has all fields of an edit, with its values. The server logs them as it got them. */
const hasChanges =
  (changes: Partial<SubscriptionModel>) =>
  (action: SyncAction, id: string): boolean => {
    if (!isSubscriptionAction(action) || action.action !== "U" || action.modelId !== id)
      return false
    const data = action.data as Record<string, unknown>
    return Object.entries(changes).every(
      ([key, value]) => value === undefined || (key in data && isEqual(data[key], value)),
    )
  }

/** Changes of this device are over, and what the server says counts again. */
const releaseChanges = () => {
  subscriptionActions.releaseChanges()
  unreadActions.syncDisplayedCounts()
}

/** The server made such a change with its answer to another request. */
const acknowledge = async <P extends ChangePayload>(
  change: ReturnType<typeof defineSubscriptionChange<P>>,
  payload: P,
  answer: WithLastSyncId,
) => {
  const isInLog = await transactionQueue.isInLog(answer.lastSyncId)
  transactionQueue.trackAcknowledged(change, payload, answer.lastSyncId)
  change.apply(payload)
  await change.finish(payload, answer, isInLog)
}

const isSubscriptionChange = ({ kind }: TransactionRecord) => kind.startsWith("subscriptions.")

/**
 * Send the changes that were made before a form. To follow what one follows changes nothing at
 * the server, for instance, so an unfollow that came after it would take the feed away.
 */
export const sendSubscriptionChanges = () => transactionQueue.sendFirst(isSubscriptionChange)

/** Follow something at the server, and take in what that is. */
const sendFollow = async (form: SubscriptionForm) => {
  const body: SubscriptionForm = {
    ...form,
    // A feed the server has not stored yet is followed by its URL, not by its nonce id
    feedId: getFeedServerId(form.feedId),
  }
  const data = await api().subscriptions.create(body)
  // The server can answer without following anything, as when two accounts follow the same
  // new feed at once; a retry follows it
  if (!data.feed && !data.list) {
    throw new Error(t("feed.follow_failed", { ns: "common" }))
  }

  if (data.feed) {
    feedActions.upsertMany([data.feed as any])
    tracker.subscribe({ feedId: data.feed.id, view: form.view })
  }

  if (data.list) {
    listActions.upsertMany([
      {
        ...(data.list as any),
        userId: data.list.ownerUserId,
        type: "list",
        subscriptionCount: null,
        purchaseAmount: null,
      },
    ])
    tracker.subscribe({ listId: data.list.id, view: form.view })
  }
  return data
}

const toFollowed = (
  form: SubscriptionForm,
  { feedId, listId }: Partial<Pick<SubscriptionModel, "feedId" | "listId">>,
): SubscriptionModel => ({
  ...form,
  title: form.title ?? null,
  category: form.category ?? null,

  type: listId ? "list" : "feed",
  createdAt: new Date().toISOString(),
  feedId: feedId ?? null,
  listId: listId ?? null,
  inboxId: null,
  userId: whoami()?.id ?? "",
})

/** A feed that the server had not stored yet has another id by now. */
const isFollowed = ({ feedId, listId, url }: SubscriptionForm) =>
  Object.values(get().data).some((row) =>
    row.feedId
      ? row.feedId === feedId || (!!url && getFeedById(row.feedId)?.url === url)
      : !!row.listId && row.listId === listId,
  )

const showFollowed = (followed: SubscriptionModel, rows: SubscriptionRows) => {
  const id = getSubscriptionStoreId(followed)
  if (rows.get(id) === null) rows.set(id, followed)
}

/** The caller sends a follow itself, as only its answer says what is followed then. */
const followChange: AcknowledgedChangeKind<SubscriptionModel> = {
  kind: "subscriptions.follow",
  rebaseSubscriptions: showFollowed,
}

interface FollowAgainPayload extends ChangePayload {
  form: SubscriptionForm
  followed: SubscriptionModel
}

/**
 * To take an unfollow back that the server has, or may have, the same is followed again. Unlike
 * any other follow this is shown at once and kept as a change, since it was there a moment ago.
 */
const followAgainTransaction = defineSubscriptionChange<
  FollowAgainPayload,
  Awaited<ReturnType<typeof sendFollow>>
>({
  kind: "subscriptions.follow-again",
  rebaseSubscriptions: ({ followed }, rows) => showFollowed(followed, rows),
  apply: ({ followed }) => subscriptionActions.showFollowedAgain(getSubscriptionStoreId(followed)),
  send: ({ form }) => sendFollow(form),
  findAnswer(payload, { actions }) {
    const found = findEach(
      [getSubscriptionStoreId(payload.followed)],
      actions,
      (action, id) =>
        isSubscriptionAction(action) && action.action === "I" && action.modelId === id,
    )
    if (!found) return null
    // The change log has brought what was followed, and has it counted
    const result = { code: 0 as const, feed: null, list: null, unread: {}, ...found.result }
    return { result, done: payload, rest: null }
  },
  async onAcknowledged(_payload, { unread }, isInLog) {
    if (unread && !isInLog) await unreadActions.upsertMany(unread)
  },
})

interface UnfollowPayload extends ChangePayload {
  feedIds: string[]
  listIds: string[]
}

const toFollowedIds = ({ feedIds, listIds }: UnfollowPayload): FollowedIds[] => [
  ...feedIds.map((feedId) => ({ feedId, listId: null })),
  ...listIds.map((listId) => ({ feedId: null, listId })),
]

const unfollowTransaction = defineSubscriptionChange<UnfollowPayload>({
  kind: "subscriptions.unfollow",
  rebaseSubscriptions({ feedIds, listIds }, rows) {
    for (const id of [...feedIds, ...listIds]) {
      if (rows.has(id)) rows.set(id, null)
    }
  },
  rebaseUnread(payload, counts) {
    for (const feedId of getEndedFeedIds(toFollowedIds(payload))) counts[feedId] = 0
  },
  apply: () => unreadActions.syncDisplayedCounts(),
  rollback: () => unreadActions.syncDisplayedCounts(),
  // One request unfollows the feeds and the lists together, or nothing of them
  send: ({ feedIds, listIds }) =>
    api().subscriptions.delete({
      ...(feedIds.length > 0 && { feedIdList: feedIds }),
      ...(listIds.length > 0 && { listIdList: listIds }),
    }),
  findAnswer(payload, { actions }) {
    const found = findEach(
      [...payload.feedIds, ...payload.listIds],
      actions,
      (action, id) =>
        // A list that was deleted is not followed any more, and no other row says so
        (isSubscriptionAction(action) || action.model === "list") &&
        action.action === "D" &&
        action.modelId === id,
    )
    if (!found) return null
    const getPart = (ids: string[]): UnfollowPayload => ({
      ...payload,
      feedIds: payload.feedIds.filter((id) => ids.includes(id)),
      listIds: payload.listIds.filter((id) => ids.includes(id)),
    })
    return {
      result: found.result,
      done: getPart(found.doneIds),
      rest: found.restIds.length > 0 ? getPart(found.restIds) : null,
    }
  },
  onAcknowledged: (payload) => clearUnreadOfUnfollowed(toFollowedIds(payload)),
})

interface EditPayload extends ChangePayload {
  ids: string[]
  changes: ReturnType<typeof getSubscriptionChanges>
}

const changeFields = ({ ids, changes }: EditPayload, rows: SubscriptionRows) =>
  changeRows(rows, ids, changes)

const findEdit = <P extends EditPayload>(payload: P, { actions }: LoggedActions) => {
  const found = findEach(payload.ids, actions, hasChanges(payload.changes))
  if (!found) return null
  const { doneIds, restIds, result } = found
  return {
    result,
    done: { ...payload, ids: doneIds },
    rest: restIds.length > 0 ? { ...payload, ids: restIds } : null,
  }
}

const editTransaction = defineSubscriptionChange<EditPayload & { isList: boolean }>({
  kind: "subscriptions.edit",
  rebaseSubscriptions: changeFields,
  send: ({ ids: [id], changes, isList }) =>
    api().subscriptions.update({ ...changes, ...(isList ? { listId: id } : { feedId: id }) }),
  findAnswer: findEdit,
  // It is not followed any more, and the change log says so as well
  isSilentRejection: (error) => error instanceof FollowAPIError && error.status === 404,
})

const editFeedsTransaction = defineSubscriptionChange<EditPayload>({
  kind: "subscriptions.edit-feeds",
  rebaseSubscriptions: changeFields,
  send: ({ ids, changes }) => api().subscriptions.batchUpdate({ ...changes, feedIds: ids }),
  findAnswer: findEdit,
})

const deleteCategoryTransaction = defineSubscriptionChange<EditPayload>({
  kind: "subscriptions.delete-category",
  rebaseSubscriptions: changeFields,
  send: ({ ids }) => api().categories.delete({ feedIdList: ids, deleteSubscriptions: false }),
  findAnswer: findEdit,
})

interface RenameCategoryPayload extends ChangePayload {
  from: string
  to: string
  view: FeedViewType
  /**
   * The feeds of a folder that was made from a website. It has no name on the server. Otherwise
   * the name covers whatever is filed under it, also what another device files there only now.
   */
  feedIds?: string[]
}

const isInCategory = (
  row: SubscriptionModel | null,
  { from, view }: Pick<RenameCategoryPayload, "from" | "view">,
) =>
  row?.type === "feed" &&
  row.category === from &&
  // The All view merges same-named folders of all views
  (view === FeedViewType.All || row.view === view)

const renameCategoryTransaction = defineSubscriptionChange<RenameCategoryPayload>({
  kind: "subscriptions.rename-category",
  isByName: ({ feedIds }) => !feedIds,
  rebaseSubscriptions(payload, rows) {
    const ids =
      payload.feedIds ?? [...rows].filter(([, row]) => isInCategory(row, payload)).map(([id]) => id)
    changeRows(rows, ids, { category: payload.to })
  },
  send: ({ from, to, view, feedIds }) =>
    api().categories.update(feedIds ? { feedIdList: feedIds, category: to } : { from, to, view }),
  noteFirstTry: (payload) => ({
    ids: payload.feedIds ?? subscriptionActions.getFeedIdsInCategory(payload),
  }),
  findAnswer(payload, { actions, allActions, firstTry: { ids = [] } }) {
    const { feedIds, from, to, view } = payload
    if (feedIds) {
      const found = findEach(feedIds, actions, hasChanges({ category: to }))
      if (!found) return null
      const { doneIds, restIds, result } = found
      return {
        result,
        done: { ...payload, feedIds: doneIds },
        rest: restIds.length > 0 ? { ...payload, feedIds: restIds } : null,
      }
    }

    // The server renames all that has the name when the request comes. So one of them with the new
    // name was only filed there by somebody, unless none of the others has the old one any more
    const isRenamed = hasChanges({ category: to })
    const loggedActions = new Set(actions)
    const leftIds = new Set(ids)
    let hasNewName = false
    for (const action of allActions) {
      const id = action.modelId
      if (!isSubscriptionAction(action) || !id || !ids.includes(id)) continue
      const { category, view: newView } = (action.data ?? {}) as Partial<SubscriptionModel>
      const hasLeft =
        action.action === "D" ||
        (category !== undefined && category !== from) ||
        (newView !== undefined && view !== FeedViewType.All && newView !== view)
      if (hasLeft) leftIds.delete(id)
      if (loggedActions.has(action) && isRenamed(action, id)) hasNewName = true
      if (hasNewName && leftIds.size === 0) {
        return { result: { lastSyncId: action.id }, done: payload, rest: null }
      }
    }
    return null
  },
  apply: ({ from, to, view }) => subscriptionActions.moveCategoryOpenState(view, from, to),
  rollback: ({ from, to, view }) => subscriptionActions.moveCategoryOpenState(view, to, from),
})

/**
 * Like the unread counts, what is followed has two layers:
 *
 * - what the server says, by the change log and by its answers, those to changes of this device
 *   included. That is in the database, and kept here only for what such changes override;
 * - `data`, what the UI shows: the same with the changes of this device on top, in the order they
 *   were made in, until the change log has them.
 *
 * So neither a row from before a change nor an older answer undoes it on the screen. If the
 * server refuses it, what other devices did meanwhile is there. Changes without an answer are in
 * the outbox, from which they are applied again after a restart.
 */
class SubscriptionActions implements Hydratable, Resetable {
  private overridden: SubscriptionRows = new Map()
  /** Of these it matters as well that the server does not have them */
  private followedAgain = new Set<string>()

  async hydrate() {
    const subscriptions = await SubscriptionService.getSubscriptionAll()
    this.upsertManyInSession(subscriptions.map((s) => dbStoreMorph.toSubscriptionModel(s)))
  }

  upsertManyInSession(subscriptions: SubscriptionModel[]) {
    setInSession(toRows(subscriptions))
  }

  /**
   * Take in subscriptions from the server. With `resetBeforeUpsert` they are all there are, or all
   * in a view: what is missing is not followed any more.
   */
  async upsertMany(
    subscriptions: SubscriptionModel[],
    { resetBeforeUpsert }: { resetBeforeUpsert?: true | FeedViewType } = {},
  ) {
    const rows: SubscriptionRows = new Map()
    if (resetBeforeUpsert !== undefined) {
      for (const [id, row] of this.getServerRows()) {
        if (resetBeforeUpsert === true || row?.view === resetBeforeUpsert) rows.set(id, null)
      }
    }
    for (const [id, subscription] of toRows(subscriptions)) rows.set(id, subscription)
    await this.takeIn(rows)
  }

  /** Take in fields of a subscription from the server. Undefined ones are ignored. */
  async patch(storeId: string, patch: Partial<SubscriptionModel>) {
    const rows: SubscriptionRows = new Map([[storeId, this.getServerRow(storeId)]])
    const fields = Object.entries(patch).filter(
      ([key, value]) => value !== undefined && (key !== "view" || isKnownView(value)),
    )
    changeRows(rows, [storeId], Object.fromEntries(fields))
    await this.takeIn(rows)
  }

  /** The server says that these are not followed any more. */
  async removeMany(storeIds: string[]) {
    await this.takeIn(new Map(storeIds.map((id) => [id, null])))
  }

  /** Show the changes of this device as they are in the queue now. */
  showChanges() {
    this.show(this.getServerRows())
  }

  /** The same, if one of them brings something that the server may not have any more. */
  showFollowedAgain(id: string) {
    this.followedAgain.add(id)
    this.showChanges()
  }

  /**
   * The server has a change of this device, so it is a part of what the server says from now on.
   * Rows from before it can still come. It stays on top of them until the change log has it.
   */
  async commitChange<P>(
    { rebaseSubscriptions }: Pick<TransactionKind<P>, "rebaseSubscriptions">,
    payload: P,
  ) {
    const current = this.getServerRows()
    const rows = new Map(current)
    rebaseSubscriptions?.(payload, rows)
    await this.takeIn(new Map([...rows].filter(([id, row]) => row !== current.get(id))))
  }

  /** Changes of this device are over. What the server says of the same things is shown now. */
  releaseChanges() {
    const { data: previous } = get()
    const ids = [...this.overridden.keys()]
    this.show(new Map(this.overridden))

    // Another device may have moved one since, which only shows now
    const { data } = get()
    const moved = ids.filter((id) => previous[id]?.view !== data[id]?.view)
    invalidateViews(...moved.flatMap((id) => [previous[id]?.view, data[id]?.view]))
  }

  /** The feeds that the server has under a name, as far as this device knows. */
  getFeedIdsInCategory(category: Pick<RenameCategoryPayload, "from" | "view">) {
    return [...this.getServerRows()].flatMap(([id, row]) => (isInCategory(row, category) ? id : []))
  }

  private getServerRow(id: string) {
    const overridden = this.overridden.get(id)
    return overridden === undefined ? (get().data[id] ?? null) : overridden
  }

  private getServerRows(): SubscriptionRows {
    return new Map<string, SubscriptionModel | null>([
      ...Array.from(this.followedAgain, (id) => [id, null] as const),
      ...Object.entries(get().data),
      ...this.overridden,
    ])
  }

  /** Show what the server says, with the changes on top that the change log does not have yet. */
  private show(rows: SubscriptionRows) {
    const shown = new Map(rows)
    transactionQueue.rebaseSubscriptions(shown)

    for (const [id, row] of rows) {
      if (shown.get(id) === row) this.overridden.delete(id)
      else this.overridden.set(id, row)
    }
    setInSession(shown)
  }

  private async takeIn(rows: SubscriptionRows) {
    const ended = [...rows].flatMap(([id, row]) => (row ? [] : (this.getServerRow(id) ?? [])))
    const moved = [...rows.values()].filter((row) => {
      if (!row?.feedId) return false
      const previous = this.getServerRow(row.feedId)
      // One that was followed again there has left its stars where they were
      return previous && previous.view !== row.view && previous.createdAt === row.createdAt
    })
    this.show(rows)

    const followed = [...rows.values()].filter((row) => row !== null)
    await SubscriptionService.upsertMany(followed.map((s) => storeDbMorph.toSubscriptionSchema(s)))
    if (ended.length > 0) {
      await SubscriptionService.delete(ended.map((s) => getSubscriptionDBId(s)))
    }
    for (const row of moved) await collectionActions.moveWithFeed(row!.feedId!, row!.view)
  }

  moveCategoryOpenState(view: FeedViewType, from: string, to: string) {
    immerSet((state) => {
      const openState = state.categoryOpenStateByView[view]!
      if (typeof openState[from] !== "boolean") return
      openState[to] = openState[from]
      delete openState[from]
    })
  }

  toggleCategoryOpenState(view: FeedViewType, category: string) {
    immerSet((state) => {
      state.categoryOpenStateByView[view]![category] =
        !state.categoryOpenStateByView[view]![category]
    })
  }

  changeCategoryOpenState(view: FeedViewType, category: string, status: boolean) {
    immerSet((state) => {
      state.categoryOpenStateByView[view]![category] = status
    })
  }

  expandCategoryOpenStateByView(view: FeedViewType, isOpen: boolean) {
    immerSet((state) => {
      for (const category in state.categoryOpenStateByView[view]!) {
        state.categoryOpenStateByView[view]![category] = isOpen
      }
    })
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      this.overridden.clear()
      this.followedAgain.clear()
      // set(defaultState)
      immerSet((draft) => {
        Object.assign(draft, omit(defaultState, ["categoryOpenStateByView"]))
      })
    })

    tx.persist(() => {
      return SubscriptionService.reset()
    })

    await tx.run()
  }
}

/** How long to wait before each request for all subscriptions, if the last answer was not ours */
const REQUEST_DELAYS_MS = [0, 500, 2000]

class SubscriptionSyncService {
  /**
   * A request that comes without a session is not refused: the answer has what a visitor sees,
   * which are the subscriptions of a demo account. That is so once the session has ended, and in
   * the desktop app now and then while its cookie is replaced. Null if nobody is signed in, but
   * the data of an account is here, which is there again once it signs in.
   */
  private async requestOwn(view?: FeedViewType) {
    for (const delay of REQUEST_DELAYS_MS) {
      if (delay > 0) await sleep(delay)
      const { data } = await api().subscriptions.get({ view })
      const userId = whoami()?.id ?? getLocalDataOwner()
      if (!userId || data.every((row) => !row.userId || row.userId === userId)) return data
      if (!whoami()) return null
    }
    throw new Error("The server answered with the subscriptions of another account")
  }

  async fetch(view?: FeedViewType) {
    const data = await this.requestOwn(view)
    if (!data) return null
    const { subscriptions, collections } = apiMorph.toSubscription(data)

    const writes = await Promise.allSettled([
      feedActions.upsertMany(collections.feeds),
      subscriptionActions.upsertMany(subscriptions, {
        resetBeforeUpsert: typeof view === "number" ? view : true,
      }),
      listActions.upsertMany(collections.lists),
      inboxActions.upsertMany(collections.inboxes),
    ])
    for (const write of writes) {
      if (write.status === "fulfilled") continue
      console.error("[subscription] failed to store what is followed", write.reason)
      noteFailedWriteInEngine(write.reason)
    }

    return {
      subscriptions,
      feeds: collections.feeds,
    }
  }

  /**
   * Bring the subscriptions up to date after a user gesture or a server-side change. The
   * delta feed does it when the sync engine runs; the full list is the fallback.
   *
   * Pass `afterServerChange` when the server just changed subscriptions outside the
   * transaction queue (an import): fresh change-log rows are hidden for about a second.
   */
  async refresh(view?: FeedViewType, options?: { afterServerChange?: boolean }) {
    const synced = options?.afterServerChange
      ? // If the change log cannot be fetched now, the next pull has it
        (await catchUpThroughEngine()) || isSyncEngineActive()
      : await ensureSyncedThroughEngine()
    if (synced) return
    await this.fetch(view)
  }

  async edit(subscription: SubscriptionModel) {
    const id = getSubscriptionStoreId(subscription)
    const current = get().data[id]
    if (!current) return
    const changes = getSubscriptionChanges(current, subscription)
    if (Object.keys(changes).length === 0) return

    await transactionQueue.enqueue(editTransaction, {
      ids: [id],
      changes,
      isList: current.type === "list",
      views: [current.view, changes.view ?? current.view],
    })
  }

  async subscribe(subscription: SubscriptionForm) {
    await sendSubscriptionChanges()
    const data = await sendFollow(subscription).catch(async (error) => {
      if (classifyTransactionError(error) !== "retry") throw error
      if (!(await isInChangeLog(() => isFollowed(subscription)))) throw error
    })
    // Only the answer was lost, and the change log has brought the rest
    if (!data) return

    // Insert to subscription
    const followed = toFollowed(subscription, { feedId: data.feed?.id, listId: data.list?.id })
    const isInLog = await transactionQueue.isInLog(data.lastSyncId)
    if (followed.feedId || followed.listId) {
      transactionQueue.trackAcknowledged(followChange, followed, data.lastSyncId)
    }
    if (!isInLog) {
      await subscriptionActions.upsertMany([followed])
      // Once it is followed: what is not has no unread entries
      if (data.unread) await unreadActions.upsertMany(data.unread)
    }

    invalidateViews(subscription.view)
  }

  async unsubscribe(id: string | undefined | null | (string | undefined | null)[]) {
    const ids = (Array.isArray(id) ? id : [id]).filter((i) => typeof i === "string")
    const subscriptions = ids.map((id) => get().data[id]).filter((i) => !!i)
    const feedsAndLists = ids.map((id) => getFeedById(id) ?? getListById(id)).filter((i) => !!i)

    const feedIds = subscriptions.flatMap((i) => (i.type === "feed" && i.feedId) || [])
    const listIds = subscriptions.flatMap((i) => (i.type === "list" && i.listId) || [])
    if (feedIds.length > 0 || listIds.length > 0) {
      await transactionQueue.enqueue(unfollowTransaction, {
        feedIds,
        listIds,
        views: subscriptions.map((i) => i.view),
      })
    }
    return feedsAndLists
  }

  /** Take an unfollow back. If the server has it, or may have it, the same is followed again. */
  async undoUnsubscribe(form: SubscriptionForm) {
    const id = form.feedId ?? form.listId
    const unfollow = await transactionQueue.withdraw(({ kind, payload }) => {
      if (kind !== unfollowTransaction.kind) return false
      const { feedIds, listIds } = payload as UnfollowPayload
      return [...feedIds, ...listIds].every((other) => other === id)
    })
    if (unfollow === "unsent") return
    await transactionQueue.enqueue(followAgainTransaction, {
      form,
      followed: toFollowed(form, form),
      views: [form.view],
    })
  }

  async batchUpdateSubscription({
    feedIds,
    category,
    view,
  }: {
    feedIds: string[]
    /** `null` takes the feeds out of their category, `undefined` leaves it as it is */
    category?: string | null
    /** `undefined` leaves each of them in its own */
    view?: FeedViewType
  }) {
    if (feedIds.length === 0) return
    const { data } = get()
    // A new category alone changes no list of entries
    const leftViews =
      view === undefined
        ? []
        : feedIds.flatMap((id) => data[id]?.view ?? []).filter((left) => left !== view)
    await transactionQueue.enqueue(editFeedsTransaction, {
      ids: feedIds,
      changes: {
        ...(view !== undefined && { view }),
        ...(category !== undefined && { category }),
      },
      views: leftViews.length > 0 ? [...leftViews, view!] : [],
    })
  }

  /** The server moved a list, and with it the subscriptions of everybody who follows it. */
  async moveWithList(listId: string, view: FeedViewType, answer: WithLastSyncId) {
    const current = get().data[listId]
    if (!current) return
    const payload = { ids: [listId], isList: true, changes: { view }, views: [current.view, view] }
    await acknowledge(editTransaction, payload, answer)
  }

  /** The server deleted a list, and with it the subscriptions of everybody who follows it. */
  async endWithList(listId: string, answer: WithLastSyncId) {
    const current = get().data[listId]
    if (!current) return
    const payload = { feedIds: [], listIds: [listId], views: [current.view] }
    await acknowledge(unfollowTransaction, payload, answer)
  }

  async deleteCategory({ category, view }: { category: string; view: FeedViewType }) {
    const ids = getCategoryFeedIds(category, view)
    if (ids.length === 0) return
    await transactionQueue.enqueue(deleteCategoryTransaction, {
      ids,
      changes: { category: null },
      views: [],
    })
  }

  async changeCategoryView({
    category,
    currentView,
    newView,
  }: {
    category: string
    currentView: FeedViewType
    newView: FeedViewType
  }) {
    await this.batchUpdateSubscription({
      feedIds: getCategoryFeedIds(category, currentView),
      view: newView,
    })
  }

  async renameCategory({
    lastCategory,
    newCategory,
    view,
  }: {
    lastCategory: string
    newCategory: string
    view: FeedViewType
  }) {
    const { data } = get()
    // A folder that was made from a website can also have feeds that are filed under its name
    const feedIds = getCategoryFeedIds(lastCategory, view)
    const isNamed = feedIds.every((id) => data[id]?.category === lastCategory)
    await transactionQueue.enqueue(renameCategoryTransaction, {
      from: lastCategory,
      to: newCategory,
      view,
      ...(!isNamed && { feedIds }),
      views: [],
    })
  }
}

export const subscriptionActions = new SubscriptionActions()
export const subscriptionSyncService = new SubscriptionSyncService()

transactionQueue.onSettled(({ records }) => {
  if (records.some(isSubscriptionChange)) releaseChanges()
})
