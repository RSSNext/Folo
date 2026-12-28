import { FeedViewType } from "@follow/constants"
import { EntryService } from "@follow/database/services/entry"
import { InboxService } from "@follow/database/services/inbox"
import { ListService } from "@follow/database/services/list"
import { SyncMetaService } from "@follow/database/services/sync-meta"
import { FollowAPIError } from "@follow-app/client-sdk"

import { syncApi } from "../context"
import type { Resetable } from "../lib/base"
import { isEntryStarred } from "../modules/collection/getter"
import { collectionActions } from "../modules/collection/store"
import { invalidateEntriesQuery, refreshEntriesHead } from "../modules/entry/hooks"
import { entryActions } from "../modules/entry/store"
import { setFeedUnreadDirty, setFeedUnreadDirtyMany } from "../modules/feed/hooks"
import { feedActions } from "../modules/feed/store"
import { inboxActions, useInboxStore } from "../modules/inbox/store"
import { getListById } from "../modules/list/getters"
import { listActions } from "../modules/list/store"
import { getSubscriptionById } from "../modules/subscription/getter"
import {
  clearUnreadOfUnfollowed,
  subscriptionActions,
  subscriptionSyncService,
} from "../modules/subscription/store"
import type { SubscriptionModel } from "../modules/subscription/types"
import { getInboxStoreId } from "../modules/subscription/utils"
import { unreadActions, unreadSyncService } from "../modules/unread/store"
import { whoami } from "../modules/user/getters"
import { useUserStore } from "../modules/user/store"
import { apiMorph } from "../morph/api"
import { getSyncModelHandler, getSyncModelHandlers } from "./model-registry"
import { getServerNow } from "./server-clock"
import { registerSyncEngine, setSyncEngineActive, setSyncEngineBootstrapping } from "./sync-status"
import { isNavigatorOnline, LAST_SYNC_ID_KEY, transactionQueue } from "./transaction-queue"
import type {
  CollectionActionData,
  InboxEntryActionData,
  ListActionData,
  SyncAction,
  SyncDeltaResponse,
  TimelineNewEntriesActionData,
  TimelineReadActionData,
} from "./types"

/**
 * Incremental synchronization of user-owned models, modelled on Linear's sync engine.
 *
 * The client keeps `lastSyncId`, the highest change-log id it applied. A bootstrap takes
 * the current id from the server and then loads full snapshots; every later pull asks for
 * the actions recorded after the cursor and applies them to the stores. Pending local
 * transactions keep precedence through the transaction queue's overlays.
 *
 * Once a cursor exists the snapshots are not needed for freshness any more: the local
 * database plus the delta feed is the state. Snapshots are only taken again as a rare
 * calibration, for the things the change log cannot express: unread entries ageing out of
 * the retention window, and feed metadata, which is not owned by the user.
 */

const UNREAD_CALIBRATED_AT_KEY = "unreadCalibratedAt"
/** The sync id the last unread snapshot reflects; counters logged up to it are not applied again. */
const UNREAD_SNAPSHOT_SYNC_ID_KEY = "unreadSnapshotSyncId"
const SUBSCRIPTIONS_CALIBRATED_AT_KEY = "subscriptionsCalibratedAt"
/** How often a recount has failed in a row, and when it did last. Not there once one was made. */
const UNREAD_RECOUNT_FAILURES_KEY = "unreadRecountFailures"
type CalibrationKey = typeof UNREAD_CALIBRATED_AT_KEY | typeof SUBSCRIPTIONS_CALIBRATED_AT_KEY
/** Set once a registered model was loaded in full, so later launches rely on the change log. */
const modelBootstrappedKey = (model: string) => `bootstrapped:${model}`
const PULL_INTERVAL_MS = 60_000
const UNREAD_CALIBRATION_INTERVAL_MS = 60 * 60_000
const SUBSCRIPTIONS_CALIBRATION_INTERVAL_MS = 24 * 60 * 60_000
/** A recount asked for by the UI is not repeated more often than this, nor one that failed. */
const REQUESTED_CALIBRATION_MIN_INTERVAL_MS = 60_000
/** `ensureSynced` callers arriving within this window share the previous pull. */
const FRESH_PULL_WINDOW_MS = 5000
/** The server hides actions younger than one second; wait a bit longer after an ack. */
const ACK_PULL_DELAY_MS = 1500
const MAX_PAGES_PER_PULL = 20
/**
 * The server logs new entries only for accounts that asked for changes within the last hour and a
 * half to two hours. After this time the log does not tell whether something came meanwhile.
 */
const UNLOGGED_ENTRIES_AFTER_MS = 60 * 60_000
/** Times of the server are named to the second, and by more than one machine. */
const CLOCK_TOLERANCE_MS = 2000

export type SyncPullReason = "launch" | "resume" | "interval" | "ack" | "manual"

type SubscriptionSyncPayload = Parameters<typeof apiMorph.toSubscription>[0][number]

