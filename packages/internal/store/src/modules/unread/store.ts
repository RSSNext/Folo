import { FeedViewType } from "@follow/constants"
import type { UnreadSchema } from "@follow/database/schemas/types"
import { EntryService } from "@follow/database/services/entry"
import { UnreadService } from "@follow/database/services/unread"
import type { MarkAllAsReadRequest } from "@follow-app/client-sdk"
import { isEqual, mapValues } from "es-toolkit"

import { api } from "../../context"
import type { Hydratable, Resetable } from "../../lib/base"
import { createTransaction, createZustandStore } from "../../lib/helper"
import { findEach } from "../../sync/find-each"
import { createHeldRows } from "../../sync/held-rows"
import { noteReads } from "../../sync/lists-under-way"
import { entryReadOverlayKey } from "../../sync/overlay-keys"
import { getServerNow } from "../../sync/server-clock"
import {
  ensureSyncedThroughEngine,
  recordUnreadSnapshotThroughEngine,
  requestUnreadCalibration,
  whenChangeLogPageApplied,
  willSyncEngineDeliver,
} from "../../sync/sync-status"
import { defineTransactionKind, transactionQueue } from "../../sync/transaction-queue"
import type { SyncAction, TimelineReadActionData } from "../../sync/types"
import { getEntry } from "../entry/getter"
import { entryActions } from "../entry/store"
import type { EntrySortOrder } from "../entry/types"
import { getMarkReadTimeRange } from "../entry/utils"
import { setFeedUnreadDirty } from "../feed/hooks"
import { getListFeedIds } from "../list/getters"
import { getTimelineFeedIdsByView } from "../subscription/getter"
import type {
  EntryTimeRange,
  FeedIdOrInboxHandle,
  UnreadState,
  UnreadStoreModel,
  UnreadUpdateOptions,
} from "./types"

const initialUnreadStore: UnreadState = {
  data: {},
}

export const useUnreadStore = createZustandStore<UnreadState>("unread")(() => initialUnreadStore)
const get = useUnreadStore.getState
const set = useUnreadStore.setState

type ReadEntryTarget = {
  entryId: string
  id: FeedIdOrInboxHandle
  isInbox: boolean
}

/** The part of a list above or below an entry, which is not in it itself. */
export interface ListSide {
  entryId: string
  position: "above" | "below"
  sortOrder: EntrySortOrder
}

const getEntryIdsOnSide = (entryIds: string[], { entryId, position }: ListSide) => {
  const index = entryIds.indexOf(entryId)
  if (index === -1) return []
  return position === "above" ? entryIds.slice(0, index) : entryIds.slice(index + 1)
}

/**
 * What of a list, or of the side of an entry in it, the server had at a time. For an inbox it
 * knows only when mails were sent, so the time is the end of the range there.
 */
const getSeenTimeRange = (
  range: EntryTimeRange,
  insertedBefore: number,
  isInbox: boolean,
): EntryTimeRange =>
  isInbox
    ? { ...range, endTime: Math.min(range.endTime ?? insertedBefore, insertedBefore) }
    : { ...range, insertedBefore }

/** An answer names the time of the server to the second. */
const UNCERTAIN_TIME_MS = 2000

/** The newest time at which the server got an entry that is stored on the device. */
const getNewestInsertedAt = (entryIds: string[]) =>
  Math.max(0, ...entryIds.map((entryId) => +new Date(getEntry(entryId)?.insertedAt ?? 0)))

const countEntriesById = (entryIds: string[]): UnreadStoreModel => {
  const countById: UnreadStoreModel = {}

  for (const entryId of entryIds) {
    const entry = getEntry(entryId)
    const id = entry?.inboxHandle || entry?.feedId
    if (!id) continue

    countById[id] = (countById[id] || 0) + 1
  }

  return countById
}

const applyCountDelta = (
  counts: UnreadStoreModel,
  delta: UnreadStoreModel,
  direction: "increment" | "decrement",
) => {
  for (const [id, count] of Object.entries(delta)) {
    const current = counts[id] ?? 0
    counts[id] = direction === "increment" ? current + count : Math.max(0, current - count)
  }
}

const mergeEntryIds = (payloads: { entryIds: string[] }[]) =>
  Array.from(new Set(payloads.flatMap((payload) => payload.entryIds)))

const mergeCountIds = (payloads: { unreadCountById: UnreadStoreModel }[]) =>
  Array.from(new Set(payloads.flatMap((payload) => Object.keys(payload.unreadCountById))))

