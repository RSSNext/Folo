import type { GeneralSettings, UISettings } from "@follow/shared/settings/interface"
import type { SpotlightSettings } from "@follow/shared/spotlight"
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
import { registerSyncModel } from "@follow/store/sync/model-registry"
import { reloadModelThroughEngine } from "@follow/store/sync/sync-status"
import type { SyncAction } from "@follow/store/sync/types"
import { whoami } from "@follow/store/user/getters"
import { tracker } from "@follow/tracker"
import { isEmptyObject, jotaiStore, sleep } from "@follow/utils"
import { EventBus } from "@follow/utils/event-bus"
import type { SettingsTab } from "@follow-app/client-sdk"
import { FollowAPIError } from "@follow-app/client-sdk"
import { isEqual } from "es-toolkit"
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

const localSettingGetterMap = {
  appearance: () => getUISettings(),
  general: () => getGeneralSettings(),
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
  resetAtom(__spotlightSettingAtom, createDefaultSpotlightSettings(), keysOf("spotlight"))
}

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

const getSettingUpdated = (payload: Record<string, unknown>) =>
  typeof payload.updated === "number" ? payload.updated : undefined

const getLocalAppearancePayload = () =>
  omitLocalOnlyKeys("appearance", localSettingGetterMap.appearance())

const getLocalSpotlightSnapshot = () =>
  localSettingGetterMap.spotlight() as SpotlightSettings & { updated?: number }

const payloadForRemote = (
  domain: SettingDomain,
  payload: Record<string, unknown>,
): Record<string, unknown> =>
  domain === "spotlight"
    ? toAppearanceSpotlightPayload(
        payload as unknown as SpotlightSettings,
        getSettingUpdated(payload),
      )
    : omitLocalOnlyKeys(domain, payload)

const buildFullLocalAppearancePayload = () => {
  const spotlightSettings = getLocalSpotlightSnapshot()
  return mergeAppearancePayloadWithSpotlightSettings(
    getLocalAppearancePayload(),
    spotlightSettings,
    getSettingUpdated(spotlightSettings as unknown as Record<string, unknown>),
  )
}

const mergeAppearancePayloadWithLocalChanges = (
  basePayload: Record<string, unknown>,
  options: {
    appearancePayload?: Record<string, unknown>
    spotlightSettings?: (SpotlightSettings & { updated?: number }) | null
  },
) => {
  let nextPayload = { ...basePayload }

  if (options.appearancePayload) {
    nextPayload = {
      ...nextPayload,
      ...options.appearancePayload,
    }
  }

  if (options.spotlightSettings) {
    nextPayload = mergeAppearancePayloadWithSpotlightSettings(
      nextPayload,
      options.spotlightSettings,
      getSettingUpdated(options.spotlightSettings as unknown as Record<string, unknown>),
    )
  }

  return nextPayload
}

const getLocalPayloadForRemoteTab = (remoteTab: Exclude<RemoteSettingsTab, "appearance">) =>
  payloadForRemote(
    remoteTab,
    localSettingGetterMap[remoteTab]() as unknown as Record<string, unknown>,
  )