interface PullSummary {
  /** An action changed unread counters in a way only a recount can resolve. */
  refreshUnread: boolean
  /** Views whose timelines changed structurally: a subscription or list membership moved. */
  invalidateViews: Set<FeedViewType>
  /** Another device starred an entry or took a star away. */
  invalidateCollections: boolean
  /** Views that received new entries; only the head of their lists needs fetching. */
  newEntryViews: Set<FeedViewType>
  /** When the newest of those entries was logged, to skip lists fetched after it. */
  newestEntryAt: number
  /**
   * Unread increments of consecutive new-entry actions, applied together. They commute, but the
   * other actions may set counts outright, so they are applied before any other action.
   */
  pendingUnreadDeltas: Record<string, number>
  /** Feeds of those actions whose unread entries need fetching again. */
  pendingDirtyFeedIds: Set<string>
}

const createPullSummary = (): PullSummary => ({
  refreshUnread: false,
  invalidateViews: new Set(),
  invalidateCollections: false,
  newEntryViews: new Set(),
  newestEntryAt: 0,
  pendingUnreadDeltas: {},
  pendingDirtyFeedIds: new Set(),
})

/**
 * Whether what was noted at a time is less than so long ago. A time in the future counts as long
 * ago: somebody has set the clock back since, and it can take days until it has caught up.
 */
const isRecent = (time: number, durationMs: number, now = Date.now()) => {
  const passed = now - time
  return passed > -CLOCK_TOLERANCE_MS && passed < durationMs
}

interface RecountFailures {
  count: number
  /** By the clock of the device */
  at: number
}

const NO_RECOUNT_FAILURES: RecountFailures = { count: 0, at: 0 }

/**
 * Twice as long after each failure, an hour at most. When the server cannot count any more, all
 * devices ask again, and that must not be what keeps it from recovering.
 */
const getRecountDelay = ({ count }: RecountFailures) =>
  Math.min(UNREAD_CALIBRATION_INTERVAL_MS, REQUESTED_CALIBRATION_MIN_INTERVAL_MS * 2 ** (count - 1))

const isNewEntriesAction = (action: SyncAction) =>
  action.model === "timeline" && action.action === "N"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const addView = (views: Set<FeedViewType>, view: FeedViewType | undefined) => {
  if (typeof view !== "number") return
  views.add(view)
  views.add(FeedViewType.All)
}

const isCountRecord = (value: unknown): value is Record<string, number> =>
  isRecord(value) && Object.values(value).every((count) => typeof count === "number")

/**
 * What SQLite says on a phone that is full, which drizzle wraps. Everything is loaded again for
 * this, so no other error may count: a phone that is locked has some with every device.
 */
const isStorageFull = (error: unknown): boolean =>
  error instanceof Error &&
  (error.message.includes("database or disk is full") || isStorageFull(error.cause))

class SyncEngine implements Resetable {
  private lastSyncId: number | null = null
  private loaded = false
  private unavailable = false
  /** 0 as long as the counts are not what they should be */
  private unreadCalibratedAt = 0
  private isRecounting = false
  private recountFailures = NO_RECOUNT_FAILURES
  private unreadSnapshotSyncId = 0
  private subscriptionsCalibratedAt = 0
  private lastPullFinishedAt = 0
  /** The last pull fetched the change log, and did not fail or have a reason not to try. */
  private hasPulled = false
  /** Something that the change log brought could not be stored, and does not come again. */
  private areChangesMissing = false
  /** What is left to do for the pages that were applied. */
  private summary: PullSummary | null = null
  /** The app was started or came back, and has not got the changes since. */
  private isReturning = false
  /** Models whose actions were skipped this session because nobody handled them yet. */
  private unhandledModels = new Set<string>()
  /**
   * Views that received new entries while the user was reading. Their lists are left alone
   * until the next return to the app, which is when they are brought up to date.
   */
  private pendingNewEntryViews = new Set<FeedViewType>()
  private pendingNewestEntryAt = 0
  /** Any list can have new entries that were not logged, as nobody asked for changes for long. */
  private hasUnloggedEntries = false
  /** When the change log was fetched last in this session, by the clock of the server */
  private lastFetchedAt = 0
  private pulling: Promise<void> | null = null
  private applyingPage: Promise<void> | null = null
  private bootstrapping: Promise<void> | null = null
  private pullTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private listenersAttached = false
  private detachQueueListener: (() => void) | null = null

  getLastSyncId() {
    return this.lastSyncId
  }

  /** False once the server answered 404 for the sync endpoints; the app then keeps its full refetch behaviour. */
  isAvailable() {
    return !this.unavailable
  }

  /** Load the cursor, attach the triggers and run the first pull. Call once after hydration. */
  async start() {
    await this.loadCursor()
    this.attachListeners()
    this.schedulePull("launch")
  }