// ---------------------------------------------------------------------------
// Transaction kinds
// ---------------------------------------------------------------------------

interface MarkEntriesReadPayload {
  entryIds: string[]
  isInbox: boolean
  /** Unread entries per feed or inbox at the time the intent was recorded. */
  unreadCountById: UnreadStoreModel
  /** Marked with a whole list, which does not make the user one of the entries' readers. */
  isPassedBy?: boolean
}

interface MarkEntryUnreadPayload {
  entryId: string
  isInbox: boolean
  id: FeedIdOrInboxHandle
}

interface MarkAllReadPayload {
  /** Feed ids or inbox handles covered by the request. */
  ids: FeedIdOrInboxHandle[]
  /** Local entries that were unread when the intent was recorded. */
  entryIds: string[]
  args: MarkAllAsReadRequest
  time?: EntryTimeRange
  /** Optimistic decrement per id. Equals the full count when no time filter is given. */
  unreadCountById: UnreadStoreModel
  /** Counts before the optimistic decrement, used to settle time-filtered requests. */
  unreadBefore: UnreadStoreModel
}

interface SyncedResult {
  lastSyncId?: number
}

const getMarkedIds = (
  payload: MarkEntriesReadPayload | MarkAllReadPayload | MarkEntryUnreadPayload,
) => ("entryId" in payload ? [payload.entryId] : payload.entryIds)

const getMark = ({ model, action, data }: SyncAction, entryId: string) => {
  if (model !== "timeline" || action !== "U") return null
  const { entryIds, read } = data as TimelineReadActionData
  return entryIds.includes(entryId) ? { read } : null
}

/** Whatever the change log said last of these is what is shown once the own mark is over. */
const replayMarks = (entryIds: string[], actions: SyncAction[]) => {
  for (const entryId of entryIds) {
    const marks = actions.flatMap((action) => getMark(action, entryId) ?? [])
    if (marks.length > 0) heldReads.hold(entryId, marks.at(-1)!.read)
  }
}

/** What the change log has brought after an own mark is in the database already. */
const storeMarks = async (entryIds: string[], read: boolean, isInLog: boolean) => {
  const ids = entryIds.filter((entryId) => !isInLog || heldReads.get(entryId) === undefined)
  if (ids.length > 0) await EntryService.patchMany({ entry: { read }, entryIds: ids })
}

/** A part of a mark, with as many of its unread entries as can be in there. */
const getPartOfMark = (
  payload: MarkEntriesReadPayload,
  entryIds: string[],
): MarkEntriesReadPayload => {
  const counts = countEntriesById(entryIds)
  return {
    ...payload,
    entryIds,
    unreadCountById: mapValues(payload.unreadCountById, (count, id) =>
      Math.min(count, counts[id] ?? 0),
    ),
  }
}

/** What an own mark changes on the screen. */
const showMark = (payload: MarkEntriesReadPayload | MarkEntryUnreadPayload, read: boolean) => {
  heldReads.notePrevious(payload, (entryId) => getEntry(entryId)?.read ?? undefined)
  const affected = entryActions.markEntryReadStatusInSession({
    entryIds: getMarkedIds(payload),
    read,
  })
  unreadActions.changeBatchInSession(countEntriesById(affected), read ? "decrement" : "increment")
}

/**
 * Takes a refused mark back. Another own one may be on top of it. Otherwise the entries are as they
 * were before: not always the opposite, as another device can have done the same meanwhile.
 */
const takeMarkBack = (entryIds: string[], read: boolean) => {
  const overlays = transactionQueue.getOverlays()
  const getRead = (entryId: string) =>
    overlays.get(entryReadOverlayKey(entryId)) ?? heldReads.getPrevious(entryId) ?? !read
  return entryActions.markEntryReadStatusInSession({
    entryIds: entryIds.filter((entryId) => getRead(entryId) !== read),
    read: !read,
  })
}

export const markEntriesReadTransaction = defineTransactionKind<
  MarkEntriesReadPayload,
  SyncedResult
