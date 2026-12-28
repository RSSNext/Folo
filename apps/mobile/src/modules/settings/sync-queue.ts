import type { GeneralSettings, UISettings } from "@follow/shared/settings/interface"
import type { SpotlightRule, SpotlightSettings } from "@follow/shared/spotlight"
import {
  fromAppearanceSpotlightPayload,
  pickSpotlightPayloadFromRemoteAppearance,
  toAppearanceSpotlightPayload,
} from "@follow/shared/spotlight"
import {
  getLocalDataOwner,
  onSessionUserConfirmed,
  verifySessionUser,
} from "@follow/store/sync/account"
import type { FirstTry } from "@follow/store/sync/first-try"
import { getActionsSince, isLongAgo, startFirstTry } from "@follow/store/sync/first-try"
import { registerSyncModel } from "@follow/store/sync/model-registry"
import { reloadModelThroughEngine } from "@follow/store/sync/sync-status"
import { classifyTransactionError, transactionQueue } from "@follow/store/sync/transaction-queue"
import type { SyncAction } from "@follow/store/sync/types"
import { whoami } from "@follow/store/user/getters"
import { tracker } from "@follow/tracker"
import { isEmptyObject, jotaiStore, sleep } from "@follow/utils"
import { EventBus } from "@follow/utils/event-bus"
import type { SettingsTab } from "@follow-app/client-sdk"
import { isEqual, omit } from "es-toolkit"
import type { PrimitiveAtom } from "jotai"

import {
  __generalSettingAtom,
  createDefaultGeneralSettings,
  generalLocalOnlyKeys,
  getGeneralSettings,
} from "@/src/atoms/settings/general"
import {
  __spotlightSettingAtom,
  createDefaultSpotlightSettings,
  getSpotlightSettings,
  spotlightServerSyncWhiteListKeys,
} from "@/src/atoms/settings/spotlight"
import {
  __uiSettingAtom,
  createDefaultSettings as createDefaultUISettings,
  getUISettings,
  uiLocalOnlyKeys,
} from "@/src/atoms/settings/ui"
import { followClient } from "@/src/lib/api-client"
import { kv } from "@/src/lib/kv"

type SettingMapping = {
  appearance: UISettings
  general: GeneralSettings
  spotlight: SpotlightSettings
}
type SettingDomain = keyof SettingMapping
type RemoteSettingsTab = "appearance" | "general"

const pickSyncPayload = <T extends object>(payload: T, keys: readonly (keyof T | string)[]) => {
  const nextPayload = {} as Partial<T>
  const record = payload as Record<string, unknown>

  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      nextPayload[key as keyof T] = record[key as string] as T[keyof T]
    }
  }

  return nextPayload
}

const createInternalSetter =
  <T>(atom: PrimitiveAtom<T>) =>
  (payload: Partial<T>) => {
    const current = jotaiStore.get(atom)
    jotaiStore.set(atom, { ...current, ...payload })
  }

const localSettingSetterMap = {
  appearance: createInternalSetter(__uiSettingAtom),
  general: createInternalSetter(__generalSettingAtom),
  spotlight: createInternalSetter(__spotlightSettingAtom),
}

type LocalOnlyDomain = Exclude<SettingDomain, "spotlight">

/**
 * Appearance and general settings sync every key except their device-local ones. Spotlight
 * rules travel in the appearance tab and sync only their own keys, so the appearance domain
 * leaves those keys to them.
 */
const localOnlyKeysMap: Record<LocalOnlyDomain, readonly string[]> = {
  appearance: [...uiLocalOnlyKeys, "spotlights", "spotlightsUpdated"],
  general: generalLocalOnlyKeys,
}

const defaultSettingsGetterMap: Record<LocalOnlyDomain, () => object> = {
  appearance: createDefaultUISettings,
  general: createDefaultGeneralSettings,
}

const localSettingGetterMap: Record<LocalOnlyDomain, () => object> = {
  appearance: getUISettings,
  general: getGeneralSettings,
}

const resetAtom = <T extends object>(atom: PrimitiveAtom<T>, defaults: T, keptKeys: string[]) => {
  jotaiStore.set(atom, { ...defaults, ...pickSyncPayload(jotaiStore.get(atom), keptKeys) })
}

/**
 * Put back the defaults of the settings that belong to an account. Those of the device stay as
 * they are, and so do the ones that `changes` are about.
 */
const resetSyncedSettings = (changes: SettingSyncQueueItem[]) => {
  const keysOf = (tab: SettingDomain) =>
    changes.filter((item) => item.tab === tab).flatMap((item) => Object.keys(item.payload))
  resetAtom(__uiSettingAtom, createDefaultUISettings(), [
    ...uiLocalOnlyKeys,
    ...keysOf("appearance"),
  ])
  resetAtom(__generalSettingAtom, createDefaultGeneralSettings(), [
    ...generalLocalOnlyKeys,
    ...keysOf("general"),
  ])
  resetAtom(__spotlightSettingAtom, createDefaultSpotlightSettings(), [])
}