  private async loadCursor() {
    if (this.loaded) return
    try {
      const [
        stored,
        unreadCalibratedAt,
        unreadSnapshotSyncId,
        subscriptionsCalibratedAt,
        recountFailures,
      ] = await Promise.all([
        SyncMetaService.get(LAST_SYNC_ID_KEY),
        SyncMetaService.get(UNREAD_CALIBRATED_AT_KEY),
        SyncMetaService.get(UNREAD_SNAPSHOT_SYNC_ID_KEY),
        SyncMetaService.get(SUBSCRIPTIONS_CALIBRATED_AT_KEY),
        SyncMetaService.get(UNREAD_RECOUNT_FAILURES_KEY),
      ])
      const parsed = stored === null ? Number.NaN : Number(stored)
      this.lastSyncId = Number.isFinite(parsed) ? parsed : null
      this.unreadCalibratedAt = Number(unreadCalibratedAt) || 0
      this.unreadSnapshotSyncId = Number(unreadSnapshotSyncId) || 0
      this.subscriptionsCalibratedAt = Number(subscriptionsCalibratedAt) || 0
      setSyncEngineActive(this.lastSyncId !== null)
      if (this.lastSyncId !== null) transactionQueue.markSynced(this.lastSyncId)
      // Last, as nothing else may depend on whether it can be read
      if (recountFailures) this.recountFailures = JSON.parse(recountFailures)
    } catch (error) {
      console.error("[sync-engine] failed to load the sync cursor", error)
    }
    this.loaded = true
  }

  /** The network or the app came back: pull as soon as possible, unless that was just done. */
  resume() {
    // Coming back fires more than one event (focus, visibility); one pull covers them.
    const isFresh = isRecent(this.lastPullFinishedAt, FRESH_PULL_WINDOW_MS)
    if (this.pulling) {
      void this.pull("resume")
    } else if (this.hasPulled && isFresh) {
      void this.refreshLists()
    } else {
      this.schedulePull("resume")
    }
  }

  schedulePull(reason: SyncPullReason, delayMs = 0) {
    if (this.pullTimer) {
      clearTimeout(this.pullTimer)
    }
    this.pullTimer = setTimeout(() => {
      this.pullTimer = null
      void this.pull(reason)
    }, delayMs)
  }

  /**
   * Ask for changes, or wait for the answer if that is under way. New entries only come into the
   * lists on the screen when the app is started or comes back. While someone may be reading they
   * stay as they are, whatever has the app ask for changes.
   */
  pull(reason: SyncPullReason = "manual"): Promise<void> {
    const isReturn = reason === "launch" || reason === "resume"
    this.isReturning ||= isReturn
    if (this.pulling) {
      if (!isReturn) return this.pulling
      // Many requests fail that the system has cut off in the background, so it asks once more
      return this.pulling.then(() =>
        this.isReturning && !this.pulling ? this.pull(reason) : undefined,
      )
    }

    this.pulling = this.runPull()
      .catch(async (error) => {
        console.error("[sync-engine] pull failed", error)
        await transactionQueue.forgetServerErrors()
        return false
      })
      .then((hasPulled) => {
        this.hasPulled = hasPulled
      })
      .finally(() => {
        this.pulling = null
        this.lastPullFinishedAt = Date.now()
      })
    const completed = this.pulling.then(() => this.completeReturn())
    return isReturn ? completed : this.pulling
  }

  /** A return lasts until the app got an answer, whatever had it ask. */
  private async completeReturn() {
    if (!this.isReturning || !this.hasPulled) return
    this.isReturning = false
    await this.refreshLists()
  }

  /**
   * Bring the stores up to date through the engine and say whether that was possible.
   *
   * `true` means the local stores are the state: either the delta feed was applied on top of
   * the local snapshot, or a bootstrap just loaded everything. Callers must not fetch their
   * own snapshot then. `false` means the engine cannot help (logged out, or the server has no
   * sync endpoints) and the caller has to fall back to its full request.
   *
   * A pull that fails with a cursor in place still answers `true`: the local snapshot is the
   * best state there is, and the next trigger retries.
   */
  async ensureSynced(): Promise<boolean> {
    if (this.unavailable || !whoami()) return false
    if (this.pulling || !isRecent(this.lastPullFinishedAt, FRESH_PULL_WINDOW_MS)) {
      await this.pull("manual")
    }
    return !this.unavailable && this.lastSyncId !== null
  }

  /**
   * Pick up a change the server made outside the transaction queue, for instance an import.
   * The delay covers the second during which the server hides fresh actions. `false` means that
   * the change log could not be fetched.
   */
  async catchUp(delayMs = ACK_PULL_DELAY_MS): Promise<boolean> {
    if (this.unavailable || this.lastSyncId === null) return false
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    await this.pull("manual")
    return !this.unavailable && this.lastSyncId !== null && this.hasPulled
  }

  /**
   * The UI noticed counters that cannot be right. Recount, but not more often than once a
   * minute: the usual cause is a list that is simply ahead of the next pull. Whoever asks for it
   * `isByHand` need not wait any longer than that, also if it has failed several times.
   */
  async requestUnreadCalibration({ isByHand = false }: { isByHand?: boolean } = {}) {
    if (isRecent(this.unreadCalibratedAt, REQUESTED_CALIBRATION_MIN_INTERVAL_MS)) return
    const hasJustFailed = isRecent(this.recountFailures.at, REQUESTED_CALIBRATION_MIN_INTERVAL_MS)
    if (this.isRecounting || (isByHand ? hasJustFailed : this.isRecountHeldOff())) return
    await this.calibrateUnread()
  }