const payloadFromRemote = (
  domain: SettingDomain,
  payload: Record<string, unknown>,
  updated: number,
): Record<string, unknown> | null => {
  if (domain === "spotlight") {
    return pickSpotlightPayloadFromRemoteAppearance(payload, updated)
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

const isUnauthorizedError = (error: unknown) => {
  if (error instanceof FollowAPIError) {
    return error.status === 401
  }

  if (error && typeof error === "object" && "status" in error) {
    return Number((error as { status?: unknown }).status) === 401
  }

  return false
}

export type SettingSyncTab = SettingDomain
export interface SettingSyncQueueItem<T extends SettingSyncTab = SettingSyncTab> {
  tab: T
  payload: Partial<SettingMapping[T]>
  date: number
  /** Changed while nobody was signed in, so it goes to whoever signs in next */
  isSignedOut?: boolean
}

interface PersistedSettingSyncQueue {
  ownerUserId: string | null
  queue: SettingSyncQueueItem[]
}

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

/** What the sync engine calls the settings */
const SYNC_MODEL = "setting"
/** Where the device keeps whose settings it has */
const OWNER_KEY = "setting_sync_owner"
/** A mark for each account whose settings were uploaded once, see `uploadLocalSettingsOnce` */
const LOCAL_FIRST_KEY_PREFIX = "setting_sync_local_first_"
/** The settings are of one of several accounts, and nobody can tell of which */
const UNKNOWN_OWNER = "unknown"

class SettingSyncQueue {
  queue: SettingSyncQueueItem[] = []
  /** Whose settings the device has, and whose changes wait. Null before anybody signed in */
  private ownerUserId: string | null = null

  private getCurrentUserId() {
    return whoami()?.id ?? null
  }

  /**
   * The settings on the device are those of the signed-in account from now on. When they were
   * another account's, they go back to their defaults, and what that one did not get sent is
   * dropped: uploaded, both would replace what the new account has on all of its devices. What
   * was changed while nobody was signed in stays, and is sent for the account that signed in.
   */
  private adoptAccount(currentUserId: string) {
    this.load()
    const hasSignedOutChanges = this.queue.some((item) => item.isSignedOut)
    if (this.ownerUserId === currentUserId && !hasSignedOutChanges) return

    if (this.ownerUserId !== null && this.ownerUserId !== currentUserId) {
      this.queue = this.queue.filter((item) => item.isSignedOut)
      this.pendingPromise = null
      resetSyncedSettings(this.queue)
      // It may have been here before, with its data still on the device
      void reloadModelThroughEngine(SYNC_MODEL)
      // Nothing is left that this account would have to upload once
      kv.setSync(`${LOCAL_FIRST_KEY_PREFIX}${currentUserId}`, "1")
    }

    this.queue = this.queue.map(({ isSignedOut: _, ...item }) => item)
    this.ownerUserId = currentUserId
    kv.setSync(OWNER_KEY, currentUserId)
    void this.persist()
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

  private async clearQueueAndPersist(ownerUserId: string | null) {
    this.queue = []
    this.ownerUserId = ownerUserId
    await kv.delete(this.storageKey)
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

      void this.persist()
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
  private async persist() {
    if (this.queue.length === 0) {
      kv.delete(this.storageKey)
      return
    }

    const payload: PersistedSettingSyncQueue = {
      ownerUserId: this.ownerUserId,
      queue: this.queue,
    }
    kv.set(this.storageKey, JSON.stringify(payload))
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
    // A queue without an owner is from a legacy version, and belongs to whoever is signed in
    const isOfOwner = !ownerUserId || ownerUserId === this.ownerUserId
    this.queue = queue.filter((item) => isOfOwner || item.isSignedOut)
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

  private chain = Promise.resolve()

  private threshold = 1000
  private flushScheduled = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Failed flushes in a row; they set the delay before the next try. */
  private retryAttempts = 0

  private async fetchRemoteAppearancePayload() {
    const remoteSettings = await this.fetchSettingRemote()
    const remoteAppearancePayload = remoteSettings.settings?.appearance

    return remoteAppearancePayload && typeof remoteAppearancePayload === "object"
      ? { ...(remoteAppearancePayload as Record<string, unknown>) }
      : {}
  }

  async enqueue<T extends SettingSyncTab>(tab: T, payload: Partial<SettingMapping[T]>) {
    const currentUserId = this.getCurrentUserId()
    if (currentUserId) this.adoptAccount(currentUserId)

    const now = Date.now()
    if (isEmptyObject(payload)) {
      return
    }
    this.queue.push({
      tab,
      payload,
      date: now,
      ...(!currentUserId && { isSignedOut: true }),
    })

    if (currentUserId) this.scheduleFlush()
  }

  private scheduleFlush() {
    // A pending retry sends every change made until then; it is brought forward by `resume`.
    if (this.flushScheduled || this.retryTimer) {
      return
    }

    this.flushScheduled = true
    this.chain = this.chain
      .finally(() => sleep(this.threshold))
      .finally(async () => {
        const flushedItems = new Set(this.queue)
        let sent = false
        try {
          sent = await this.flush()
        } finally {
          this.flushScheduled = false
          // The queue is persisted on every change; drop the sent items from storage too, or the
          // next launch restores them and treats their tabs as still waiting to be sent
          void this.persist()
          // A change made while the flush awaited the server was not part of it, and its
          // enqueue skipped scheduling because this flush was still pending
          if (this.queue.some((item) => !flushedItems.has(item))) {
            this.scheduleFlush()
          } else if (!sent && this.queue.length > 0) {
            this.scheduleRetry()
          }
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

    const changedDomainsByRemoteTab = {} as Partial<Record<RemoteSettingsTab, Set<SettingDomain>>>
    const domainOverrides = {} as Partial<Record<SettingDomain, Record<string, unknown>>>
    const referenceMap = {} as Partial<Record<RemoteSettingsTab, Set<SettingSyncQueueItem>>>
    for (const item of this.queue) {
      const remoteTab = remoteTabMap[item.tab]
      changedDomainsByRemoteTab[remoteTab] ||= new Set()
      changedDomainsByRemoteTab[remoteTab].add(item.tab)

      referenceMap[remoteTab] ||= new Set()
      referenceMap[remoteTab].add(item)

      domainOverrides[item.tab] = {
        ...domainOverrides[item.tab],
        ...payloadForRemote(item.tab, item.payload as unknown as Record<string, unknown>),
      }
    }

    let remoteAppearancePayload = {} as Record<string, unknown>
    if (changedDomainsByRemoteTab.appearance?.size) {
      try {
        remoteAppearancePayload = await this.fetchRemoteAppearancePayload()
      } catch (error) {
        if (isUnauthorizedError(error)) {
          await this.clearQueueAndPersist(currentUserId)
          return true
        }

        this.reportSyncError("flush", error)
        return false
      }
    }

    const promises = [] as Promise<any>[]
    for (const tab in changedDomainsByRemoteTab) {
      const remoteTab = tab as RemoteSettingsTab
      const changedDomains = changedDomainsByRemoteTab[remoteTab]
      const json =
        remoteTab === "appearance"
          ? // Preserve remote untouched appearance fields so spotlight-only syncs do not clobber them.
            mergeAppearancePayloadWithLocalChanges(remoteAppearancePayload, {
              appearancePayload: changedDomains?.has("appearance")
                ? domainOverrides.appearance
                : undefined,
              spotlightSettings: changedDomains?.has("spotlight")
                ? getLocalSpotlightSnapshot()
                : undefined,
            })
          : domainOverrides[remoteTab]

      if (!json || isEmptyObject(json)) {
        continue
      }

      const promise = followClient.api.settings
        .update({
          tab: remoteTab as SettingsTab,
          ...json,
        })
        .then(() => {
          // remove from queue
          for (const item of referenceMap[remoteTab] ?? []) {
            const index = this.queue.indexOf(item)
            if (index !== -1) {
              this.queue.splice(index, 1)
            }
          }
        })
      // A tab that failed stays queued and is sent again by the retry
      promises.push(promise)
    }

    try {
      await Promise.all(promises)
      this.retryAttempts = 0
      return true
    } catch (error) {
      if (isUnauthorizedError(error)) {
        await this.clearQueueAndPersist(currentUserId)
        return true
      }

      this.reportSyncError("flush", error)
      return false
    }
  }

  replaceRemote(tab?: SettingSyncTab) {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) {
      return this.chain
    }

    this.adoptAccount(currentUserId)

    if (!tab) {
      const groupedPayloads = {} as Partial<Record<RemoteSettingsTab, Record<string, unknown>>>
      groupedPayloads.appearance = buildFullLocalAppearancePayload()
      groupedPayloads.general = getLocalPayloadForRemoteTab("general")

      const promises = Object.entries(groupedPayloads).map(([remoteTab, payload]) =>
        followClient.api.settings.update({
          tab: remoteTab as SettingsTab,
          ...payload,
        }),
      )

      this.chain = this.chain.finally(() => Promise.all(promises))
      return this.chain
    } else {
      this.chain = this.chain.finally(async () => {
        const remoteTab = remoteTabMap[tab]
        const payload =
          remoteTab === "appearance"
            ? mergeAppearancePayloadWithLocalChanges(await this.fetchRemoteAppearancePayload(), {
                appearancePayload: tab === "appearance" ? getLocalAppearancePayload() : undefined,
                spotlightSettings: tab === "spotlight" ? getLocalSpotlightSnapshot() : undefined,
              })
            : getLocalPayloadForRemoteTab(remoteTab)

        return followClient.api.settings.update({
          tab: remoteTab as SettingsTab,
          ...payload,
        })
      })

      return this.chain
    }
  }

  private pendingPromise: Promise<{
    code: 0
    settings: Record<string, any>
    updated: Record<string, string>
  }> | null = null

  private fetchSettingRemote() {
    if (this.pendingPromise) {
      return this.pendingPromise
    }
    const promise = followClient.api.settings.get()
    this.pendingPromise = promise.finally(() => {
      this.pendingPromise = null
    })
    return promise
  }
  /**
   * @param rethrow let a failed request reach the caller. The sync engine needs it: a load
   * that did not happen must not count as done.
   */
  async syncLocal(options?: { rethrow?: boolean }) {
    const currentUserId = this.getCurrentUserId()
    if (!currentUserId) return

    this.adoptAccount(currentUserId)

    let remoteSettings: Awaited<ReturnType<typeof this.fetchSettingRemote>> | null = null
    try {
      remoteSettings = await this.fetchSettingRemote()
    } catch (error) {
      if (isUnauthorizedError(error)) {
        await this.clearQueueAndPersist(currentUserId)
        return
      }

      this.reportSyncError("syncLocal", error)
      if (options?.rethrow) throw error
      return
    }

    // Another account may have signed in meanwhile
    if (!remoteSettings || this.ownerUserId !== currentUserId) return
    if (__DEV__) {
      console.log("remote settings:", remoteSettings)
    }

    this.applyRemoteSettings(remoteSettings)
  }

  /**
   * A local change to this tab is still waiting to be sent. It wins for now, and the server's
   * answer to it is logged with both changes merged.
   */
  private hasPendingChange(tab: RemoteSettingsTab) {
    return this.queue.some((item) => remoteTabMap[item.tab] === tab)
  }

  /**
   * From 1.6.0 until this version only the device-local keys synced, so what the server holds
   * for every other setting may be months old. Once per account, before this device takes any
   * of it, the settings changed here from their defaults are queued for upload. While they
   * wait, their tabs keep the server's values out; afterwards the settings still at their
   * defaults take the account's values.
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
      const localSettings = localSettingGetterMap[domain]() as unknown as Record<string, unknown>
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
      void this.persist()
    }
  }

  /** Merge settings from the server into the local ones; the newer side wins per domain. */
  applyRemoteSettings(remoteSettings: {
    settings: Record<string, any>
    updated: Record<string, string>
  }) {
    this.uploadLocalSettingsOnce()
    if (isEmptyObject(remoteSettings.settings)) return

    for (const tab in remoteSettings.settings) {
      const remoteTab = tab as RemoteSettingsTab
      if (this.hasPendingChange(remoteTab)) continue

      const remoteSettingPayload = remoteSettings.settings[remoteTab as SettingsTab]
      const updated = remoteSettings.updated[remoteTab as SettingsTab]

      if (!updated || !remoteSettingPayload || typeof remoteSettingPayload !== "object") {
        continue
      }

      const remoteUpdatedDate = new Date(updated).getTime()

      for (const settingDomain of remoteTabToDomainMap[remoteTab] ?? []) {
        const nextPayload = payloadFromRemote(
          settingDomain,
          remoteSettingPayload as Record<string, unknown>,
          remoteUpdatedDate,
        )
        if (!nextPayload || isEmptyObject(nextPayload)) {
          continue
        }

        const nextUpdated =
          typeof nextPayload.updated === "number" ? nextPayload.updated : remoteUpdatedDate
        const localSettings = localSettingGetterMap[settingDomain]()
        const localSettingsUpdated =
          "updated" in localSettings && typeof localSettings.updated === "number"
            ? localSettings.updated
            : undefined

        if (localSettingsUpdated && nextUpdated <= localSettingsUpdated) {
          continue
        }

        const setter = localSettingSetterMap[settingDomain]
        setter(nextPayload as Partial<SettingMapping[typeof settingDomain]>)
      }
    }
  }

  /**
   * One settings tab changed on the server, reported by the sync engine's change log. The
   * action carries what `GET /settings` would return for that tab, so it goes through the
   * same last-writer-wins merge as a full sync.
   */
  async applyRemoteChange(action: SyncAction) {
    if (action.action !== "U" || !action.modelId) return
    const tab = action.modelId as RemoteSettingsTab
    // Tabs this app does not sync, such as the desktop AI settings.
    if (!(tab in remoteTabToDomainMap)) return
    const data = action.data as { payload?: Record<string, unknown>; updatedAt?: string } | null
    if (!data?.updatedAt) return

    this.uploadLocalSettingsOnce()
    if (this.hasPendingChange(tab)) return

    if (!data.payload) {
      await this.syncLocal()
      return
    }

    this.applyRemoteSettings({
      settings: { [tab]: data.payload },
      updated: { [tab]: data.updatedAt },
    })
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