>({
  kind: "reads.mark-entries-read",
  batchKey: (payload) => (payload.isInbox ? "inbox" : "feed"),
  apply: (payload) => showMark(payload, true),
  rollback(payload) {
    const affected = takeMarkBack(payload.entryIds, true)
    unreadActions.changeBatchInSession(countEntriesById(affected), "increment")
  },
  async execute(payloads) {
    const res = await api().reads.markAsRead({
      entryIds: mergeEntryIds(payloads),
      isInbox: payloads[0]!.isInbox,
      // Without it the server names the user as a reader of all of them
      ...(payloads.some((payload) => payload.isPassedBy) && {
        readHistories: mergeEntryIds(payloads.filter((payload) => !payload.isPassedBy)),
      }),
    })
    return { lastSyncId: res.lastSyncId }
  },
  syncIdOf: (result) => result.lastSyncId,
  async persist(payloads, _result, { awaitsSync, isInLog }) {
    await storeMarks(mergeEntryIds(payloads), true, isInLog)
    // With a change log the server reports how many rows really flipped; guessing here as
    // well would count entries twice that another device had already marked.
    if (!awaitsSync) {
      await unreadActions.commitLocalEffect(mergeCountIds(payloads), (counts) => {
        for (const payload of payloads) {
          applyCountDelta(counts, payload.unreadCountById, "decrement")
        }
      })
    }
  },
  overlays: (payload) =>
    payload.entryIds.map((entryId) => ({ key: entryReadOverlayKey(entryId), value: true })),
  rebaseUnread: (payload, counts) => {
    applyCountDelta(counts, payload.unreadCountById, "decrement")
  },
  findAnswer(payload, { actions }) {
    const found = findEach(payload.entryIds, actions, (action, id) => !!getMark(action, id)?.read)
    if (!found) return null
    const { doneIds, restIds, result } = found
    if (restIds.length === 0) return { result, done: payload, rest: null }
    return {
      result,
      done: getPartOfMark(payload, doneIds),
      rest: getPartOfMark(payload, restIds),
    }
  },
  replay: ({ entryIds }, actions) => replayMarks(entryIds, actions),
})

export const markEntryUnreadTransaction = defineTransactionKind<
  MarkEntryUnreadPayload,
  SyncedResult
>({
  kind: "reads.mark-entry-unread",
  apply: (payload) => showMark(payload, false),
  rollback(payload) {
    const affected = takeMarkBack([payload.entryId], false)
    unreadActions.changeBatchInSession(countEntriesById(affected), "decrement")
  },
  async execute(payloads) {
    const payload = payloads[0]!
    const res = await api().reads.markAsUnread({
      entryId: payload.entryId,
      isInbox: payload.isInbox,
    })
    return { lastSyncId: res.lastSyncId }
  },
  syncIdOf: (result) => result.lastSyncId,
  async persist(payloads, _result, { awaitsSync, isInLog }) {
    const payload = payloads[0]!
    await storeMarks([payload.entryId], false, isInLog)
    if (!awaitsSync) {
      await unreadActions.commitLocalEffect([payload.id], (counts) => {
        applyCountDelta(counts, { [payload.id]: 1 }, "increment")
      })
    }
  },
  overlays: (payload) => [{ key: entryReadOverlayKey(payload.entryId), value: false }],
  rebaseUnread: (payload, counts) => {
    applyCountDelta(counts, { [payload.id]: 1 }, "increment")
  },
  findAnswer(payload, { actions }) {
    const found = findEach(
      [payload.entryId],
      actions,
      (action, id) => getMark(action, id)?.read === false,
    )
    return found && { result: found.result, done: payload, rest: null }
  },
  replay: ({ entryId }, actions) => replayMarks([entryId], actions),
})

/**
 * Without a `time` everything is marked that the server has when this is made. The request may get
 * there hours later, from a device without a connection, so it says until when. What comes after
 * that has not been seen by anybody.
 */
export const markAllReadTransaction = defineTransactionKind<
  MarkAllReadPayload,
  SyncedResult & { read: Record<string, number>; time?: EntryTimeRange }