  /** Take the server's current id, then load full snapshots. Later pulls are incremental. */
  bootstrap() {
    this.bootstrapping = this.loadSnapshots()
    return this.bootstrapping
  }

  private async loadSnapshots() {
    this.areChangesMissing = false
    let lastSyncId: number
    try {
      const response = await syncApi().state()
      lastSyncId = response.data.lastSyncId
    } catch (error) {
      if (this.markUnavailableIfMissing(error)) return
      throw error
    }

    // A change acknowledged from now on is after the cursor, so the first pull delivers its
    // real effect. Committing its own prediction as well would count it twice, as when an
    // outbox replay on a fresh profile is acknowledged while the snapshots load.
    setSyncEngineBootstrapping(true)
    try {
      await subscriptionSyncService.fetch()
      await this.markCalibrated(SUBSCRIPTIONS_CALIBRATED_AT_KEY)
      // The snapshot reflects at least the id read above; the response may name a later one.
      await unreadSyncService.resetFromRemote({ fallbackSyncId: lastSyncId })
      await this.markCalibrated(UNREAD_CALIBRATED_AT_KEY)
      await this.bootstrapRegisteredModels({ force: true })
      await this.setLastSyncId(lastSyncId)
    } finally {
      setSyncEngineBootstrapping(false)
    }
  }

  /**
   * Load registered models that were never loaded in full on this account. With `force`
   * every model is loaded again, because the engine lost its place in the change log.
   */
  private async bootstrapRegisteredModels({ force = false }: { force?: boolean } = {}) {
    await Promise.all(
      Array.from(getSyncModelHandlers(), async ([model, handler]) => {
        if (!handler.bootstrap) return
        const key = modelBootstrappedKey(model)
        try {
          if (!force && (await SyncMetaService.get(key)) !== null) return
          await handler.bootstrap()
          await SyncMetaService.set(key, "1")
          this.unhandledModels.delete(model)
        } catch (error) {
          // The flag stays unset, so the next pull tries again.
          console.error(`[sync-engine] failed to bootstrap ${model}`, error)
        }
      }),
    )
  }

  /** Not with every change, return and start while the server cannot answer. */
  private isRecountHeldOff() {
    return isRecent(this.recountFailures.at, getRecountDelay(this.recountFailures))
  }

  /** It is due until it is done, also after the next start: a later pull tries again. */
  private async calibrateUnread() {
    this.isRecounting = true
    this.unreadCalibratedAt = 0
    await this.storeCalibrationTime(UNREAD_CALIBRATED_AT_KEY, 0)
    try {
      await this.takeUnreadSnapshot()
    } catch (error) {
      console.error("[sync-engine] failed to recount unread entries", error)
      await this.noteRecountFailure()
      return
    } finally {
      this.isRecounting = false
    }
    await this.markCalibrated(UNREAD_CALIBRATED_AT_KEY)
  }

  private async noteRecountFailure() {
    this.recountFailures = { count: this.recountFailures.count + 1, at: Date.now() }
    const stored = JSON.stringify(this.recountFailures)
    await SyncMetaService.set(UNREAD_RECOUNT_FAILURES_KEY, stored).catch((error) => {
      console.error("[sync-engine] failed to persist that a recount failed", error)
    })
  }

  private async forgetRecountFailures() {
    if (this.recountFailures.count === 0) return
    this.recountFailures = NO_RECOUNT_FAILURES
    await SyncMetaService.delete(UNREAD_RECOUNT_FAILURES_KEY).catch((error) => {
      console.error("[sync-engine] failed to forget that a recount failed", error)
    })
  }

  /**
   * Recount through `/reads`. The snapshot is paired with the sync id it reflects, so the
   * counters of actions logged before it are not added on top when the log delivers them
   * later. That happens whenever the snapshot runs ahead of the pull that carries those
   * actions: a poll answered from a stale head, or new-entry hints logged seconds earlier.
   *
   * A server that does not name the id in its answer gets the state read just before: every
   * action visible then has its change inside a snapshot taken afterwards.
   */
  private async takeUnreadSnapshot() {
    const fallbackSyncId = await syncApi()
      .state()
      .then((response) => response.data.lastSyncId)
      .catch(() => undefined)
    await unreadSyncService.resetFromRemote({ fallbackSyncId })
  }

  /** Remember how far the log was reflected by the last unread snapshot. */
  async recordUnreadSnapshot(lastSyncId: number) {
    if (!Number.isFinite(lastSyncId) || lastSyncId <= this.unreadSnapshotSyncId) return
    this.unreadSnapshotSyncId = lastSyncId
    await SyncMetaService.set(UNREAD_SNAPSHOT_SYNC_ID_KEY, String(lastSyncId)).catch((error) => {
      console.error("[sync-engine] failed to persist the unread snapshot id", error)
    })
  }

