import type { AISettings, GeneralSettings, UISettings } from "@follow/shared/settings/interface"
import type { SpotlightRule, SpotlightSettings } from "@follow/shared/spotlight"
import {
  mergeAppearancePayloadWithSpotlightSettings,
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
import { classifyTransactionError, transactionQueue } from "@follow/store/sync/transaction-queue"
import type { SyncAction } from "@follow/store/sync/types"
import { whoami } from "@follow/store/user/getters"
import { tracker } from "@follow/tracker"
import { EventBus } from "@follow/utils/event-bus"
import { getStorageNS } from "@follow/utils/ns"
import { isEmptyObject, sleep } from "@follow/utils/utils"
import type { SettingsTab } from "@follow-app/client-sdk"
import { isEqual, omit } from "es-toolkit"
import type { PrimitiveAtom } from "jotai"

import { getServerConfigs } from "~/atoms/server-configs"
import {
  __aiSettingAtom,
  aiLocalOnlyKeys,
  createDefaultSettings as createDefaultAISettings,
  getAISettings,
  hasOnlyUnchangedServerShortcuts,
  syncServerShortcuts,
} from "~/atoms/settings/ai"
import {
  __generalSettingAtom,
  createDefaultGeneralSettings,
  generalLocalOnlyKeys,
  getGeneralSettings,
} from "~/atoms/settings/general"
import {
  __spotlightSettingAtom,
  getSpotlightSettings,
  spotlightServerSyncWhiteListKeys,
} from "~/atoms/settings/spotlight"
import {
  __uiSettingAtom,
  createDefaultUISettings,
  getUISettings,
  uiLocalOnlyKeys,
} from "~/atoms/settings/ui"
import { followClient } from "~/lib/api-client"
import { jotaiStore } from "~/lib/jotai"
import { queryClient } from "~/lib/query-client"
import { settings } from "~/queries/settings"

type SettingMapping = {
  appearance: UISettings
  general: GeneralSettings
  ai: AISettings
  spotlight: SpotlightSettings
}
type SettingDomain = keyof SettingMapping
type RemoteSettingsTab = "appearance" | "general" | "ai"
export interface RemoteSettingsResponse {
  code: 0
  settings: Record<string, any>
  updated: Record<string, string>
}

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

const localSettingGetterMap = {
  appearance: () => getUISettings(),
  general: () => getGeneralSettings(),
  ai: () => getAISettings(),
  spotlight: () => getSpotlightSettings(),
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
  ai: createInternalSetter(__aiSettingAtom),
  spotlight: createInternalSetter(__spotlightSettingAtom),
}

type LocalOnlyDomain = Exclude<SettingDomain, "spotlight">

/**
 * Appearance, general and AI settings sync every key except their device-local ones.
 * Spotlight rules travel in the appearance tab and sync only their own keys, so the
 * appearance domain leaves those keys to them.
 */
const localOnlyKeysMap: Record<LocalOnlyDomain, readonly string[]> = {
  appearance: [...uiLocalOnlyKeys, "spotlights", "spotlightsUpdated"],
  general: generalLocalOnlyKeys,
  ai: aiLocalOnlyKeys,
}

const defaultSettingsGetterMap: Record<LocalOnlyDomain, () => object> = {
  appearance: createDefaultUISettings,
  general: createDefaultGeneralSettings,
  ai: createDefaultAISettings,
}

/**
 * Whether a setting of this device holds nothing the user changed here. AI shortcuts that are
 * only the server's, unchanged, hold nothing either: every device adds those on its own, signed
 * in or not, and sending them would replace the account's own shortcuts.
 */
const isSettingAtDefault = (
  domain: LocalOnlyDomain,
  key: string,
  localValue: unknown,
  defaultValue: unknown,
) =>
  isEqual(localValue, defaultValue) ||
  (domain === "ai" &&
    key === "shortcuts" &&
    Array.isArray(localValue) &&
    hasOnlyUnchangedServerShortcuts(localValue))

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
  ai: "ai",
  spotlight: "appearance",
}

const remoteTabToDomainMap: Record<RemoteSettingsTab, SettingDomain[]> = {
  appearance: ["appearance", "spotlight"],
  general: ["general"],
  ai: ["ai"],
}

const bizSettingKeyToTabMapping = {
  ui: "appearance",
  general: "general",
  ai: "ai",
  spotlight: "spotlight",
} as const

const getSettingUpdated = (payload: Record<string, unknown>) =>
  typeof payload.updated === "number" ? payload.updated : undefined