const isSameRule = (rule: SpotlightRule, other: SpotlightRule) =>
  rule.id === other.id || isEqual(omit(rule, ["id"]), omit(other, ["id"]))

const omitLocalOnlyKeys = <T extends object>(domain: LocalOnlyDomain, payload: T) => {
  const localOnlyKeys = new Set(localOnlyKeysMap[domain])
  return Object.fromEntries(
    // The server records when each tab changed, so `updated` stays on the device as well.
    Object.entries(payload).filter(([key]) => key !== "updated" && !localOnlyKeys.has(key)),
  ) as Partial<T>
}

const remoteTabMap: Record<SettingDomain, RemoteSettingsTab> = {
  appearance: "appearance",
  general: "general",
  spotlight: "appearance",
}

const remoteTabToDomainMap: Record<RemoteSettingsTab, SettingDomain[]> = {
  appearance: ["appearance", "spotlight"],
  general: ["general"],
}

const bizSettingKeyToDomainMapping = {
  ui: "appearance",
  general: "general",
  spotlight: "spotlight",
} as const

/**
 * A change as the server takes it. It puts what it gets over what the tab has, key by key, so only
 * the changed keys are sent: others may be newer there. Older apps go by `spotlightsUpdated` to
 * tell which Spotlight rules are newer.
 */
const payloadForRemote = ({
  tab,
  payload,
  date,
  isAdded,
}: SettingSyncQueueItem): Record<string, unknown> =>
  tab === "spotlight"
    ? toAppearanceSpotlightPayload(
        // Those of the account are in front of the added ones on the device already
        isAdded ? getSpotlightSettings() : (payload as SpotlightSettings),
        date,
      )
    : omitLocalOnlyKeys(tab, payload as Record<string, unknown>)

const payloadFromRemote = (
  domain: SettingDomain,
  payload: Record<string, unknown>,
  updated: number,
): Record<string, unknown> | null => {
  if (domain === "spotlight") {
    return "spotlights" in payload
      ? pickSpotlightPayloadFromRemoteAppearance(payload, updated)
      : null
  }

  const nextPayload = omitLocalOnlyKeys(domain, payload)
  if (isEmptyObject(nextPayload)) {
    return null
  }

  return {
    ...nextPayload,
    updated,
  }
}

export type SettingSyncTab = SettingDomain
export interface SettingSyncQueueItem<T extends SettingSyncTab = SettingSyncTab> {
  tab: T
  payload: Partial<SettingMapping[T]>
  date: number
  /** Changed while nobody was signed in, so it goes to whoever signs in next */
  isSignedOut?: boolean
  /** Spotlight rules that go behind those of the account, whatever these are by then */
  isAdded?: boolean
  /** The highest sync id that was known when it was made */
  madeAfter?: number
  /** It was sent before, so the server may have it although it did not answer */
  firstTry?: FirstTry
}

interface PersistedSettingSyncQueue {
  ownerUserId: string | null
  queue: SettingSyncQueueItem[]
}

/** A tab as the server has it, and since when */
interface RemoteTabState {
  payload: Record<string, unknown>
  updated: number
}

interface TabRow extends RemoteTabState {
  id: number
  createdAt: string
}

/** A change of this device that the server has. `syncId` is its place in the change log */
interface AcknowledgedChange {
  tab: RemoteSettingsTab
  keys: string[]
  syncId: number
}

interface PersistedAcknowledgedChanges {
  ownerUserId: string | null
  changes: AcknowledgedChange[]
}

/** What the sync engine calls the settings */
const SYNC_MODEL = "setting"

/** What the change log says of a tab. The payload is all of it */
interface SettingActionData {
  payload?: Record<string, unknown>
  updatedAt?: string
}

const toTabRow = (tab: RemoteSettingsTab, action: SyncAction): TabRow | null => {
  if (action.model !== SYNC_MODEL || action.action !== "U" || action.modelId !== tab) return null
  const { id, createdAt } = action
  const { payload, updatedAt } = (action.data ?? {}) as SettingActionData
  return payload && updatedAt ? { id, createdAt, payload, updated: Date.parse(updatedAt) } : null
}

/**
 * What is left of a change that none of these rows shows. Each setting counts by itself, and so
 * does each Spotlight rule that was to be added. Null if none of them shows any of it.
 */
const getUnlogged = ({ tab, payload, isAdded }: SettingSyncQueueItem, rows: TabRow[]) => {
  if (tab === "spotlight" && isAdded) {
    const logged = rows.flatMap((row) => fromAppearanceSpotlightPayload(row.payload).spotlights)
    const { spotlights: added = [] } = payload as Partial<SpotlightSettings>
    const spotlights = added.filter((rule) => !logged.some((other) => isSameRule(rule, other)))
    if (spotlights.length === added.length) return null
    return spotlights.length > 0 ? { spotlights } : {}
  }

  const entries = Object.entries(payload)
  const rest = entries.filter(
    ([key, value]) => !rows.some((row) => key in row.payload && isEqual(row.payload[key], value)),
  )
  return rest.length < entries.length ? Object.fromEntries(rest) : null
}