  /** If it fails, the next start tries again, or this one a day later. */
  private async calibrateSubscriptions() {
    this.subscriptionsCalibratedAt = Date.now()
    try {
      await subscriptionSyncService.fetch()
    } catch (error) {
      console.error("[sync-engine] failed to refresh subscriptions", error)
      return
    }
    await this.markCalibrated(SUBSCRIPTIONS_CALIBRATED_AT_KEY)
  }

  private async markCalibrated(key: CalibrationKey) {
    const now = Date.now()
    if (key === UNREAD_CALIBRATED_AT_KEY) {
      this.unreadCalibratedAt = now
      await this.forgetRecountFailures()
    } else {
      this.subscriptionsCalibratedAt = now
    }
    await this.storeCalibrationTime(key, now)
  }

  private async storeCalibrationTime(key: CalibrationKey, time: number) {
    await SyncMetaService.set(key, String(time)).catch((error) => {
      console.error("[sync-engine] failed to persist the calibration time", error)
    })
  }

  /** Forget the cursor. Used on logout; the next start bootstraps again. */
  async reset() {
    this.clearInSession()
    // Every key in the table belongs to the signed-in account: the cursor, calibration times,
    // the bootstrap flags and documents of registered models, and the feed store's resolved URLs.
    await SyncMetaService.reset().catch((error) => {
      console.error("[sync-engine] failed to clear the sync cursor", error)
    })
  }

  clearInSession() {
    if (this.pullTimer) {
      clearTimeout(this.pullTimer)
      this.pullTimer = null
    }
    this.lastSyncId = null
    this.loaded = false
    this.unavailable = false
    this.unreadCalibratedAt = 0
    this.isRecounting = false
    this.recountFailures = NO_RECOUNT_FAILURES
    this.unreadSnapshotSyncId = 0
    this.subscriptionsCalibratedAt = 0
    this.lastPullFinishedAt = 0
    this.hasPulled = false
    this.areChangesMissing = false
    this.summary = null
    this.isReturning = false
    this.unhandledModels.clear()
    this.pendingNewEntryViews.clear()
    this.pendingNewestEntryAt = 0
    this.hasUnloggedEntries = false
    this.lastFetchedAt = 0
    setSyncEngineActive(false)
    setSyncEngineBootstrapping(false)
  }

  /** Something that the server has said could not be stored. The next start asks again if so. */
  noteFailedWrite(error: unknown) {
    if (isStorageFull(error)) this.areChangesMissing = true
  }

  /** Returns whether the change log was fetched. */
  private async runPull() {
    if (this.unavailable || !whoami() || !isNavigatorOnline()) return false
    await this.loadCursor()

    if (this.lastSyncId === null) {
      await this.bootstrap()
      this.noteFetch()
      return true
    }

    // What an earlier page asked for is still to be done if a later one could not be fetched
    const summary = (this.summary ??= createPullSummary())
    let cursor = this.lastSyncId

    for (let page = 0; page < MAX_PAGES_PER_PULL; page++) {
      let response: Awaited<ReturnType<ReturnType<typeof syncApi>["delta"]>>
      try {
        response = await syncApi().delta({ lastSyncId: cursor })
      } catch (error) {
        if (this.markUnavailableIfMissing(error)) return false
        throw error
      }
      this.noteFetch()

      const { data } = response
      if (data.reset) {
        await this.bootstrap()
        this.summary = null
        return true
      }

      this.applyingPage = this.applyPage(data, summary)
      await this.applyingPage
      cursor = Math.max(cursor, data.lastSyncId)

      if (!data.hasMore) break
    }

    // After the delta, so a snapshot taken now is never overwritten by an older action.
    await this.bootstrapRegisteredModels()
    this.summary = null
    await this.finishPull(summary)
    return true
  }

  private noteFetch() {
    const now = getServerNow()
    this.hasUnloggedEntries ||=
      this.lastFetchedAt > 0 && !isRecent(this.lastFetchedAt, UNLOGGED_ENTRIES_AFTER_MS, now)
    this.lastFetchedAt = now
  }

  /** Resolves when the counters are what the change log says up to the cursor. */
  async whenPageApplied() {
    await this.applyingPage?.catch(() => {})
  }

  /** Resolves when everything is what the server says up to the cursor. */
  async whenApplied() {
    await Promise.allSettled([this.applyingPage, this.bootstrapping])
  }

  /**
   * What a page changes and the cursor are not stored in one transaction. If the app is ended in
   * between, the page comes again after the start, and moves the counts a second time. Until all
   * is stored, the database says that they were never calibrated, so they are counted anew then.
   * It goes on to say so if the page asks for that, until it is done.
   */
  private async applyPage(data: SyncDeltaResponse["data"], summary: PullSummary) {
    const hasActions = data.actions.length > 0
    if (hasActions) {
      await this.storeCalibrationTime(UNREAD_CALIBRATED_AT_KEY, 0)
      await this.applyActions(data.actions, summary)
    }
    if (this.lastSyncId !== null && data.lastSyncId > this.lastSyncId) {
      await this.setLastSyncId(data.lastSyncId)
    }
    if (hasActions && !summary.refreshUnread) {
      await this.storeCalibrationTime(UNREAD_CALIBRATED_AT_KEY, this.unreadCalibratedAt)
    }
  }