>({
  kind: "reads.mark-all-read",
  apply(payload) {
    heldReads.notePrevious(payload, (entryId) => getEntry(entryId)?.read ?? undefined)
    if (payload.time) {
      entryActions.markEntryReadStatusInSession({
        ids: payload.ids,
        read: true,
        time: payload.time,
      })
      unreadActions.changeBatchInSession(payload.unreadCountById, "decrement")
    } else {
      // Not all that is there: after a restart that can be more than there was
      entryActions.markEntryReadStatusInSession({ entryIds: payload.entryIds, read: true })
      unreadActions.upsertManyInSession(
        payload.ids.map((id) => ({ id, count: 0 })),
        { optimistic: true },
      )
    }
  },
  async rollback(payload) {
    takeMarkBack(payload.entryIds, true)
    // `apply` only changed the displayed counts, and the queue no longer holds this
    // transaction, so deriving them again from the confirmed ones undoes it. The recount
    // after it may find the confirmed counts unchanged, or not get an answer at all.
    unreadActions.syncDisplayedCounts(payload.ids)
    await unreadSyncService.resetFromRemote().catch((error) => {
      console.error(error)
    })
  },
  noteFirstTry: ({ time }, madeAt) => (time || madeAt === undefined ? {} : { madeAt }),
  async execute(payloads, { madeAt }) {
    const { args, time } = payloads[0]!
    const until = madeAt === undefined ? time : getSeenTimeRange({}, madeAt, !!args.inboxId)
    const res = await api().reads.markAllAsRead({ ...args, ...until })
    return { read: res.data.read, lastSyncId: res.lastSyncId, time: until }
  },
  syncIdOf: (result) => result.lastSyncId,
  async persist(payloads, { read, time }, { awaitsSync, isInLog, isLogged }) {
    const payload = payloads[0]!
    if (!payload.time) {
      // The change log takes off what was marked, and adds what has come since
      if (!willSyncEngineDeliver()) {
        await unreadActions.upsertMany(payload.ids.map((id) => ({ id, count: 0 })))
      }
    } else if (!awaitsSync) {
      const finalUnreadList = Array.from(new Set([...payload.ids, ...Object.keys(read)])).map(
        (id) => ({
          id,
          count: Math.max(0, (payload.unreadBefore[id] ?? get().data[id] ?? 0) - (read[id] || 0)),
        }),
      )
      await unreadActions.upsertMany(finalUnreadList)
    }

    // The log names each entry that was marked, and what came after it may be newer
    if (isInLog && isLogged) return
    await EntryService.patchMany({ feedIds: payload.ids, entry: { read: true }, time })
  },
  overlays: (payload) =>
    payload.entryIds.map((entryId) => ({ key: entryReadOverlayKey(entryId), value: true })),
  rebaseUnread: (payload, counts) => {
    if (payload.time) {
      applyCountDelta(counts, payload.unreadCountById, "decrement")
      return
    }
    for (const id of payload.ids) {
      counts[id] = 0
    }
  },
})

/** Whether the change log says that entries are read which are marked here at the moment. */
const heldReads = createHeldRows<boolean>({
  getIds: ({ kind, payload }) =>
    kind.startsWith("reads.")
      ? getMarkedIds(
          payload as MarkEntriesReadPayload | MarkAllReadPayload | MarkEntryUnreadPayload,
        )
      : [],
  overlayKey: entryReadOverlayKey,
  // An entry that is not in the timeline, or not any more, is read for good at the server
  isUndoneBySilence: ({ kind }) => kind === markEntryUnreadTransaction.kind,
  release(rows) {
    for (const read of [true, false]) {
      const entryIds = Array.from(rows.keys()).filter((entryId) => rows.get(entryId) === read)
      if (entryIds.length === 0) continue
      entryActions.markEntryReadStatusInSession({ entryIds, read })
      void EntryService.patchMany({ entry: { read }, entryIds }).catch((error) => {
        console.error("[unread] failed to store what the change log said", error)
      })
    }
  },
})

// ---------------------------------------------------------------------------
// Sync service
// ---------------------------------------------------------------------------

class UnreadSyncService {
  /**
   * Bring the counters up to date after a user gesture. The delta feed does it when the sync
   * engine runs; the recount is the fallback. A refresh the user asked for also recounts
   * through the engine, at most once a minute, so counters that drifted from the list on
   * screen do not wait for the hourly calibration.
   */
  async refresh({ calibrate = false }: { calibrate?: boolean } = {}) {
    if (await ensureSyncedThroughEngine()) {
      if (calibrate) await requestUnreadCalibration({ isByHand: true })
      return
    }
    await this.resetFromRemote()
  }

  /**
   * Replace the confirmed counters with the server's. The answer names the sync id the
   * counts reflect, so the change log is not applied on top of what the snapshot already
   * contains; `fallbackSyncId` stands in for servers that do not name it.
   */
  async resetFromRemote({ fallbackSyncId }: { fallbackSyncId?: number } = {}) {
    const syncedThrough = transactionQueue.getSyncedThrough()
    let res = await this.fetchCounts(syncedThrough)
    // Another one that is asked for now has all that the change log has brought, unless the
    // server is behind.
    if (res.isBehind) res = await this.fetchCounts(syncedThrough)
    if (res.isBehind) return res.data
    const snapshotSyncId = res.lastSyncId ?? fallbackSyncId
    // Marks the server numbered up to the snapshot are counted by it, so they are not taken
    // off it again, as when a replayed mark was acknowledged while the first sync loaded.
    const countsAcknowledged =
      snapshotSyncId !== undefined && transactionQueue.markUnreadSnapshot(snapshotSyncId)

    if (!unreadActions.isConfirmedEqual(res.data)) {
      await unreadActions.upsertMany(res.data, { reset: true })
    } else if (countsAcknowledged) {
      unreadActions.syncDisplayedCounts()
    }
    if (snapshotSyncId !== undefined) {
      await recordUnreadSnapshotThroughEngine(snapshotSyncId)
    }
    return res.data
  }

