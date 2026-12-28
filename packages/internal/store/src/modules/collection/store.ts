import { FeedViewType } from "@follow/constants"
import type { CollectionSchema } from "@follow/database/schemas/types"
import { CollectionService } from "@follow/database/services/collection"

import { api } from "../../context"
import type { Hydratable, Resetable } from "../../lib/base"
import { createTransaction, createZustandStore } from "../../lib/helper"
import { findEach } from "../../sync/find-each"
import { createHeldRows } from "../../sync/held-rows"
import type { ListUnderWay } from "../../sync/lists-under-way"
import { noteStars } from "../../sync/lists-under-way"
import { collectionOverlayKey, isCollectionOverlayKey } from "../../sync/overlay-keys"
import type { TransactionPersistContext } from "../../sync/transaction-queue"
import { defineTransactionKind, transactionQueue } from "../../sync/transaction-queue"
import type { CollectionActionData, SyncAction } from "../../sync/types"
import { getEntry } from "../entry/getter"
import { invalidateEntriesQuery } from "../entry/hooks"

interface CollectionState {
  collections: Record<string, CollectionSchema>
}

const defaultState = {
  collections: {},
}

export const useCollectionStore = createZustandStore<CollectionState>("collection")(
  () => defaultState,
)

const get = useCollectionStore.getState
const set = useCollectionStore.setState

// ---------------------------------------------------------------------------
// Transaction kinds
// ---------------------------------------------------------------------------

interface UnstarPayload {
  entryId: string
  /** The collection row before it was removed, restored if the server rejects the change. */
  snapshot: CollectionSchema | null
}

interface SyncedResult {
  lastSyncId?: number
}

const findStar = (entryId: string, actions: SyncAction[], change: "I" | "D") =>
  findEach(
    [entryId],
    actions,
    ({ model, modelId, action }, id) =>
      model === "collection" && modelId === id && action === change,
  )

/** The star as a row of the change log has it. Null: it was taken away. */
const toLoggedStar = (
  entryId: string,
  { action, data }: Pick<SyncAction, "action" | "data">,
): CollectionSchema | null => {
  if (action !== "I") return null
  const { feedId, view, createdAt } = data as CollectionActionData
  return { entryId, feedId, view: view as FeedViewType, createdAt }
}

/** Whatever the change log said last of the star is what is shown once the own change is over. */
const replayStar = ({ entryId }: { entryId: string }, actions: SyncAction[]) => {
  const last = actions.findLast(
    ({ model, modelId }) => model === "collection" && modelId === entryId,
  )
  if (last) heldStars.hold(entryId, toLoggedStar(entryId, last))
}

/** What the change log has brought after an own change is in the database already. */
const withoutNewer = <P extends { entryId: string }>(
  payloads: P[],
  { isInLog }: TransactionPersistContext,
) => payloads.filter(({ entryId }) => !isInLog || heldStars.get(entryId) === undefined)

export const starEntryTransaction = defineTransactionKind<CollectionSchema, SyncedResult>({
  kind: "collections.star",
  apply(payload) {
    collectionActions.upsertManyInSession([payload])
  },
  rollback(payload) {
    collectionActions.deleteInSession(payload.entryId)
  },
  async execute(payloads) {
    const payload = payloads[0]!
    const res = await api().collections.post({ entryId: payload.entryId, view: payload.view })
    return { lastSyncId: res.lastSyncId }
  },
  syncIdOf: (result) => result.lastSyncId,
  async persist(payloads, _result, context) {
    await CollectionService.upsertMany(withoutNewer(payloads, context))
  },
  overlays: (payload) => [{ key: collectionOverlayKey(payload.entryId), value: payload }],
  findAnswer(payload, { actions }) {
    const found = findStar(payload.entryId, actions, "I")
    return found && { result: found.result, done: payload, rest: null }
  },
  replay: replayStar,
})

export const unstarEntryTransaction = defineTransactionKind<UnstarPayload, SyncedResult>({
  kind: "collections.unstar",
  apply(payload) {
    collectionActions.deleteInSession(payload.entryId)
  },
  rollback(payload) {
    if (payload.snapshot) {
      collectionActions.upsertManyInSession([payload.snapshot])
    }
  },
  async execute(payloads) {
    const res = await api().collections.delete({ entryId: payloads[0]!.entryId })
    return { lastSyncId: res.lastSyncId }
  },
  syncIdOf: (result) => result.lastSyncId,
  async persist(payloads, _result, context) {
    await CollectionService.deleteMany(
      withoutNewer(payloads, context).map((payload) => payload.entryId),
    )
  },
  overlays: (payload) => [{ key: collectionOverlayKey(payload.entryId), value: null }],
  findAnswer(payload, { actions }) {
    const found = findStar(payload.entryId, actions, "D")
    return found && { result: found.result, done: payload, rest: null }
  },
  replay: replayStar,
})

/** What the change log says about stars that are changed here at the moment. Null: no star. */
const heldStars = createHeldRows<CollectionSchema | null>({
  getIds: ({ kind, payload }) =>
    kind === starEntryTransaction.kind || kind === unstarEntryTransaction.kind
      ? [(payload as CollectionSchema | UnstarPayload).entryId]
      : [],
  overlayKey: collectionOverlayKey,
  release(rows) {
    for (const [entryId, collection] of rows) {
      void collectionActions.applyConfirmedStar(entryId, collection).catch((error) => {
        console.error("[collection] failed to store what the change log said", error)
      })
    }
  },
})

// ---------------------------------------------------------------------------
// Sync service
// ---------------------------------------------------------------------------