  private async finishPull(summary: PullSummary) {
    // One that is under way has begun before the change
    if (summary.refreshUnread) this.unreadCalibratedAt = 0
    const isDue = !isRecent(this.unreadCalibratedAt, UNREAD_CALIBRATION_INTERVAL_MS)
    if (isDue && (summary.refreshUnread || !this.isRecounting) && !this.isRecountHeldOff()) {
      await this.calibrateUnread()
    }
    if (!isRecent(this.subscriptionsCalibratedAt, SUBSCRIPTIONS_CALIBRATION_INTERVAL_MS)) {
      await this.calibrateSubscriptions()
    }

    if (summary.invalidateViews.size > 0) {
      invalidateEntriesQuery({ views: Array.from(summary.invalidateViews) })
      for (const view of summary.invalidateViews) {
        this.pendingNewEntryViews.delete(view)
      }
    }
    if (summary.invalidateCollections) {
      invalidateEntriesQuery({ collection: true })
    }

    for (const view of summary.newEntryViews) {
      if (!summary.invalidateViews.has(view)) this.pendingNewEntryViews.add(view)
    }
    this.pendingNewestEntryAt = Math.max(this.pendingNewestEntryAt, summary.newestEntryAt)
  }

  /**
   * Bring the new entries into the lists on the screen that the pulls have named so far, or into
   * all of them if some may not have been named. They never rearrange what is already loaded, so
   * only the edge of the lists is fetched.
   */
  private async refreshLists() {
    const views = Array.from(this.pendingNewEntryViews)
    const since = this.pendingNewestEntryAt
    const areAllDue = this.hasUnloggedEntries
    this.pendingNewEntryViews.clear()
    this.pendingNewestEntryAt = 0
    this.hasUnloggedEntries = false
    if (views.length === 0 && !areAllDue) return

    await refreshEntriesHead(areAllDue ? {} : { views, since }).catch((error) => {
      console.error("[sync-engine] failed to fetch new entries", error)
      // The next return tries again
      for (const view of views) this.pendingNewEntryViews.add(view)
      this.pendingNewestEntryAt = Math.max(this.pendingNewestEntryAt, since)
      this.hasUnloggedEntries ||= areAllDue
    })
  }

  private async applyActions(actions: SyncAction[], summary: PullSummary) {
    for (const action of actions) {
      try {
        if (!isNewEntriesAction(action)) {
          await this.flushNewEntryCounters(summary)
        }
        await this.applyAction(action, summary)
      } catch (error) {
        console.error(`[sync-engine] failed to apply ${action.model}/${action.action}`, error)
        this.noteFailedWrite(error)
        // It has not come as far as the counts
        if (isStorageFull(error)) summary.refreshUnread = true
      }
    }
    try {
      await this.flushNewEntryCounters(summary)
    } catch (error) {
      console.error("[sync-engine] failed to apply new entry counters", error)
      summary.refreshUnread = true
    }
  }

  /**
   * A night away can bring thousands of new-entry actions, so their counters are written in one
   * store update and one database write per run instead of one per action.
   */
  private async flushNewEntryCounters(summary: PullSummary) {
    const deltas = summary.pendingUnreadDeltas
    const dirtyFeedIds = summary.pendingDirtyFeedIds
    summary.pendingUnreadDeltas = {}
    summary.pendingDirtyFeedIds = new Set()

    if (dirtyFeedIds.size > 0) setFeedUnreadDirtyMany(dirtyFeedIds)
    await unreadActions.applyConfirmedDelta(deltas)
  }

  private async applyAction(action: SyncAction, summary: PullSummary) {
    switch (action.model) {
      case "subscription":
      case "list_subscription": {
        await this.applySubscriptionAction(action, summary)
        return
      }
      case "collection": {
        await this.applyCollectionAction(action, summary)
        return
      }
      case "timeline": {
        await this.applyTimelineAction(action, summary)
        return
      }
      case "list": {
        await this.applyListAction(action, summary)
        return
      }
      case "inbox": {
        await this.applyInboxAction(action, summary)
        return
      }
      case "inbox_entry": {
        await this.applyInboxEntryAction(action, summary)
        return
      }
      default: {
        await this.applyRegisteredModelAction(action)
      }
    }
  }

  private async applyRegisteredModelAction(action: SyncAction) {
    const handler = getSyncModelHandler(action.model)
    if (handler) {
      await handler.apply(action)
      return
    }

    // Nobody handles this model (yet). Forget that it was bootstrapped, so a handler that
    // registers later loads it in full instead of trusting a change log it never saw.
    if (this.unhandledModels.has(action.model)) return
    this.unhandledModels.add(action.model)
    await this.reloadModel(action.model)
  }