/** Rows of the change log behind this one came after the change was made. 0 if nobody can tell. */
const getKnownSyncId = ({ madeAfter, firstTry }: SettingSyncQueueItem) =>
  madeAfter || firstTry?.after || 0

const BASE_RETRY_DELAY_MS = 1000
const MAX_RETRY_DELAY_MS = 60_000
/** Past this many failures in a row the retry delay stays at its maximum. */
const MAX_BACKOFF_EXPONENT = 16

declare module "@follow/utils/event-bus" {
  interface CustomEvent {
    SETTING_CHANGE_EVENT: {
      key: keyof typeof bizSettingKeyToDomainMapping
      payload: any
    }
  }
}

/** Where the device keeps whose settings it has */
const OWNER_KEY = "setting_sync_owner"
/** Where it keeps whose Spotlight rules were loaded here. Empty for nobody's */
const RULES_OWNER_KEY = "setting_sync_rules_owner"
/** Where it keeps the changes that the server has and the change log did not bring yet */
const ACKNOWLEDGED_KEY = "setting_sync_answered"
/** A mark for each account whose settings were uploaded once, see `uploadLocalSettingsOnce` */
const LOCAL_FIRST_KEY_PREFIX = "setting_sync_local_first_"
/** The settings are of one of several accounts, and nobody can tell of which */
const UNKNOWN_OWNER = "unknown"

class SettingSyncQueue {
  queue: SettingSyncQueueItem[] = []
  /** Whose settings the device has, and whose changes wait. Null before anybody signed in */
  private ownerUserId: string | null = null
  /**
   * Whose Spotlight rules were loaded here. Not the owner's yet when it has just signed in, and
   * undefined after an app from before, which did not note it.
   */
  private rulesOwnerUserId: string | null | undefined
  /** What the change log did not bring yet: older rows of the log must not undo it */
  private acknowledged: AcknowledgedChange[] = []
  /** The last row of the change log about each tab, for when it was newer than an own change */
  private latestRows = new Map<RemoteSettingsTab, TabRow>()

  private getCurrentUserId() {
    return whoami()?.id ?? null
  }

  /**
   * The settings on the device are those of the signed-in account from now on. When they were
   * another account's, they go back to their defaults, and what that one did not get sent is
   * dropped: uploaded, both would replace what the new account has on all of its devices. What
   * was changed while nobody was signed in stays, and is sent for the account that signed in. Only
   * Spotlight rules do not: they are one list, with those of the other account in it.
   */
  private adoptAccount(currentUserId: string) {
    this.load()
    const hasSignedOutChanges = this.queue.some((item) => item.isSignedOut)
    if (this.ownerUserId === currentUserId && !hasSignedOutChanges) return

    if (this.ownerUserId !== currentUserId) this.setRulesOwner(null)
    if (this.ownerUserId !== null && this.ownerUserId !== currentUserId) {
      this.queue = this.queue.filter((item) => item.isSignedOut && item.tab !== "spotlight")
      this.setAcknowledged([])
      this.forgetServerState()
      resetSyncedSettings(this.queue)
      // It may have been here before, with its data still on the device
      void reloadModelThroughEngine(SYNC_MODEL)
      // Nothing is left that this account would have to upload once
      kv.setSync(`${LOCAL_FIRST_KEY_PREFIX}${currentUserId}`, "1")
    }

    for (const item of this.queue) delete item.isSignedOut
    this.ownerUserId = currentUserId
    kv.setSync(OWNER_KEY, currentUserId)
    this.persist()
  }

  private setRulesOwner(userId: string | null) {
    this.rulesOwnerUserId = userId
    kv.setSync(RULES_OWNER_KEY, userId ?? "")
  }

  /** The Spotlight rules of the account are not here yet, or may not be, see `joinSpotlightRules` */
  private get areRulesMissing() {
    return this.rulesOwnerUserId !== this.ownerUserId
  }

  /**
   * Whose settings the device has if that is not written down, as by versions before this one:
   * those of the account whose data is here, also when its session has ended, or else of the one
   * that signed out.
   */
  private findOwner(queueOwnerUserId: string | null | undefined) {
    const uploadedUserIds = Array.from(kv.keys())
      .filter((key) => key.startsWith(LOCAL_FIRST_KEY_PREFIX))
      .map((key) => key.slice(LOCAL_FIRST_KEY_PREFIX.length))
    // Where others have a mark, one without it has only just signed in: they are not its own yet
    const owner = [getLocalDataOwner(), this.getCurrentUserId(), queueOwnerUserId].find(
      (userId) => userId && (uploadedUserIds.length === 0 || uploadedUserIds.includes(userId)),
    )
    if (owner) return owner

    const [userId = null, ...others] = uploadedUserIds
    return others.length > 0 ? UNKNOWN_OWNER : userId
  }