const getLocalAppearancePayload = () =>
  omitLocalOnlyKeys("appearance", localSettingGetterMap.appearance())

const getLocalSpotlightSnapshot = () =>
  localSettingGetterMap.spotlight() as SpotlightSettings & { updated?: number }

/**
 * A change as the server takes it. It puts what it gets over what the tab has, key by key, so only
 * the changed keys are sent: others may be newer there. Older apps go by `spotlightsUpdated` to
 * tell which Spotlight rules are newer.
 */
const payloadForRemote = ({ tab, payload, date }: SettingSyncQueueItem): Record<string, unknown> =>
  tab === "spotlight"
    ? toAppearanceSpotlightPayload(payload as SpotlightSettings, date)
    : omitLocalOnlyKeys(tab, payload as Record<string, unknown>)

const buildFullLocalAppearancePayload = () => {
  const spotlightSettings = getLocalSpotlightSnapshot()
  return mergeAppearancePayloadWithSpotlightSettings(
    getLocalAppearancePayload(),
    spotlightSettings,
    getSettingUpdated(spotlightSettings as unknown as Record<string, unknown>),
  )
}

const getLocalPayloadForRemoteTab = (remoteTab: Exclude<RemoteSettingsTab, "appearance">) =>
  omitLocalOnlyKeys(remoteTab, localSettingGetterMap[remoteTab]())