class CollectionSyncService {
  async starEntry({
    entryId,
    view,
    invalidate,
  }: {
    entryId: string
    view: FeedViewType
    invalidate?: boolean
  }) {
    const entry = getEntry(entryId)
    if (!entry) {
      return
    }

    await transactionQueue.enqueue(starEntryTransaction, {
      createdAt: new Date().toISOString(),
      entryId,
      feedId: entry.feedId,
      view,
    })

    if (invalidate) {
      invalidateEntriesQuery({ collection: true })
    }
  }

  async unstarEntry({ entryId, invalidate = true }: { entryId: string; invalidate?: boolean }) {
    const snapshot = get().collections[entryId] ?? null

    await transactionQueue.enqueue(unstarEntryTransaction, { entryId, snapshot })

    if (invalidate) invalidateEntriesQuery({ collection: true })
  }
}

// ---------------------------------------------------------------------------
// Store actions
// ---------------------------------------------------------------------------

const getPendingCollectionChanges = () => {
  const pendingStarIds = new Set<string>()
  const pendingUnstars = new Set<string>()

  for (const [key, value] of transactionQueue.getOverlays()) {
    if (!isCollectionOverlayKey(key)) continue
    const entryIds = value ? pendingStarIds : pendingUnstars
    entryIds.add(key.slice(key.indexOf(":") + 1))
  }

  return { pendingStarIds, pendingUnstars }
}

class CollectionActions implements Hydratable, Resetable {
  async hydrate() {
    const collections = await CollectionService.getCollectionAll()
    collectionActions.upsertManyInSession(collections)
  }

  upsertManyInSession(collections: CollectionSchema[]) {
    const state = get()
    const nextCollections: CollectionState["collections"] = { ...state.collections }
    collections.forEach((collection) => {
      if (!collection.entryId) return
      nextCollections[collection.entryId] = collection
    })
    set({
      ...state,
      collections: nextCollections,
    })
  }

  async upsertMany(collections: CollectionSchema[]) {
    const tx = createTransaction()
    tx.store(() => {
      this.upsertManyInSession(collections)
    })
    tx.persist(() => {
      return CollectionService.upsertMany(collections)
    })
    await tx.run()
  }

  /**
   * Apply a server snapshot of collections while keeping local stars and unstars that the
   * server has not acknowledged yet, and what the device has learned since it was asked for.
   */
  async reconcileFromRemote({
    collections,
    entryIdsNotInCollections,
    completeView,
    list,
  }: {
    collections: CollectionSchema[]
    entryIdsNotInCollections: string[]
    /** These are all stars of this view. What else has one there has lost it */
    completeView?: FeedViewType
    list?: ListUnderWay
  }) {
    const { pendingStarIds, pendingUnstars } = getPendingCollectionChanges()
    const starredIds = new Set(collections.map(({ entryId }) => entryId))
    const lostIds =
      completeView === undefined
        ? []
        : Object.values(get().collections)
            .filter(({ view }) => completeView === FeedViewType.All || view === completeView)
            .map(({ entryId }) => entryId)
            .filter((entryId) => !starredIds.has(entryId))

    const unstarredIds = [...entryIdsNotInCollections, ...lostIds]
    const isAsListed = (entryId: string) => !list?.stars.has(entryId)
    if (list) noteStars([...starredIds, ...unstarredIds].filter(isAsListed), list)

    await this.upsertMany(
      collections.filter(({ entryId }) => isAsListed(entryId) && !pendingUnstars.has(entryId)),
    )
    await this.delete(
      unstarredIds.filter((entryId) => isAsListed(entryId) && !pendingStarIds.has(entryId)),
    )
  }

  /** The server moves the stars of a feed to another view along with it. No row of the log says so. */
  async moveWithFeed(feedId: string, view: FeedViewType) {
    const moved = Object.values(get().collections).filter((one) => one.feedId === feedId)
    this.upsertManyInSession(moved.map((collection) => ({ ...collection, view })))
    await CollectionService.moveFeed(feedId, view)
  }

  /**
   * The change log says that an entry was starred, or is not any more. The database has it as it
   * is on the server. On the screen a change of this device wins until the log has reached it.
   */
  async applyConfirmedStar(entryId: string, collection: CollectionSchema | null) {
    noteStars([entryId])
    if (!heldStars.hold(entryId, collection)) {
      if (collection) this.upsertManyInSession([collection])
      else this.deleteInSession(entryId)
    }
    await (collection
      ? CollectionService.upsertMany([collection])
      : CollectionService.deleteMany([entryId]))
  }

  deleteInSession(entryId: string | string[]) {
    const normalizedEntryId = Array.isArray(entryId) ? entryId : [entryId]

    const state = useCollectionStore.getState()
    const nextCollections: CollectionState["collections"] = {
      ...state.collections,
    }

    normalizedEntryId.forEach((id) => {
      delete nextCollections[id]
    })
    set({
      ...state,
      collections: nextCollections,
    })
  }

  async delete(entryId: string | string[]) {
    const entryIdsInCollection = new Set(Object.keys(get().collections))
    const normalizedEntryId = (Array.isArray(entryId) ? entryId : [entryId]).filter((id) =>
      entryIdsInCollection.has(id),
    )

    if (normalizedEntryId.length === 0) return

    const tx = createTransaction()
    tx.store(() => {
      this.deleteInSession(entryId)
    })
    tx.persist(() => {
      return CollectionService.deleteMany(normalizedEntryId)
    })
    await tx.run()
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      heldStars.clear()
      set(defaultState)
    })

    tx.persist(() => {
      return CollectionService.reset()
    })

    await tx.run()
  }
}

export const collectionActions = new CollectionActions()
export const collectionSyncService = new CollectionSyncService()