  private reportSyncError(stage: "flush" | "syncLocal", error: unknown) {
    void tracker.manager.captureException(error, {
      module: "setting_sync",
      stage,
    })
  }

  private disposers: (() => void)[] = []
  async init() {
    this.stopListening()
    this.load()

    const d1 = EventBus.subscribe("SETTING_CHANGE_EVENT", (data) => {
      const domain = bizSettingKeyToDomainMapping[data.key] as SettingSyncTab
      if (!domain) return

      const nextPayload =
        domain === "spotlight"
          ? pickSyncPayload(data.payload, spotlightServerSyncWhiteListKeys)
          : omitLocalOnlyKeys(domain, data.payload)
      if (isEmptyObject(nextPayload)) return
      this.enqueue(domain, nextPayload)

      this.persist()
    })

    this.disposers.push(d1)

    // Changes left from the last session are only sent by a flush
    if (this.queue.length > 0 && this.getCurrentUserId()) {
      this.scheduleFlush()
    }
    this.uploadLocalSettingsOnce()
  }

  private stopListening() {
    for (const disposer of this.disposers) {
      disposer()
    }
    this.disposers = []
  }

  teardown() {
    this.stopListening()
    this.clearRetryTimer()
    this.retryAttempts = 0
    this.isLoaded = false
    this.queue = []
    this.ownerUserId = null
    this.rulesOwnerUserId = undefined
    this.forgetServerState()
  }

  private forgetServerState() {
    this.acknowledged = []
    this.latestRows.clear()
    this.pendingPromise = null
  }

  /**
   * The network, the API or the app came back, or an account signed in: send what is waiting now
   * instead of at the end of the back-off, which starts over.
   */
  resume() {
    this.retryAttempts = 0
    this.clearRetryTimer()
    // Before the start of the app has come to this, nobody can tell whose settings it has
    if (!this.isLoaded || !this.getCurrentUserId()) return

    // Before anything can be changed on top of the settings of another account
    this.uploadLocalSettingsOnce()
    if (this.queue.length > 0) this.scheduleFlush()
  }

  private readonly storageKey = "setting_sync_queue"
  /** A storage that fails must hold up neither the changes nor what is done with an answer. */
  private persist() {
    try {
      if (this.queue.length === 0) {
        kv.deleteSync(this.storageKey)
        return
      }

      const payload: PersistedSettingSyncQueue = {
        ownerUserId: this.ownerUserId,
        queue: this.queue,
      }
      kv.setSync(this.storageKey, JSON.stringify(payload))
    } catch (error) {
      console.error("[setting-sync] failed to keep the changes that wait", error)
    }
  }

  private isLoaded = false
  /**
   * Take up what an earlier start of the app did not get sent. It stays in the storage until it
   * was, since the app may be ended again before. Read at once, so that nothing can be changed
   * in between, and by whoever needs it first: the sync engine is started before the queue.
   */
  private load() {
    if (this.isLoaded) return
    this.isLoaded = true

    const { queue, ownerUserId } = this.readStoredQueue()
    this.ownerUserId = kv.getSync(OWNER_KEY)
    if (!this.ownerUserId) {
      this.ownerUserId = this.findOwner(ownerUserId)
      // Written down now, as nobody could tell any more once another account has signed in
      if (this.ownerUserId) kv.setSync(OWNER_KEY, this.ownerUserId)
    }
    const rulesOwnerUserId = kv.getSync(RULES_OWNER_KEY)
    this.rulesOwnerUserId = rulesOwnerUserId === null ? undefined : rulesOwnerUserId || null
    if (this.ownerUserId && this.rulesOwnerUserId === undefined) {
      // They may never have been loaded, and nothing else would do that any more
      void reloadModelThroughEngine(SYNC_MODEL)
    }
    // A queue without an owner is from a legacy version, and belongs to whoever is signed in
    const isOfOwner = !ownerUserId || ownerUserId === this.ownerUserId
    this.queue = queue.filter((item) => isOfOwner || item.isSignedOut)
    this.acknowledged = this.readStoredAcknowledged()
  }

  private readStoredQueue(): { queue: SettingSyncQueueItem[]; ownerUserId?: string | null } {
    try {
      const stored = JSON.parse(kv.getSync(this.storageKey) ?? "null") as
        SettingSyncQueueItem[] | Partial<PersistedSettingSyncQueue> | null
      // Legacy versions persisted the queue array directly
      const { queue, ownerUserId } = Array.isArray(stored) ? { queue: stored } : (stored ?? {})
      return { queue: Array.isArray(queue) ? queue : [], ownerUserId }
    } catch {
      return { queue: [] }
    }
  }