  /** The app has lost what it had of a registered model, so the next pull loads it in full. */
  async reloadModel(model: string) {
    await SyncMetaService.delete(modelBootstrappedKey(model)).catch(() => {})
  }

  /**
   * What is shown can differ from what a row says, as a change of this device that the log has
   * not reached is on top of it. Only what is shown has lists to load and entries to count.
   */
  private async applySubscriptionAction(action: SyncAction, summary: PullSummary) {
    const id = action.modelId
    if (!id) return

    if (action.action === "I") {
      if (!isRecord(action.data) || !("feeds" in action.data || "lists" in action.data)) return
      const { subscriptions, collections } = apiMorph.toSubscription([
        action.data as unknown as SubscriptionSyncPayload,
      ])
      await feedActions.upsertMany(collections.feeds)
      await listActions.upsertMany(collections.lists)
      await subscriptionActions.upsertMany(subscriptions)
      // Also if an unfollow of this device still hides it, which is over with this page
      summary.refreshUnread = true
      addView(summary.invalidateViews, getSubscriptionById(id)?.view)
      return
    }

    const previousView = getSubscriptionById(id)?.view
    if (action.action === "U" && isRecord(action.data)) {
      await subscriptionActions.patch(id, action.data as Partial<SubscriptionModel>)
    }
    if (action.action === "D") {
      await subscriptionActions.removeMany([id])
    }
    const view = getSubscriptionById(id)?.view
    if (view !== previousView) {
      addView(summary.invalidateViews, previousView)
      addView(summary.invalidateViews, view)
    }

    if (action.action === "D" && !getSubscriptionById(id)) {
      // Also when it was unfollowed here, which kept the count of a feed that a list has as well
      const isList = action.model === "list_subscription"
      const haveAllEnded = await clearUnreadOfUnfollowed([
        { feedId: isList ? null : id, listId: isList ? id : null },
      ])
      // The feeds of a list may be other ones by now than those that are known here
      if (isList || !haveAllEnded) summary.refreshUnread = true
    }
  }

  private async applyCollectionAction(action: SyncAction, summary: PullSummary) {
    if (!action.modelId) return

    // The log has this device's own stars too, and those it took away. They must not refresh the
    // starred list, which keeps an entry whose star was taken away in it.
    const wasStarred = isEntryStarred(action.modelId)
    if (action.action === "I") {
      if (!isRecord(action.data)) return
      const data = action.data as unknown as CollectionActionData
      const entryId = data.entryId ?? action.modelId
      await collectionActions.applyConfirmedStar(entryId, {
        entryId,
        feedId: data.feedId,
        view: data.view as FeedViewType,
        createdAt: data.createdAt,
      })
    } else if (action.action === "D") {
      await collectionActions.applyConfirmedStar(action.modelId, null)
    }
    summary.invalidateCollections ||= isEntryStarred(action.modelId) !== wasStarred
  }

  private async applyTimelineAction(action: SyncAction, summary: PullSummary) {
    // The last snapshot already counted everything logged up to its id.
    const countersInSnapshot = action.id <= this.unreadSnapshotSyncId

    if (action.action === "U") {
      if (!isRecord(action.data) || !Array.isArray(action.data.entryIds)) return
      const data = action.data as unknown as TimelineReadActionData
      await unreadActions.applyConfirmedReads(data.entryIds, data.read)

      if (countersInSnapshot) return

      // The counters follow the server even when a local transaction keeps an entry's read
      // state: that transaction is rebased on top of the confirmed counts.
      if (isCountRecord(data.feeds)) {
        const sign = data.read ? -1 : 1
        await unreadActions.applyConfirmedDelta(
          Object.fromEntries(Object.entries(data.feeds).map(([id, count]) => [id, sign * count])),
        )
      } else {
        summary.refreshUnread = true
      }
      return
    }

    if (action.action === "N") {
      if (!isRecord(action.data)) return
      const data = action.data as unknown as TimelineNewEntriesActionData
      const id = data.isInbox ? (data.inboxId ?? action.modelId) : (data.feedId ?? action.modelId)
      if (!id) return

      summary.pendingDirtyFeedIds.add(id)
      if (data.isInbox) {
        addView(summary.newEntryViews, FeedViewType.Articles)
      } else {
        addView(summary.newEntryViews, getSubscriptionById(id)?.view)
        for (const source of data.from ?? []) {
          if (source === "feed") continue
          addView(summary.newEntryViews, getSubscriptionById(source)?.view)
        }
      }
      const loggedAt = Date.parse(action.createdAt)
      if (Number.isFinite(loggedAt)) {
        summary.newestEntryAt = Math.max(summary.newestEntryAt, loggedAt)
      }

      if (countersInSnapshot) return
      if (typeof data.unread === "number") {
        summary.pendingUnreadDeltas[id] = (summary.pendingUnreadDeltas[id] ?? 0) + data.unread
      } else {
        summary.refreshUnread = true
      }
    }
  }