  /**
   * The answer is behind if the change log went on from `syncedThrough` while it was on its way,
   * and moved the counters further than it knows. A low id alone does not say so: the server
   * deletes the rows of some days ago, and with them the last one that a device knows which was
   * away for so long.
   */
  private async fetchCounts(syncedThrough: number) {
    const { data, lastSyncId } = await api().reads.get({})
    await whenChangeLogPageApplied()
    const syncedSince = transactionQueue.getSyncedThrough()
    const isBehind =
      syncedSince > syncedThrough && lastSyncId !== undefined && lastSyncId < syncedSince
    return { data, lastSyncId, isBehind }
  }

  private async markAllAsRead({
    ids,
    time,
    args,
  }: {
    ids: FeedIdOrInboxHandle[]
    time?: EntryTimeRange
    args: MarkAllAsReadRequest
  }) {
    if (!ids || ids.length === 0) return

    if (!time) {
      // A mail can be dated ahead, and the last entry may have come within the same second
      const until = getServerNow() - UNCERTAIN_TIME_MS
      const entryIds = entryActions.collectEntryIdsToMarkInSession({ ids, read: true })
      const uncoveredIds = entryIds.filter((entryId) => {
        const { inboxHandle, publishedAt, insertedAt } = getEntry(entryId)!
        return +new Date(inboxHandle ? publishedAt : insertedAt) >= until
      })
      await this.markEntriesAsRead(uncoveredIds, { isPassedBy: true })
    }

    const entryIds = entryActions.collectEntryIdsToMarkInSession({ ids, read: true, time })
    const unreadBefore = Object.fromEntries(ids.map((id) => [id, get().data[id] ?? 0]))
    const unreadCountById = time ? countEntriesById(entryIds) : { ...unreadBefore }

    ids.forEach((id) => {
      if (id) {
        setFeedUnreadDirty(id)
      }
    })

    await transactionQueue.enqueue(markAllReadTransaction, {
      ids,
      entryIds,
      args,
      time,
      unreadCountById,
      unreadBefore,
    })
  }

  async markBatchAsRead({
    view,
    filter,
    time,
    excludePrivate,
  }: {
    view: FeedViewType | undefined
    filter?: {
      feedId?: string
      listId?: string
      feedIdList?: string[]
      inboxId?: string
      isCollection?: boolean
      insertedBefore?: number
    } | null
    time?: EntryTimeRange
    excludePrivate: boolean
  }) {
    const args: MarkAllAsReadRequest = {
      view: view === FeedViewType.All ? undefined : view,
      excludePrivate,
      ...filter,
      ...time,
    }
    if (view === FeedViewType.All) {
      delete args.view
    }

    if (filter?.feedIdList) {
      await this.markAllAsRead({ ids: filter.feedIdList, time, args })
    } else if (filter?.feedId) {
      await this.markAllAsRead({ ids: [filter.feedId], time, args })
    } else if (filter?.listId) {
      const feedIds = getListFeedIds(filter.listId)
      if (feedIds && feedIds.length > 0) {
        await this.markAllAsRead({ ids: feedIds, time, args })
      }
    } else if (filter?.inboxId) {
      await this.markAllAsRead({ ids: [filter.inboxId], time, args })
    } else {
      const feedIds = getTimelineFeedIdsByView({ view, excludePrivate, excludeHidden: true })
      await this.markAllAsRead({ ids: feedIds, time, args })
    }
  }