  private readStoredAcknowledged(): AcknowledgedChange[] {
    try {
      const stored = JSON.parse(
        kv.getSync(ACKNOWLEDGED_KEY) ?? "null",
      ) as Partial<PersistedAcknowledgedChanges> | null
      const isOfOwner = !!stored?.ownerUserId && stored.ownerUserId === this.ownerUserId
      return isOfOwner && Array.isArray(stored.changes) ? stored.changes : []
    } catch {
      return []
    }
  }

  /**
   * Kept for the next start as well: the log may bring an older row first then, and what is on the
   * device is what the next change is made of. It only puts rows in order, so a storage that fails
   * must hold up neither the changes nor the rows.
   */
  private setAcknowledged(changes: AcknowledgedChange[]) {
    this.acknowledged = changes
    try {
      if (changes.length === 0) {
        kv.deleteSync(ACKNOWLEDGED_KEY)
        return
      }
      const stored: PersistedAcknowledgedChanges = { ownerUserId: this.ownerUserId, changes }
      kv.setSync(ACKNOWLEDGED_KEY, JSON.stringify(stored))
    } catch (error) {
      console.error("[setting-sync] failed to keep what was answered", error)
    }
  }

  private chain = Promise.resolve()

  private threshold = 1000
  private flushScheduled = false
  /** Asked for since the flush under way has begun, so that one may have come too early */
  private isFlushDueAgain = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Failed flushes in a row; they set the delay before the next try. */
  private retryAttempts = 0

  async enqueue<T extends SettingSyncTab>(tab: T, payload: Partial<SettingMapping[T]>) {
    const currentUserId = this.getCurrentUserId()
    if (currentUserId) this.adoptAccount(currentUserId)

    const now = Date.now()
    if (isEmptyObject(payload)) {
      return
    }
    // Every letter of a Spotlight rule is a change, so what this one overrides is not kept
    const isOverridden = (item: SettingSyncQueueItem) =>
      item.tab === tab && Object.keys(item.payload).every((key) => key in payload)
    this.queue = this.queue.filter((item) => !isOverridden(item))
    this.queue.push({
      tab,
      payload,
      date: now,
      madeAfter: transactionQueue.getHighestSyncId(),
      ...(!currentUserId && { isSignedOut: true }),
    })

    if (currentUserId) this.scheduleFlush()
  }

  private scheduleFlush() {
    // A pending retry sends every change made until then; it is brought forward by `resume`.
    if (this.retryTimer) return
    if (this.flushScheduled) {
      this.isFlushDueAgain = true
      return
    }

    this.flushScheduled = true
    this.chain = this.chain
      .finally(() => sleep(this.threshold))
      .finally(async () => {
        this.isFlushDueAgain = false
        let sent = false
        try {
          sent = await this.flush()
        } finally {
          this.flushScheduled = false
          // A change may have been made while the flush awaited the server, or the session of a
          // refused one confirmed
          const isWaiting = this.queue.length > 0
          if (isWaiting && this.isFlushDueAgain) this.scheduleFlush()
          else if (isWaiting && !sent) this.scheduleRetry()
        }
      })
  }