  private async applyListAction(action: SyncAction, summary: PullSummary) {
    const listId = action.modelId
    if (!listId) return

    if (action.action === "U") {
      if (!isRecord(action.data)) return
      const current = getListById(listId)
      if (!current) return

      const patch = Object.fromEntries(
        Object.entries(action.data as ListActionData).filter(([, value]) => value !== undefined),
      ) as Partial<typeof current>
      await listActions.upsertMany([{ ...current, ...patch }])

      if ("feedIds" in patch) {
        // Membership changed: the list's timeline and unread counts are different now.
        addView(summary.invalidateViews, current.view)
        summary.refreshUnread = true
      }
      return
    }

    if (action.action === "D") {
      addView(summary.invalidateViews, getSubscriptionById(listId)?.view)
      await subscriptionActions.removeMany([listId])
      listActions.removeInSession(listId)
      await ListService.deleteList(listId)
      // The server removed the timeline rows the list brought, which only a recount can tell
      summary.refreshUnread = true
    }
  }

  private async applyInboxAction(action: SyncAction, summary: PullSummary) {
    const inboxId = action.modelId
    if (!inboxId) return

    if (action.action === "I") {
      if (!isRecord(action.data) || !("inboxes" in action.data)) return
      const { subscriptions, collections } = apiMorph.toSubscription([
        action.data as unknown as SubscriptionSyncPayload,
      ])
      await inboxActions.upsertMany(collections.inboxes)
      await subscriptionActions.upsertMany(subscriptions)
      return
    }

    if (action.action === "U") {
      if (!isRecord(action.data)) return
      const current = useInboxStore.getState().inboxes[inboxId]
      if (!current) return
      const title = typeof action.data.title === "string" ? action.data.title : null
      await inboxActions.upsertMany([{ id: current.id, secret: current.secret, title }])

      await subscriptionActions.patch(getInboxStoreId(inboxId), { title })
      return
    }

    if (action.action === "D") {
      await subscriptionActions.removeMany([getInboxStoreId(inboxId)])
      inboxActions.deleteById(inboxId)
      await InboxService.deleteById(inboxId)
      await unreadActions.updateById(inboxId, 0)
      addView(summary.invalidateViews, FeedViewType.Articles)
    }
  }

  private async applyInboxEntryAction(action: SyncAction, summary: PullSummary) {
    if (action.action !== "D" || !action.modelId) return

    const data = isRecord(action.data) ? (action.data as InboxEntryActionData) : {}
    entryActions.deleteInboxEntryById(action.modelId)
    await EntryService.deleteMany([action.modelId])
    if (data.inboxId) {
      setFeedUnreadDirty(data.inboxId)
    }
    if (action.id <= this.unreadSnapshotSyncId) return
    if (typeof data.unread !== "boolean" || !data.inboxId) {
      summary.refreshUnread = true
    } else if (data.unread) {
      await unreadActions.applyConfirmedDelta({ [data.inboxId]: -1 })
    }
  }

  /** With changes missing in the database, it is not there either: the next start loads all then. */
  private async setLastSyncId(lastSyncId: number) {
    this.lastSyncId = lastSyncId
    setSyncEngineActive(true)
    // Everything up to this id is reflected in what the server returns from now on.
    transactionQueue.markSynced(lastSyncId)
    try {
      if (this.areChangesMissing) await SyncMetaService.delete(LAST_SYNC_ID_KEY)
      else await SyncMetaService.set(LAST_SYNC_ID_KEY, String(lastSyncId))
    } catch (error) {
      console.error("[sync-engine] failed to persist the sync cursor", error)
    }
  }

  private markUnavailableIfMissing(error: unknown) {
    if (error instanceof FollowAPIError && error.status === 404) {
      this.unavailable = true
      setSyncEngineActive(false)
      console.info("[sync-engine] the server has no sync endpoints; keeping full refetch behaviour")
      return true
    }
    return false
  }

  private attachListeners() {
    if (this.listenersAttached) return
    this.listenersAttached = true

    this.detachQueueListener = transactionQueue.onAcknowledged(() => {
      this.schedulePull("ack", ACK_PULL_DELAY_MS)
    })

    // A launch before anyone is known to be signed in, such as on a fresh profile while the
    // session check runs, pulls nothing. Pull once someone is, rather than at the next focus
    // or interval: until then the engine has no cursor, and what relies on it falls short.
    useUserStore.subscribe((state, previous) => {
      if (state.whoami && !previous.whoami) this.schedulePull("launch")
    })

    this.intervalTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return
      void this.pull("interval")
    }, PULL_INTERVAL_MS)

    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("online", () => this.resume())
      // Switching back to a desktop window does not change the document's visibility, so
      // the window's own focus is the return signal there.
      globalThis.addEventListener("focus", () => this.resume())
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) this.resume()
      })
    }
  }
}

export const syncEngine = new SyncEngine()
registerSyncEngine(syncEngine)