  /**
   * Mark a list as read as far as it was on the screen, or the `side` of an entry of it: what
   * the server had when the list was asked for, and what the list shows besides. That is what
   * came late with an older date, or on top of the list since, and what was published at the
   * same time as the entry.
   *
   * A list that only has what is stored on the device has no such time, and the server may have
   * more of which nobody has seen anything, so only what it shows is marked. Below an entry the
   * device may not have everything. There, only what the server got after the newest entry that
   * is stored is left out. The starred entries cannot be marked as a whole at the server.
   */
  async markSeenAsRead({
    entryIds,
    fetchedTime,
    side,
    ...scope
  }: Omit<Parameters<UnreadSyncService["markBatchAsRead"]>[0], "time"> & {
    /** The entries of the list in its order */
    entryIds: string[]
    fetchedTime?: number
    side?: ListSide
  }) {
    const entry = side && getEntry(side.entryId)
    if (side && !entry) return

    const insertedBefore =
      fetchedTime ?? (side?.position === "below" ? getNewestInsertedAt(entryIds) + 1 : undefined)
    if (insertedBefore !== undefined && !scope.filter?.isCollection) {
      const time = getSeenTimeRange(
        side ? getMarkReadTimeRange({ ...side, publishedAt: entry!.publishedAt }) : {},
        insertedBefore,
        !!scope.filter?.inboxId,
      )
      if ((time.startTime ?? 0) <= (time.endTime ?? Infinity)) {
        await this.markBatchAsRead({ ...scope, time })
      }
    }

    const seenIds = side ? getEntryIdsOnSide(entryIds, side) : entryIds
    await this.markEntriesAsRead(seenIds, { isPassedBy: true })
  }

  async markViewAsRead(view: FeedViewType, excludePrivate: boolean) {
    await this.markBatchAsRead({
      view: view === FeedViewType.All ? undefined : view,
      excludePrivate,
    })
  }

  async markFeedAsRead(feedId: string | string[], time?: EntryTimeRange) {
    const feedIds = Array.isArray(feedId) ? feedId : [feedId]

    await this.markBatchAsRead({
      view: undefined,
      excludePrivate: false,
      filter: {
        feedIdList: feedIds,
      },
      time,
    })
  }

  async markListAsRead(listId: string, time?: EntryTimeRange) {
    await this.markBatchAsRead({
      view: undefined,
      excludePrivate: false,
      filter: {
        listId,
      },
      time,
    })
  }

  private getReadEntryTargets(entryIds: string[]): ReadEntryTarget[] {
    const seenEntryIds = new Set<string>()
    const targets: ReadEntryTarget[] = []

    for (const entryId of entryIds) {
      if (seenEntryIds.has(entryId)) continue
      seenEntryIds.add(entryId)

      const entry = getEntry(entryId)
      if (!entry || entry.read || (!entry.feedId && !entry.inboxHandle)) continue

      targets.push({
        entryId,
        id: entry.inboxHandle || entry.feedId || "",
        isInbox: !!entry.inboxHandle,
      })
    }

    return targets
  }

  /**
   * Record the intent to mark entries as read. The optimistic effect is applied at once;
   * adjacent marks are sent to the server in a single request by the transaction queue.
   *
   * @param options.isPassedBy they are marked with a whole list, not because they were read
   */
  async markEntriesAsRead(entryIds: string[], options?: { isPassedBy?: boolean }) {
    const targets = this.getReadEntryTargets(entryIds)
    if (targets.length === 0) return

    const groups = [
      { isInbox: false, targets: targets.filter((target) => !target.isInbox) },
      { isInbox: true, targets: targets.filter((target) => target.isInbox) },
    ]

    for (const group of groups) {
      if (group.targets.length === 0) continue

      const unreadCountById = group.targets.reduce((acc, target) => {
        acc[target.id] = (acc[target.id] || 0) + 1
        return acc
      }, {} as UnreadStoreModel)

      Object.keys(unreadCountById).forEach((id) => {
        if (id) {
          setFeedUnreadDirty(id)
        }
      })

      await transactionQueue.enqueue(markEntriesReadTransaction, {
        entryIds: group.targets.map((target) => target.entryId),
        isInbox: group.isInbox,
        unreadCountById,
        ...(options?.isPassedBy && { isPassedBy: true }),
      })
    }
  }

  /**
   * @deprecated `markEntriesAsRead` already batches through the transaction queue.
   */
  queueEntriesAsRead(entryIds: string[]) {
    return this.markEntriesAsRead(entryIds)
  }

  private async markEntryReadStatus({ entryId, read }: { entryId: string; read: boolean }) {
    if (read) {
      return this.markEntriesAsRead([entryId])
    }

    const entry = getEntry(entryId)
    if (!entry || entry.read === read || (!entry.feedId && !entry.inboxHandle)) return

    const id: FeedIdOrInboxHandle = entry.inboxHandle || entry.feedId || ""
    const isInbox = !!entry.inboxHandle

    if (entry.feedId) {
      setFeedUnreadDirty(entry.feedId)
    }

    await transactionQueue.enqueue(markEntryUnreadTransaction, { entryId, isInbox, id })
  }