  /** Try a failed flush again later, waiting longer after each failure in a row. */
  private scheduleRetry() {
    this.clearRetryTimer()
    this.retryAttempts += 1
    const exponent = Math.min(MAX_BACKOFF_EXPONENT, this.retryAttempts - 1)
    const delay = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** exponent)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.scheduleFlush()
    }, delay)
  }

  private clearRetryTimer() {
    if (!this.retryTimer) return
    clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /**
   * Send the queued changes. Resolves to `false` when a request failed and the changes are
   * still waiting, so the caller tries again later; anything else needs no retry, as when they
   * wait for their account to sign in.
   */
  private async flush(): Promise<boolean> {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) {
      return true
    }

    this.adoptAccount(currentUserId)
    if (this.queue.length === 0) return true

    // React Native has no `onLine`; failed requests are retried instead.
    if (navigator.onLine === false) {
      return true
    }

    // The credentials may be of another account already, which the app learns by asking whose
    // they are. Changes of this account wait for it then, as the transaction queue has it.
    const sessionUserId = await verifySessionUser()
    if (sessionUserId === undefined) return false
    if (sessionUserId !== currentUserId) return true

    const decision = await this.findAnswers()
    if (decision === "retry") return false
    // Somebody else may have signed in meanwhile
    if (decision === "pause" || (await verifySessionUser()) !== currentUserId) return true

    const isToBeAdded = (item: SettingSyncQueueItem) =>
      item.tab === "spotlight" && (item.isAdded || this.areRulesMissing)
    const itemsByRemoteTab = new Map<RemoteSettingsTab, SettingSyncQueueItem[]>()
    for (const item of this.queue) {
      if (isToBeAdded(item)) continue
      const remoteTab = remoteTabMap[item.tab]
      itemsByRemoteTab.set(remoteTab, [...(itemsByRemoteTab.get(remoteTab) ?? []), item])
    }

    const answered = await Promise.all(
      Array.from(itemsByRemoteTab, ([remoteTab, items]) => this.sendTab(remoteTab, items)),
    )
    if (this.queue.some(isToBeAdded)) answered.push(await this.sendAddedRules())
    if (answered.includes(false)) return false
    this.retryAttempts = 0
    return true
  }

  /**
   * Look in the change log for what became of changes whose answers were lost, and take out what is
   * done: another device may have changed the same since. "asked" also if nobody can tell.
   */
  private async findAnswers(): Promise<"asked" | "retry" | "pause"> {
    const getUnanswered = () => this.queue.filter(({ firstTry }) => firstTry && isLongAgo(firstTry))
    const knownIds = getUnanswered().map((item) => getKnownSyncId(item))
    if (knownIds.length === 0) return "asked"

    let actions: SyncAction[] | null
    try {
      actions = await transactionQueue.fetchChangeLog(Math.min(...knownIds))
    } catch (error) {
      const decision = classifyTransactionError(error)
      // The server has no change log
      return decision === "fail" ? "asked" : decision
    }

    // Some may have been changed again since, or have gone with their account
    const items = getUnanswered()
    for (const tab of new Set(items.map((item) => remoteTabMap[item.tab]))) {
      const rows = (actions ?? []).flatMap((action) => toTabRow(tab, action) ?? [])
      const latestRow = rows.at(-1)
      if (!latestRow) continue
      this.latestRows.set(tab, latestRow)

      let isAnyDone = false
      for (const item of items) {
        if (remoteTabMap[item.tab] !== tab) continue
        const rest = getUnlogged(item, getActionsSince(item.firstTry!, rows))
        if (!rest) continue
        item.payload = rest
        isAnyDone = true
      }
      if (!isAnyDone) continue
      this.removeFromQueue(items.filter(({ payload }) => isEmptyObject(payload)))
      // The change held this off, or it is from before the last start
      this.applyRemoteTab(tab, latestRow)
    }
    return "asked"
  }

  /** Written down before it goes out, as the app can be ended before there is an answer. */
  private noteFirstTry(items: SettingSyncQueueItem[]) {
    const newItems = items.filter(({ firstTry }) => !firstTry)
    if (newItems.length === 0) return
    const after = Math.max(
      transactionQueue.getHighestSyncId(),
      ...this.acknowledged.map(({ syncId }) => syncId),
    )
    for (const item of newItems) item.firstTry = startFirstTry(after)
    this.persist()
  }

  /**
   * Send the Spotlight rules of the device behind those that the account has at this moment, as
   * others may have changed these since. Resolves to `false` when that has to be tried again later.
   */
  private async sendAddedRules(): Promise<boolean> {
    try {
      await this.syncLocal({ rethrow: true })
    } catch (error) {
      return classifyTransactionError(error) !== "retry"
    }
    const item = this.queue.find(({ isAdded }) => isAdded)
    return !item || this.sendTab("appearance", [item])
  }

  /** Send the changes of a tab. Resolves to `false` when that has to be tried again later. */
  private async sendTab(
    remoteTab: RemoteSettingsTab,
    items: SettingSyncQueueItem[],
  ): Promise<boolean> {
    try {
      const payload = Object.assign({}, ...items.map((item) => payloadForRemote(item))) as Record<
        string,
        unknown
      >
      if (isEmptyObject(payload)) {
        this.removeFromQueue(items)
        return true
      }
      this.noteFirstTry(items)
      const { lastSyncId } = await followClient.api.settings.update({
        tab: remoteTab as SettingsTab,
        ...payload,
      })
      this.removeFromQueue(items)
      if (lastSyncId !== undefined) {
        this.acknowledge({ tab: remoteTab, keys: Object.keys(payload), syncId: lastSyncId })
      }
      return true
    } catch (error) {
      const decision = classifyTransactionError(error)
      // The app asks whose session it is then. The change goes out again once that is known, or
      // when the app comes back.
      if (decision === "pause") return true

      this.reportSyncError("flush", error)
      if (decision === "retry") return false

      // The server refuses one of them for good, which must not hold up the others. It stays in
      // effect here: taking it back without a word would look like a mistake. But what others have
      // set since it was made was held off by it, and counts now.
      if (items.length === 1) {
        this.removeFromQueue(items)
        const latestRow = this.latestRows.get(remoteTab)
        if (latestRow && latestRow.id > getKnownSyncId(items[0]!)) {
          this.applyRemoteTab(remoteTab, latestRow)
        }
        return true
      }
      let isAnswered = true
      for (const item of items) isAnswered = (await this.sendTab(remoteTab, [item])) && isAnswered
      return isAnswered
    }
  }

  private removeFromQueue(items: SettingSyncQueueItem[]) {
    this.queue = this.queue.filter((item) => !items.includes(item))
    // At once: sent again by the next launch, they would undo what others have changed since
    this.persist()
  }

  private acknowledge(change: AcknowledgedChange) {
    transactionQueue.noteSyncId(change.syncId)
    const latestRow = this.latestRows.get(change.tab)
    if (!latestRow || latestRow.id < change.syncId) {
      this.setAcknowledged([...this.acknowledged, change])
    } else if (latestRow.id > change.syncId) {
      // The log was faster than this answer, and is newer than the change that held it off
      this.applyRemoteTab(change.tab, latestRow)
    }
  }

  private pendingPromise: Promise<{
    code: 0
    settings: Record<string, any>
    updated: Record<string, string>
  }> | null = null

  private fetchSettingRemote() {
    this.pendingPromise ??= this.requestSettings().finally(() => {
      this.pendingPromise = null
    })
    return this.pendingPromise
  }

  private async requestSettings() {
    const included = new Set(this.acknowledged)
    const remoteSettings = await followClient.api.settings.get()
    // What the server had before it was asked is in its answer
    this.setAcknowledged(this.acknowledged.filter((change) => !included.has(change)))
    return remoteSettings
  }

  /**
   * @param rethrow let a failed request reach the caller. The sync engine needs it: a load
   * that did not happen must not count as done.
   */
  async syncLocal(options?: { rethrow?: boolean }) {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) {
      if (options?.rethrow) throw new Error("Nobody is signed in any more")
      return
    }

    this.adoptAccount(currentUserId)

    let remoteSettings: Awaited<ReturnType<typeof this.fetchSettingRemote>> | null = null
    try {
      remoteSettings = await this.fetchSettingRemote()
    } catch (error) {
      if (classifyTransactionError(error) !== "pause") this.reportSyncError("syncLocal", error)
      if (options?.rethrow) throw error
      return
    }

    if (!remoteSettings) return
    if (this.ownerUserId !== currentUserId) {
      if (options?.rethrow) throw new Error("Another account has signed in meanwhile")
      return
    }
    if (__DEV__) {
      console.log("remote settings:", remoteSettings)
    }

    this.applyRemoteSettings(remoteSettings)
  }

  /**
   * From 1.6.0 until this version only the device-local keys synced, so what the server holds
   * for every other setting may be months old. Once per account, before this device takes any
   * of it, the settings changed here from their defaults are queued for upload. They keep the
   * server's values out; the settings still at their defaults take the account's.
   */
  private uploadLocalSettingsOnce() {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) return

    // Another account's settings are gone from the device after this
    this.adoptAccount(currentUserId)
    const doneKey = `${LOCAL_FIRST_KEY_PREFIX}${currentUserId}`
    if (kv.getSync(doneKey)) return
    kv.setSync(doneKey, "1")

    let enqueued = false
    for (const domain of Object.keys(defaultSettingsGetterMap) as LocalOnlyDomain[]) {
      const localSettings = localSettingGetterMap[domain]() as Record<string, unknown>
      const defaultSettings = defaultSettingsGetterMap[domain]() as Record<string, unknown>
      const changedSettings = Object.fromEntries(
        Object.keys(defaultSettings)
          .filter((key) => !isEqual(localSettings[key], defaultSettings[key]))
          .map((key) => [key, localSettings[key]]),
      )
      const payload = omitLocalOnlyKeys(domain, changedSettings)
      if (!isEmptyObject(payload)) {
        void this.enqueue(domain, payload)
        enqueued = true
      }
    }
    if (enqueued) {
      this.persist()
    }
  }

  /**
   * The Spotlight rules of the device that the account does not have yet: all of them until its own
   * are here, then those that it lacked.
   */
  private getRulesToAdd() {
    if (this.areRulesMissing) return getSpotlightSettings().spotlights
    const item = this.queue.find(({ isAdded }) => isAdded)
    return item && (item.payload as SpotlightSettings).spotlights
  }

  /**
   * Whether the app had loaded the Spotlight rules of the account, if it did not note that. If it
   * has a change of them that was not sent yet, the two have a rule in common then. Otherwise it
   * went by their dates: it had them, or would take them now, unless those of the device are newer.
   */
  private hadLoadedRules({ payload, updated }: RemoteTabState) {
    if (!("spotlights" in payload)) return false
    const remote = pickSpotlightPayloadFromRemoteAppearance(payload, updated)
    const local = getSpotlightSettings() as SpotlightSettings & { updated?: number }
    return this.queue.some(({ tab }) => tab === "spotlight")
      ? local.spotlights.some(({ id }) => remote.spotlights.some((rule) => rule.id === id))
      : remote.updated >= (local.updated ?? 0)
  }

  /**
   * It is known now which Spotlight rules the account has. They are one list, and a change replaces
   * it on all of its devices. So those that were on the device before go behind them, each of them
   * once, and that again whenever the list has changed until the server has them.
   */
  private joinSpotlightRules({ payload, updated }: RemoteTabState) {
    const rulesToAdd = this.getRulesToAdd()
    if (!rulesToAdd) return

    const { spotlights: rules } = fromAppearanceSpotlightPayload(payload)
    const { areRulesMissing } = this
    const firstTry = this.queue.find(({ isAdded }) => isAdded)?.firstTry
    if (this.rulesOwnerUserId !== undefined || !this.hadLoadedRules({ payload, updated })) {
      const added = rulesToAdd.filter((rule) => !rules.some((other) => isSameRule(rule, other)))
      this.queue = this.queue.filter((item) => item.tab !== "spotlight")
      if (added.length > 0) {
        localSettingSetterMap.spotlight({ spotlights: [...rules, ...added] })
        const payload = { spotlights: added }
        this.queue.push({
          tab: "spotlight",
          payload,
          date: Date.now(),
          isAdded: true,
          ...(firstTry && { firstTry }),
        })
      }
      this.persist()
    }
    if (!areRulesMissing) return

    // After the queue: if the app is ended in between, they are joined again
    this.setRulesOwner(this.ownerUserId)
    // The server has just answered, so what waited need not wait for the next try
    this.resume()
  }

  /** Take over all settings as the server has them, but for what was changed here since. */
  applyRemoteSettings(remoteSettings: {
    settings: Record<string, any>
    updated: Record<string, string>
  }) {
    this.uploadLocalSettingsOnce()
    // An account without this tab has no rules either
    if (!remoteSettings.settings?.appearance) this.joinSpotlightRules({ payload: {}, updated: 0 })

    for (const [tab, payload] of Object.entries(remoteSettings.settings ?? {})) {
      const updated = remoteSettings.updated[tab]
      if (!updated || !payload || typeof payload !== "object") continue
      const state = { payload, updated: new Date(updated).getTime() }
      // The answer took so long that the log has brought something newer meanwhile
      const latestRow = this.latestRows.get(tab as RemoteSettingsTab)
      if (latestRow && latestRow.updated > state.updated) continue
      this.applyRemoteTab(tab as RemoteSettingsTab, state)
    }
  }

  /**
   * Take over a tab as the server has it. Key by key, a change of this device wins that the
   * server does not have yet, or that it got after it was like this. Which one is newer is for
   * the change log to say: the clock of the device may be wrong.
   */
  private applyRemoteTab(tab: RemoteSettingsTab, { payload, updated }: RemoteTabState) {
    if (tab === "appearance") this.joinSpotlightRules({ payload, updated })

    const ownKeys = new Set([
      ...this.queue
        .filter((item) => remoteTabMap[item.tab] === tab)
        .flatMap((item) => Object.keys(payloadForRemote(item))),
      ...this.acknowledged.filter((change) => change.tab === tab).flatMap((change) => change.keys),
    ])
    const nextPayload = Object.fromEntries(
      Object.entries(payload).filter(([key]) => !ownKeys.has(key)),
    )

    for (const settingDomain of remoteTabToDomainMap[tab] ?? []) {
      const nextSettings = payloadFromRemote(settingDomain, nextPayload, updated)
      if (nextSettings) localSettingSetterMap[settingDomain](nextSettings)
    }
  }

  /**
   * One settings tab changed on the server, reported by the sync engine's change log. The
   * action carries what `GET /settings` would return for that tab.
   */
  async applyRemoteChange(action: SyncAction) {
    if (action.action !== "U" || !action.modelId) return
    const tab = action.modelId as RemoteSettingsTab
    // Tabs this app does not sync, such as the desktop AI settings.
    if (!(tab in remoteTabToDomainMap)) return
    const data = action.data as SettingActionData | null
    if (!data?.updatedAt) return

    this.uploadLocalSettingsOnce()

    const row = toTabRow(tab, action)
    if (!row) {
      await this.syncLocal()
      return
    }

    this.latestRows.set(tab, row)
    this.setAcknowledged(
      this.acknowledged.filter((change) => change.tab !== tab || change.syncId > row.id),
    )
    this.applyRemoteTab(tab, row)
  }
}

export const settingSyncQueue = new SettingSyncQueue()

// Registered at module load, before the sync engine starts: once the settings were loaded in
// full, launches no longer request them and other devices' changes arrive through the log.
registerSyncModel(SYNC_MODEL, {
  bootstrap: () => settingSyncQueue.syncLocal({ rethrow: true }),
  apply: (action) => settingSyncQueue.applyRemoteChange(action),
})

// Changes that waited for their account are sent as soon as it is known to be signed in.
onSessionUserConfirmed((userId) => {
  if (userId) settingSyncQueue.resume()
})