const payloadFromRemote = (
  domain: SettingDomain,
  payload: Record<string, unknown>,
  updated: number,
): Record<string, unknown> | null => {
  if (domain === "spotlight") {
    // A tab without them says that the server never got any. Deleted ones leave an empty list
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
  id: string
  tab: T
  payload: Partial<SettingMapping[T]>
  date: number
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

/** What the change log says of a tab. The payload is all of it, and missing if it has credentials */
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

/** What is left of a change that none of these rows shows, setting by setting. Null: all of it. */
const getUnlogged = ({ payload }: SettingSyncQueueItem, rows: TabRow[]) => {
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

const QUEUE_KEY = getStorageNS("setting_sync_queue")
/** Where the changes are kept that the server has and the change log did not bring yet */
const ACKNOWLEDGED_KEY = getStorageNS("setting_sync_answered")

/** Set once no rules can be left on this device alone that an older version did not send */
const RULES_ADDED_KEY = getStorageNS("setting_sync_rules_added")
const noteRulesAdded = () => {
  try {
    localStorage.setItem(RULES_ADDED_KEY, "1")
  } catch (error) {
    console.error("[setting-sync] failed to note that the rules were added", error)
  }
}

const isSameRule = (rule: SpotlightRule, other: SpotlightRule) =>
  rule.id === other.id || isEqual(omit(rule, ["id"]), omit(other, ["id"]))

const createItemId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

/** Read what is kept for an account. What is of another one, or cannot be read, is not there. */
const readKept = <T>(key: string, field: "queue" | "changes", ownerUserId: string): T[] => {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as
      T[] | ({ ownerUserId?: string | null } & Partial<Record<typeof field, T[]>>) | null
    // Versions from before the owner was kept stored the queue alone, or without it
    const kept = Array.isArray(stored) ? { [field]: stored, ownerUserId: null } : stored
    if (kept?.ownerUserId && kept.ownerUserId !== ownerUserId) return []
    const values = kept?.[field]
    return Array.isArray(values) ? values : []
  } catch {
    return []
  }
}

/**
 * Settings that were changed here and are to be sent.
 *
 * They are kept in the storage alone, as several browser tabs share it, and may be closed at any
 * time. Whichever has a connection sends what waits there, one tab at a time.
 */
class SettingSyncQueue {
  /** Only if they could not be stored. This page has them all the same then */
  private unstoredQueue: SettingSyncQueueItem[] | null = null
  private unstoredAcknowledged: AcknowledgedChange[] | null = null
  /** The first tries of this page, which knows how long ago they were */
  private firstTries = new Map<string, FirstTry>()
  /** The last row of the change log about each tab, for when it was newer than an own change */
  private latestRows = new Map<RemoteSettingsTab, TabRow>()
  /** The same for tabs that are logged without their payload */
  private latestUnreadableIds = new Map<RemoteSettingsTab, number>()

  private getCurrentUserId() {
    return whoami()?.id ?? null
  }

  /**
   * Whose settings the device has. When a session has ended they are still those of that account,
   * and what is changed then is sent once it signs in again. If another one does, they are about to
   * be deleted, and are nobody's until then.
   */
  private getOwner() {
    const currentUserId = this.getCurrentUserId()
    const owner = getLocalDataOwner()
    if (!currentUserId || !owner) return currentUserId ?? owner
    return owner === currentUserId ? owner : null
  }

  /** The changes that wait, in the order they were made in. */
  get queue(): SettingSyncQueueItem[] {
    if (this.unstoredQueue) return this.unstoredQueue
    const owner = this.getOwner()
    if (!owner) return []
    return readKept<SettingSyncQueueItem>(QUEUE_KEY, "queue", owner).map((item, index) => {
      // Older versions gave them no id
      const id = item.id ?? `${item.date}-${index}`
      const firstTry = this.firstTries.get(id) ?? item.firstTry
      return { ...item, id, ...(firstTry && { firstTry }) }
    })
  }

  /** A storage that fails must not hold up the changes themselves. */
  private setQueue(queue: SettingSyncQueueItem[]) {
    const ownerUserId = this.getOwner()
    if (!ownerUserId) return
    try {
      const stored: PersistedSettingSyncQueue = { ownerUserId, queue }
      if (queue.length > 0) localStorage.setItem(QUEUE_KEY, JSON.stringify(stored))
      else localStorage.removeItem(QUEUE_KEY)
      this.unstoredQueue = null
    } catch (error) {
      console.error("[setting-sync] failed to keep the changes that wait", error)
      this.unstoredQueue = queue
    }
  }

  /** What the change log did not bring yet: older rows of the log must not undo it. */
  private get acknowledged(): AcknowledgedChange[] {
    if (this.unstoredAcknowledged) return this.unstoredAcknowledged
    const owner = this.getOwner()
    return owner ? readKept<AcknowledgedChange>(ACKNOWLEDGED_KEY, "changes", owner) : []
  }

  private setAcknowledged(changes: AcknowledgedChange[]) {
    const ownerUserId = this.getOwner()
    if (!ownerUserId) return
    try {
      const stored: PersistedAcknowledgedChanges = { ownerUserId, changes }
      if (changes.length > 0) localStorage.setItem(ACKNOWLEDGED_KEY, JSON.stringify(stored))
      else localStorage.removeItem(ACKNOWLEDGED_KEY)
      this.unstoredAcknowledged = null
    } catch (error) {
      console.error("[setting-sync] failed to keep what was answered", error)
      this.unstoredAcknowledged = changes
    }
  }

  private reportSyncError(stage: "flush" | "syncLocal", error: unknown) {
    void tracker.manager.captureException(error, {
      module: "setting_sync",
      stage,
    })
  }

  private disposers: (() => void)[] = []
  async init() {
    this.teardown()

    // Changes left from the last session are only sent by a flush
    if (this.queue.length > 0) this.scheduleFlush()
    this.uploadLocalSettingsOnce()

    const d1 = EventBus.subscribe("SETTING_CHANGE_EVENT", (data) => {
      const tab = bizSettingKeyToTabMapping[data.key]
      if (!tab) return

      const nextPayload =
        tab === "spotlight"
          ? pickSyncPayload(data.payload, spotlightServerSyncWhiteListKeys)
          : omitLocalOnlyKeys(tab, data.payload)
      this.enqueue(tab, nextPayload)
    })
    // Coming back to the app or the network retries a change that failed to send at once.
    const resumeHandler = () => this.resume()
    const visibilityHandler = () => {
      if (!document.hidden) this.resume()
    }
    window.addEventListener("online", resumeHandler)
    window.addEventListener("focus", resumeHandler)
    document.addEventListener("visibilitychange", visibilityHandler)
    const d2 = () => {
      window.removeEventListener("online", resumeHandler)
      window.removeEventListener("focus", resumeHandler)
      document.removeEventListener("visibilitychange", visibilityHandler)
    }

    this.disposers.push(d1, d2)
  }

  /**
   * Signing out deletes the settings, but not what waits for this account to be sent. The next
   * change of a Spotlight rule is made of what is shown.
   */
  showWaiting() {
    for (const { tab, payload } of this.queue) localSettingSetterMap[tab](payload)
  }

  /** Signing out clears the storage. What waits is still to be sent once this account is back. */
  keepWhile(clear: () => void) {
    const waiting = localStorage.getItem(QUEUE_KEY)
    clear()
    if (waiting) localStorage.setItem(QUEUE_KEY, waiting)
  }

  teardown() {
    for (const disposer of this.disposers) {
      disposer()
    }
    this.disposers = []
    this.clearRetryTimer()
    this.retryAttempts = 0
    this.unstoredQueue = null
    this.unstoredAcknowledged = null
    this.firstTries.clear()
    this.latestRows.clear()
    this.latestUnreadableIds.clear()
  }

  /**
   * The network, the API or the app came back, or an account signed in: send what is waiting now
   * instead of at the end of the back-off, which starts over.
   */
  resume() {
    this.retryAttempts = 0
    this.clearRetryTimer()
    if (this.queue.length > 0) this.scheduleFlush()
  }

  private chain = Promise.resolve()

  private threshold = 1000
  private flushScheduled = false
  /** Asked for since the flush under way has begun, so that one may have come too early */
  private isFlushDueAgain = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Failed flushes in a row; they set the delay before the next try. */
  private retryAttempts = 0

  enqueue<T extends SettingSyncTab>(tab: T, payload: Partial<SettingMapping[T]>) {
    if (!this.getOwner() || isEmptyObject(payload)) return

    // Every letter of a Spotlight rule is a change, so what this one overrides is not kept
    const isOverridden = (item: SettingSyncQueueItem) =>
      item.tab === tab && Object.keys(item.payload).every((key) => key in payload)
    const item: SettingSyncQueueItem = {
      id: createItemId(),
      tab,
      payload,
      date: Date.now(),
      madeAfter: transactionQueue.getHighestSyncId(),
    }
    this.setQueue([...this.queue.filter((other) => !isOverridden(other)), item])

    this.scheduleFlush()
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
  private flush(): Promise<boolean> {
    // Other browser tabs send the same changes. Without this the older one could be the last
    const send = () => this.sendQueue()
    return navigator.locks ? navigator.locks.request(QUEUE_KEY, send) : send()
  }

  private async sendQueue(): Promise<boolean> {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId || this.queue.length === 0) return true

    // The `online` event resumes the queue.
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

    const itemsByRemoteTab = new Map<RemoteSettingsTab, SettingSyncQueueItem[]>()
    for (const item of this.queue) {
      const remoteTab = remoteTabMap[item.tab]
      itemsByRemoteTab.set(remoteTab, [...(itemsByRemoteTab.get(remoteTab) ?? []), item])
    }
    const answered = await Promise.all(
      Array.from(itemsByRemoteTab, ([remoteTab, items]) => this.sendTab(remoteTab, items)),
    )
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

      const unlogged = new Map<string, Record<string, unknown>>()
      for (const item of items) {
        if (remoteTabMap[item.tab] !== tab) continue
        const rest = getUnlogged(item, getActionsSince(item.firstTry!, rows))
        if (rest) unlogged.set(item.id, rest)
      }
      if (unlogged.size === 0) continue
      this.setQueue(
        this.queue
          .map((item) => ({ ...item, payload: unlogged.get(item.id) ?? item.payload }))
          .filter(({ payload }) => !isEmptyObject(payload)),
      )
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
    for (const { id } of newItems) this.firstTries.set(id, startFirstTry(after))
    // The queue has them with each change
    this.setQueue(this.queue)
    if (newItems.some(({ tab }) => tab === "spotlight")) noteRulesAdded()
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
      const change = { tab: remoteTab, keys: Object.keys(payload), syncId: lastSyncId ?? 0 }
      // First, so that it is covered by one of them if the app is ended in between
      if (change.syncId > 0) this.setAcknowledged([...this.acknowledged, change])
      this.removeFromQueue(items)
      if (change.syncId > 0) this.settle(change)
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
    const ids = new Set(items.map(({ id }) => id))
    this.setQueue(this.queue.filter(({ id }) => !ids.has(id)))
  }

  /** The log may have been faster than the answer, with something newer that the change held off. */
  private settle({ tab, syncId }: AcknowledgedChange) {
    transactionQueue.noteSyncId(syncId)
    const latestRow = this.latestRows.get(tab)
    if (latestRow && latestRow.id >= syncId) {
      this.dropAcknowledged(latestRow.id)
      if (latestRow.id > syncId) this.applyRemoteTab(tab, latestRow)
    }
    const unreadableId = this.latestUnreadableIds.get(tab) ?? 0
    if (unreadableId >= syncId) this.dropAcknowledged(unreadableId)
    if (unreadableId > syncId) void this.syncLocal()
  }

  /** The log has come this far, so it has brought them. */
  private dropAcknowledged(through: number) {
    const { acknowledged } = this
    const rest = acknowledged.filter(({ syncId }) => syncId > through)
    if (rest.length < acknowledged.length) this.setAcknowledged(rest)
  }

  private pendingPromise: Promise<RemoteSettingsResponse> | null = null

  private fetchSettingRemote() {
    this.pendingPromise ??= this.requestSettings().finally(() => {
      this.pendingPromise = null
    })
    return this.pendingPromise
  }

  private async requestSettings() {
    const included = new Set(this.acknowledged.map(({ syncId }) => syncId))
    const settingQuery = settings.get()
    const remoteSettings = (await queryClient.fetchQuery({
      queryKey: settingQuery.key,
      queryFn: settingQuery.fn,
      staleTime: 0,
    })) as RemoteSettingsResponse
    // What the server had before it was asked is in its answer
    this.setAcknowledged(this.acknowledged.filter(({ syncId }) => !included.has(syncId)))
    return remoteSettings
  }

  private replaceAllRemote() {
    return Promise.all([
      followClient.api.settings.update({
        tab: "appearance",
        ...buildFullLocalAppearancePayload(),
      }),
      followClient.api.settings.update({
        tab: "general",
        ...getLocalPayloadForRemoteTab("general"),
      }),
      followClient.api.settings.update({
        tab: "ai",
        ...getLocalPayloadForRemoteTab("ai"),
      }),
    ])
  }

  replaceRemoteIfEmpty() {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) {
      return this.chain
    }

    this.chain = this.chain.finally(async () => {
      try {
        const remoteSettings =
          (await followClient.api.settings.get()) as unknown as RemoteSettingsResponse
        if (!isEmptyObject(remoteSettings.settings)) {
          return
        }

        await this.replaceAllRemote()
      } catch (error) {
        if (classifyTransactionError(error) !== "pause") this.reportSyncError("flush", error)
      }
    })

    return this.chain
  }

  /**
   * From 1.6.0 until this version only the device-local keys synced, so what the server holds
   * for every other setting may be months old. Once per account, before this device takes any
   * of it, the settings changed here from their defaults are queued for upload. They keep the
   * server's values out; the settings still at their defaults take the account's.
   */
  private uploadLocalSettingsOnce() {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId || currentUserId !== this.getOwner()) return

    const doneKey = getStorageNS(`setting_sync_local_first_${currentUserId}`)
    if (localStorage.getItem(doneKey)) return
    localStorage.setItem(doneKey, "1")

    for (const domain of Object.keys(defaultSettingsGetterMap) as LocalOnlyDomain[]) {
      const localSettings = localSettingGetterMap[domain]() as unknown as Record<string, unknown>
      const defaultSettings = defaultSettingsGetterMap[domain]() as Record<string, unknown>
      const changedSettings = Object.fromEntries(
        Object.keys(defaultSettings)
          .filter(
            (key) => !isSettingAtDefault(domain, key, localSettings[key], defaultSettings[key]),
          )
          .map((key) => [key, localSettings[key]]),
      )
      this.enqueue(domain, omitLocalOnlyKeys(domain, changedSettings))
    }
  }

  /**
   * Versions before this one went by the clock. So rules could stay here alone that the account
   * never got, as after a refused session, which deleted what waited. Now it says what is newer, and
   * they would be gone, and so would changes of others. Once, those that it lacks are added to its
   * own, and those that both have count as they are here. One that was deleted on either side is there
   * again: nobody can tell it from a new one.
   */
  private addUnsentRulesOnce({ payload, updated }: RemoteTabState) {
    if (localStorage.getItem(RULES_ADDED_KEY)) return
    noteRulesAdded()
    // All rules of this device are on their way, or there already
    if (this.getOwnKeys("appearance").has("spotlights")) return

    const local = getLocalSpotlightSnapshot()
    const remote = pickSpotlightPayloadFromRemoteAppearance(payload, updated)
    if ((local.updated ?? 0) <= remote.updated) return
    const localRules = new Map(local.spotlights.map((rule) => [rule.id, rule]))
    const rules = remote.spotlights.map((rule) => localRules.get(rule.id) ?? rule)
    const unsent = local.spotlights.filter(
      (rule) => !rules.some((other) => isSameRule(rule, other)),
    )
    const spotlights = [...rules, ...unsent]
    if (isEqual(spotlights, remote.spotlights)) return
    localSettingSetterMap.spotlight({ spotlights })
    this.enqueue("spotlight", { spotlights })
  }

  /** Take over all settings as the server has them, but for what was changed here since. */
  applyRemoteSettings(remoteSettings: RemoteSettingsResponse) {
    this.uploadLocalSettingsOnce()

    for (const [tab, payload] of Object.entries(remoteSettings.settings ?? {})) {
      const updated = new Date(remoteSettings.updated[tab] ?? Number.NaN).getTime()
      if (Number.isNaN(updated) || !payload || typeof payload !== "object") continue
      // The answer took so long that the log has brought something newer meanwhile
      const latestRow = this.latestRows.get(tab as RemoteSettingsTab)
      if (latestRow && latestRow.updated > updated) continue
      this.applyRemoteTab(tab as RemoteSettingsTab, { payload, updated })
    }
  }

  /** The settings of a tab for which the server is behind this device, or was a moment ago. */
  private getOwnKeys(tab: RemoteSettingsTab) {
    const waiting = this.queue.filter((item) => remoteTabMap[item.tab] === tab)
    const answered = this.acknowledged.filter((change) => change.tab === tab)
    return new Set([
      ...waiting.flatMap((item) => Object.keys(payloadForRemote(item))),
      ...answered.flatMap((change) => change.keys),
    ])
  }

  /**
   * Take over a tab as the server has it. Key by key, a change of this device wins that the
   * server does not have yet, or that it got after it was like this. Which one is newer is for
   * the change log to say: the clock of the device may be wrong.
   */
  private applyRemoteTab(tab: RemoteSettingsTab, { payload, updated }: RemoteTabState) {
    if (tab === "appearance") this.addUnsentRulesOnce({ payload, updated })

    const ownKeys = this.getOwnKeys(tab)
    const nextPayload = Object.fromEntries(
      Object.entries(payload).filter(([key]) => !ownKeys.has(key)),
    )

    for (const domain of remoteTabToDomainMap[tab] ?? []) {
      const nextSettings = payloadFromRemote(domain, nextPayload, updated)
      if (nextSettings) localSettingSetterMap[domain](nextSettings)
    }
    // The account may have its shortcuts from before the server had some of them
    if (tab === "ai") syncServerShortcuts(getServerConfigs()?.AI_SHORTCUTS)
  }

  /**
   * One settings tab changed on the server, reported by the sync engine's change log. The
   * action carries what `GET /settings` would return for that tab.
   */
  async applyRemoteChange(action: SyncAction) {
    if (action.action !== "U" || !action.modelId) return
    const tab = action.modelId as RemoteSettingsTab
    const data = action.data as SettingActionData | null
    if (!data?.updatedAt) return

    this.uploadLocalSettingsOnce()

    const row = toTabRow(tab, action)
    if (!row) {
      // Tabs that hold credentials are logged without their payload: read them the usual way.
      this.latestUnreadableIds.set(tab, action.id)
      await this.syncLocal()
      return
    }

    this.latestRows.set(tab, row)
    this.dropAcknowledged(row.id)
    this.applyRemoteTab(tab, row)
    // Keep the cached `/settings` response in step for the settings dialog.
    const { payload } = row
    const { updatedAt } = data
    queryClient.setQueryData<RemoteSettingsResponse>(settings.get().key, (current) =>
      current
        ? {
            ...current,
            settings: { ...current.settings, [tab]: payload },
            updated: { ...current.updated, [tab]: updatedAt },
          }
        : current,
    )
  }

  /**
   * @param options.rethrow let a failed request reach the caller. The sync engine needs it: a load
   * that did not happen must not count as done.
   */
  async syncLocal(options?: { rethrow?: boolean }) {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) {
      if (options?.rethrow) throw new Error("Nobody is signed in any more")
      return
    }

    let remoteSettings: RemoteSettingsResponse
    try {
      remoteSettings = await this.fetchSettingRemote()
    } catch (error) {
      if (classifyTransactionError(error) !== "pause") this.reportSyncError("syncLocal", error)
      if (options?.rethrow) throw error
      return
    }
    if (this.getOwner() !== currentUserId || this.getCurrentUserId() !== currentUserId) {
      if (options?.rethrow) throw new Error("Another account has signed in meanwhile")
      return
    }

    this.applyRemoteSettings(remoteSettings)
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
  if (!userId) return
  settingSyncQueue.showWaiting()
  settingSyncQueue.resume()
})