  async markEntryAsRead(entryId: string) {
    return this.markEntryReadStatus({ entryId, read: true })
  }

  async markEntryAsUnread(entryId: string) {
    return this.markEntryReadStatus({ entryId, read: false })
  }
}

// ---------------------------------------------------------------------------
// Store actions
// ---------------------------------------------------------------------------

type UnreadUpsertOptions = UnreadUpdateOptions & {
  /** @deprecated Every write that is not optimistic is confirmed state now. */
  fromRemote?: boolean
  /**
   * The write is the local guess of a transaction. It changes what is displayed but not the
   * confirmed counts, which only the server moves.
   */
  optimistic?: boolean
}

/**
 * Unread counters are derived on the server, so the client keeps two layers, like Linear
 * keeps a confirmed model under its local transactions:
 *
 * - the confirmed counts, moved by snapshots, by the change log and by transactions the
 *   server acknowledged without a change log, and the only thing written to the database;
 * - `data`, what the UI shows: the confirmed counts with every unsettled local transaction
 *   re-applied on top.
 *
 * A transaction therefore never has to predict its real effect: when the change log reports
 * what the server flipped, the prediction is simply dropped.
 */
class UnreadActions implements Hydratable, Resetable {
  private confirmed: UnreadStoreModel = {}

  async hydrate() {
    const unreads = await UnreadService.getUnreadAll()
    this.upsertManyInSession(unreads, { reset: true })
  }

  upsertManyInSession(unreads: UnreadSchema[], options?: UnreadUpsertOptions) {
    if (options?.optimistic) {
      const nextData = { ...useUnreadStore.getState().data }
      for (const unread of unreads) {
        nextData[unread.id] = unread.count
      }
      set({ data: nextData })
      return
    }

    if (options?.reset) {
      this.confirmed = {}
    }
    for (const unread of unreads) {
      this.confirmed[unread.id] = unread.count
    }
    this.syncDisplayedCounts(options?.reset ? undefined : unreads.map((unread) => unread.id))
  }

  /**
   * Derive the displayed counts from the confirmed ones and the unsettled local transactions.
   * Without `ids` everything is derived again, which also drops ids the server forgot.
   */
  syncDisplayedCounts(ids?: FeedIdOrInboxHandle[]) {
    const current = useUnreadStore.getState().data

    if (!ids) {
      const nextData = { ...this.confirmed }
      transactionQueue.rebaseUnreadCounts(nextData)
      if (!isEqual(nextData, current)) {
        set({ data: nextData })
      }
      return
    }

    if (ids.length === 0) return
    const scratch: UnreadStoreModel = {}
    for (const id of ids) {
      scratch[id] = this.confirmed[id] ?? 0
    }
    transactionQueue.rebaseUnreadCounts(scratch, new Set(ids))

    if (ids.every((id) => current[id] === scratch[id])) return
    const nextData = { ...current }
    for (const id of ids) {
      nextData[id] = scratch[id] ?? 0
    }
    set({ data: nextData })
  }

  /**
   * The change log says that entries were marked. The database has them as they are on the
   * server. On the screen a mark of this device wins until the log has reached it.
   */
  async applyConfirmedReads(entryIds: string[], read: boolean) {
    noteReads(entryIds, read)
    const shownIds = entryIds.filter((entryId) => !heldReads.hold(entryId, read))
    if (shownIds.length > 0) {
      entryActions.markEntryReadStatusInSession({ entryIds: shownIds, read })
    }
    await EntryService.patchMany({ entry: { read }, entryIds })
  }

  hasConfirmedUnread(ids: FeedIdOrInboxHandle[]) {
    return ids.some((id) => (this.confirmed[id] ?? 0) > 0)
  }

  isConfirmedEqual(counts: UnreadStoreModel) {
    return isEqual(counts, this.confirmed)
  }

  /** Adjust displayed counts only. Used by transaction kinds for optimistic effects. */
  changeBatchInSession(updates: UnreadStoreModel, type: "decrement" | "increment") {
    const entries = Object.entries(updates)
    if (entries.length === 0) return

    const nextData = { ...useUnreadStore.getState().data }
    applyCountDelta(nextData, updates, type)
    set({ data: nextData })
  }

  /**
   * Move confirmed counts by what the server reported: rows that flipped on any device, or
   * new unread entries. Increments commute, so the order of change-log pages does not matter.
   */
  async applyConfirmedDelta(deltas: UnreadStoreModel) {
    const ids = Object.keys(deltas).filter((id) => !!id && !!deltas[id])
    if (ids.length === 0) return

    for (const id of ids) {
      this.confirmed[id] = Math.max(0, (this.confirmed[id] ?? 0) + deltas[id]!)
    }
    this.syncDisplayedCounts(ids)
    await this.persistConfirmed(ids)
  }

  /**
   * Make the effect of an acknowledged transaction part of the confirmed counts. Only used
   * when no change log will report the real effect, so the prediction is all there is.
   */
  async commitLocalEffect(ids: FeedIdOrInboxHandle[], mutate: (counts: UnreadStoreModel) => void) {
    if (ids.length === 0) return
    const scratch: UnreadStoreModel = {}
    for (const id of ids) {
      scratch[id] = this.confirmed[id] ?? 0
    }
    mutate(scratch)
    for (const id of ids) {
      this.confirmed[id] = Math.max(0, scratch[id] ?? 0)
    }
    this.syncDisplayedCounts(ids)
    await this.persistConfirmed(ids)
  }

  private async persistConfirmed(ids: FeedIdOrInboxHandle[]) {
    await UnreadService.upsertMany(ids.map((id) => ({ id, count: this.confirmed[id] ?? 0 })))
  }

  async upsertMany(unreads: UnreadSchema[] | UnreadStoreModel, options?: UnreadUpsertOptions) {
    const normalizedUnreads = Array.isArray(unreads)
      ? unreads
      : Object.entries(unreads).map(([id, count]) => ({ id, count }))

    const tx = createTransaction()
    tx.store(() => this.upsertManyInSession(normalizedUnreads, options))
    // The database keeps the confirmed counts; pending transactions are replayed on top after a restart.
    tx.persist(() => UnreadService.upsertMany(normalizedUnreads, { reset: options?.reset }))
    await tx.run()
  }

  async changeBatch(updates: UnreadStoreModel, type: "decrement" | "increment") {
    const deltas: UnreadStoreModel = {}
    for (const [id, count] of Object.entries(updates)) {
      deltas[id] = type === "increment" ? count : -count
    }
    await this.applyConfirmedDelta(deltas)
  }

  addUnread(id: FeedIdOrInboxHandle, count = 1) {
    const cur = useUnreadStore.getState().data[id] ?? 0
    if (count <= 0) return cur
    void this.applyConfirmedDelta({ [id]: count })
    return cur
  }

  removeUnread(id: FeedIdOrInboxHandle, count = 1) {
    const cur = useUnreadStore.getState().data[id] ?? 0
    if (count <= 0) return cur
    void this.applyConfirmedDelta({ [id]: -count })
    return cur
  }

  incrementById(id: FeedIdOrInboxHandle, count: number) {
    return count > 0 ? this.addUnread(id, count) : this.removeUnread(id, -count)
  }

  async updateById(id: FeedIdOrInboxHandle | undefined | null, count: number) {
    if (!id) return
    if ((this.confirmed[id] ?? 0) === count && (useUnreadStore.getState().data[id] ?? 0) === count)
      return
    await this.upsertMany([{ id, count }])
  }

  subscribeUnreadCount(fn: (count: number) => void, immediately?: boolean) {
    const handler = (state: UnreadState): void => {
      let unread = 0
      for (const key in state.data) {
        unread += state.data[key] ?? 0
      }

      fn(unread)
    }
    if (immediately) {
      handler(get())
    }
    return useUnreadStore.subscribe(handler)
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      this.confirmed = {}
      heldReads.clear()
      set(initialUnreadStore)
    })

    tx.persist(() => {
      return UnreadService.reset()
    })

    await tx.run()
  }
}

export const unreadActions = new UnreadActions()
export const unreadSyncService = new UnreadSyncService()

// A settled transaction no longer overrides the confirmed counts. When the change log
// reported fewer flips than predicted, this is the moment the prediction is corrected.
transactionQueue.onSettled(({ records }) => {
  if (records.some((record) => record.kind.startsWith("reads."))) {
    unreadActions.syncDisplayedCounts()
  }

  // What is left after everything was marked has come since, or the count was wrong before
  const markedIds = records
    .filter(({ kind }) => kind === markAllReadTransaction.kind)
    .flatMap(({ payload }) => {
      const { ids, time } = payload as MarkAllReadPayload
      return time ? [] : ids
    })
  if (!willSyncEngineDeliver() || !unreadActions.hasConfirmedUnread(markedIds)) return
  void unreadSyncService.resetFromRemote().catch((error) => {
    console.error("[unread] failed to count what is left", error)
  })
})
