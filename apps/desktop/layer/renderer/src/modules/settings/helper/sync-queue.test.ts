import type { AIShortcut } from "@follow/shared/settings/interface"
import { syncApiContext } from "@follow/store/context"
import {
  clearAccountInSession,
  invalidateSessionUser,
  startSessionCheck,
} from "@follow/store/sync/account"
import { getSyncModelHandler } from "@follow/store/sync/model-registry"
import type { SyncEngineHandle } from "@follow/store/sync/sync-status"
import { registerSyncEngine } from "@follow/store/sync/sync-status"
import { transactionQueue } from "@follow/store/sync/transaction-queue"
import type { SyncAction, SyncAPI } from "@follow/store/sync/types"
import { getStorageNS } from "@follow/utils/ns"
import { FollowAPIError } from "@follow-app/client-sdk"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import type { ServerConfigs } from "~/atoms/server-configs"
import { setServerConfigs } from "~/atoms/server-configs"
import {
  clearAISettings,
  getAISettings,
  initializeDefaultAISettings,
  setAISetting,
  syncServerShortcuts,
} from "~/atoms/settings/ai"
import {
  clearGeneralSettings,
  getGeneralSettings,
  initializeDefaultGeneralSettings,
  setGeneralSetting,
} from "~/atoms/settings/general"
import {
  getSpotlightSettings,
  initializeDefaultSpotlightSettings,
  setSpotlightSetting,
} from "~/atoms/settings/spotlight"
import { clearUISettings, getUISettings, initializeDefaultUISettings } from "~/atoms/settings/ui"
import { queryClient } from "~/lib/query-client"

import { settingSyncQueue } from "./sync-queue"

const { settingsGetMock, settingsPrefetchMock, settingsUpdateMock, whoamiMock } = vi.hoisted(
  () => ({
    settingsGetMock: vi.fn(),
    settingsPrefetchMock: vi.fn(),
    settingsUpdateMock: vi.fn(),
    whoamiMock: vi.fn(),
  }),
)

vi.mock("@follow/store/user/getters", () => ({
  whoami: whoamiMock,
}))

vi.mock("@follow/tracker", () => ({
  tracker: {
    manager: {
      captureException: vi.fn(),
    },
  },
}))

vi.mock("~/lib/api-client", () => ({
  followClient: {
    api: {
      settings: {
        get: settingsGetMock,
        update: settingsUpdateMock,
      },
    },
  },
}))

vi.mock("~/queries/settings", () => ({
  settings: {
    get: () => ({
      key: ["settings"],
      fn: settingsPrefetchMock,
    }),
  },
}))

// Settings changed on this device went to the account once already, as after the first launch
// of a version that syncs them again.
const markLocalSettingsUploaded = () =>
  localStorage.setItem(getStorageNS("setting_sync_local_first_user-1"), "1")

const createRule = () => ({
  id: "rule-1",
  enabled: true,
  pattern: "alpha",
  patternType: "keyword" as const,
  caseSensitive: false,
  color: "#FDE68A",
})

const serverShortcuts: ServerConfigs["AI_SHORTCUTS"] = [
  {
    id: "default-summarize-timeline",
    name: "Summarize",
    defaultPrompt: "Summarize the timeline.",
    displayTargets: ["list"],
  },
  {
    id: "default-analyze",
    name: "Analyze",
    defaultPrompt: "Analyze this content.",
    displayTargets: ["entry"],
  },
]

const customShortcut: AIShortcut = {
  id: "1760000000000",
  name: "Translate",
  prompt: "Translate this entry into French.",
  enabled: true,
  icon: "i-mgc-translate-2-cute-re",
  displayTargets: ["entry"],
}

// Every device adds the server's shortcuts to its own, signed in or not, as the server configs
// provider does once the configs load.
const addServerShortcuts = () => {
  setServerConfigs({ AI_SHORTCUTS: serverShortcuts } as ServerConfigs)
  syncServerShortcuts(serverShortcuts)
  return getAISettings().shortcuts
}

/** Ends the app without a word, as a crash does. What it was about to do is not done any more. */
const endApp = () => {
  vi.clearAllTimers()
  settingSyncQueue.teardown()
  Object.assign(settingSyncQueue, { chain: Promise.resolve(), flushScheduled: false })
}

describe("desktop spotlight setting sync", () => {
  beforeEach(() => {
    const eventTarget = new EventTarget()
    Object.defineProperties(window, {
      addEventListener: {
        configurable: true,
        value: eventTarget.addEventListener.bind(eventTarget),
      },
      removeEventListener: {
        configurable: true,
        value: eventTarget.removeEventListener.bind(eventTarget),
      },
      dispatchEvent: {
        configurable: true,
        value: eventTarget.dispatchEvent.bind(eventTarget),
      },
    })

    whoamiMock.mockReturnValue({ id: "user-1" })
    settingsUpdateMock.mockResolvedValue({ code: 0 })
    settingsPrefetchMock.mockResolvedValue({
      code: 0,
      settings: {},
      updated: {},
    })
    settingsGetMock.mockResolvedValue({
      code: 0,
      settings: {},
      updated: {},
    })

    // Loaded by a test whose clock ran ahead, it would still be fresh
    queryClient.clear()
    // Initializing keeps the values a previous test set; clearing starts from the defaults.
    clearUISettings()
    clearGeneralSettings()
    clearAISettings()
    initializeDefaultUISettings()
    initializeDefaultGeneralSettings()
    initializeDefaultAISettings()
    initializeDefaultSpotlightSettings()
    localStorage.clear()
    markLocalSettingsUploaded()
    clearAccountInSession()
    startSessionCheck().confirm("user-1")
  })

  afterEach(() => {
    endApp()
    vi.useRealTimers()
    vi.clearAllMocks()
    setServerConfigs(null)
    localStorage.clear()
    initializeDefaultUISettings()
    initializeDefaultGeneralSettings()
    initializeDefaultAISettings()
    initializeDefaultSpotlightSettings()
  })

  const settingAction = (tab: string, data: unknown): SyncAction => ({
    id: 1,
    model: "setting",
    modelId: tab,
    action: "U",
    data,
    createdAt: "2030-04-14T12:00:00.000Z",
  })

  test("the sync engine loads settings in full once and then applies logged tabs without a request", async () => {
    const handler = getSyncModelHandler("setting")!
    setGeneralSetting("actionLanguage", "ja")
    queryClient.setQueryData(["settings"], { code: 0, settings: {}, updated: {} })

    await handler.apply(
      settingAction("general", {
        payload: { actionLanguage: "en" },
        updatedAt: "2030-04-14T12:00:00.000Z",
      }),
    )

    expect(getGeneralSettings()).toMatchObject({
      actionLanguage: "en",
      updated: Date.parse("2030-04-14T12:00:00.000Z"),
    })
    expect(settingsPrefetchMock).not.toHaveBeenCalled()
    // The cached `/settings` answer follows, for the settings dialog.
    expect(queryClient.getQueryData(["settings"])).toMatchObject({
      settings: { general: { actionLanguage: "en" } },
      updated: { general: "2030-04-14T12:00:00.000Z" },
    })

    settingsPrefetchMock.mockResolvedValue({
      code: 0,
      settings: { general: { actionLanguage: "fr-FR" } },
      updated: { general: "2031-01-01T00:00:00.000Z" },
    })
    await handler.bootstrap?.()
    expect(settingsPrefetchMock).toHaveBeenCalledTimes(1)
    expect(getGeneralSettings()).toMatchObject({ actionLanguage: "fr-FR" })

    queryClient.removeQueries({ queryKey: ["settings"] })
  })

  test("a logged tab does not override a local change that is still waiting to be sent", async () => {
    // What is enqueued is sent a second later, which would be in the middle of another test
    vi.useFakeTimers()
    const handler = getSyncModelHandler("setting")!
    setGeneralSetting("actionLanguage", "ja")
    settingSyncQueue.enqueue("general", { actionLanguage: "ja" })

    await handler.apply(
      settingAction("general", {
        payload: { actionLanguage: "en" },
        updatedAt: "2030-04-14T12:00:00.000Z",
      }),
    )

    expect(getGeneralSettings()).toMatchObject({ actionLanguage: "ja" })
  })

  test("a settings load that failed is reported to the sync engine instead of counting as done", async () => {
    const handler = getSyncModelHandler("setting")!
    // A status the query client does not retry, so the test does not wait for back-off.
    settingsPrefetchMock.mockRejectedValue(new FollowAPIError("unprocessable", 422))

    await expect(handler.bootstrap?.()).rejects.toThrow("unprocessable")
    whoamiMock.mockReturnValueOnce(null)
    await expect(handler.bootstrap?.()).rejects.toThrow("Nobody is signed in")
    // The launch path keeps swallowing the error, as before.
    await expect(settingSyncQueue.syncLocal()).resolves.toBeUndefined()
    queryClient.removeQueries({ queryKey: ["settings"] })
  })

  test("a tab logged without its payload is read through the settings endpoint", async () => {
    const handler = getSyncModelHandler("setting")!
    settingsPrefetchMock.mockResolvedValue({
      code: 0,
      settings: { general: { actionLanguage: "zh-CN" } },
      updated: { general: "2030-05-01T00:00:00.000Z" },
    })

    await handler.apply(settingAction("ai", { updatedAt: "2030-05-01T00:00:00.000Z" }))

    expect(settingsPrefetchMock).toHaveBeenCalledTimes(1)
    expect(getGeneralSettings()).toMatchObject({ actionLanguage: "zh-CN" })
    queryClient.removeQueries({ queryKey: ["settings"] })
  })

  test("applyRemoteSettings hydrates general settings from provided payload", () => {
    setGeneralSetting("actionLanguage", "ja")

    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: {
        general: {
          actionLanguage: "en",
        },
      },
      updated: {
        general: "2030-04-14T12:00:00.000Z",
      },
    })

    expect(getGeneralSettings()).toMatchObject({
      actionLanguage: "en",
      updated: Date.parse("2030-04-14T12:00:00.000Z"),
    })
    expect(settingsPrefetchMock).not.toHaveBeenCalled()
  })

  test("syncLocal hydrates spotlight rules from remote appearance settings", async () => {
    const rule = createRule()
    settingsPrefetchMock.mockResolvedValue({
      code: 0,
      settings: {
        appearance: {
          spotlights: [rule],
          spotlightsUpdated: 1710000000100,
        },
      },
      updated: {
        appearance: "2026-04-14T12:00:00.000Z",
      },
    })

    await settingSyncQueue.syncLocal()

    expect(getSpotlightSettings()).toMatchObject({
      updated: 1710000000100,
      spotlights: [rule],
    })
  })

  test("Spotlight rules that the server never got stay when the appearance changes elsewhere", async () => {
    // Nothing is sent of what somebody has changed who has never signed in
    whoamiMock.mockReturnValue(null)
    clearAccountInSession()
    await settingSyncQueue.init()
    const rule = createRule()
    setSpotlightSetting("spotlights", [rule])
    whoamiMock.mockReturnValue({ id: "user-1" })
    startSessionCheck().confirm("user-1")

    await settingSyncQueue.applyRemoteChange(
      settingAction("appearance", {
        payload: { guessCodeLanguage: false },
        updatedAt: "2030-04-14T12:00:00.000Z",
      }),
    )
    expect(getUISettings().guessCodeLanguage).toBe(false)
    expect(getSpotlightSettings().spotlights).toEqual([rule])

    // Where somebody has deleted all of them, the list is there and empty
    await settingSyncQueue.applyRemoteChange(
      settingAction("appearance", {
        payload: { guessCodeLanguage: false, spotlights: [] },
        updatedAt: "2030-04-15T12:00:00.000Z",
      }),
    )
    expect(getSpotlightSettings().spotlights).toEqual([])
  })

  test("changing spotlight settings syncs them through the appearance tab", async () => {
    vi.useFakeTimers()

    const rule = createRule()
    settingsPrefetchMock.mockResolvedValue({
      code: 0,
      settings: {
        appearance: {
          uiFontFamily: "system-ui",
          spotlights: [],
        },
      },
      updated: {
        appearance: "2026-04-14T12:00:00.000Z",
      },
    })

    await settingSyncQueue.init()

    setSpotlightSetting("spotlights", [rule])

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(settingsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tab: "appearance",
        spotlights: [rule],
      }),
    )
  })

  test("settings sync to the account except the device-local ones", async () => {
    vi.useFakeTimers()

    await settingSyncQueue.init()

    setGeneralSetting("actionLanguage", "fr-FR")
    setGeneralSetting("language", "ja")
    setAISetting("personalizePrompt", "Call me Captain.")

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(settingsUpdateMock).toHaveBeenCalledTimes(2)
    expect(settingsUpdateMock).toHaveBeenCalledWith({ tab: "general", actionLanguage: "fr-FR" })
    expect(settingsUpdateMock).toHaveBeenCalledWith({
      tab: "ai",
      personalizePrompt: "Call me Captain.",
    })
  })

  test("a change made while a flush waits for the server is sent after it", async () => {
    vi.useFakeTimers()
    let resolveFirstUpdate!: (value: { code: number }) => void
    settingsUpdateMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstUpdate = resolve
        }),
    )

    await settingSyncQueue.init()

    setGeneralSetting("actionLanguage", "fr-FR")
    await vi.advanceTimersByTimeAsync(1000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(1)

    setAISetting("personalizePrompt", "Call me Captain.")
    resolveFirstUpdate({ code: 0 })
    await vi.advanceTimersByTimeAsync(1000)

    expect(settingsUpdateMock).toHaveBeenCalledTimes(2)
    expect(settingsUpdateMock).toHaveBeenLastCalledWith({
      tab: "ai",
      personalizePrompt: "Call me Captain.",
    })
    expect(settingSyncQueue.queue).toEqual([])
  })

  test("a change that failed to send is retried with back-off until it goes through", async () => {
    vi.useFakeTimers()
    settingsUpdateMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new FollowAPIError("unavailable", 503))
      .mockResolvedValue({ code: 0 })

    await settingSyncQueue.init()
    setGeneralSetting("actionLanguage", "fr-FR")

    await vi.advanceTimersByTimeAsync(1000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(1)
    expect(settingSyncQueue.queue).toHaveLength(1)

    // One second of back-off, then the flush delay
    await vi.advanceTimersByTimeAsync(2000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(2)
    expect(settingSyncQueue.queue).toHaveLength(1)

    // Two seconds of back-off, then the flush delay
    await vi.advanceTimersByTimeAsync(3000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(3)
    expect(settingsUpdateMock).toHaveBeenLastCalledWith({ tab: "general", actionLanguage: "fr-FR" })
    expect(settingSyncQueue.queue).toEqual([])

    await vi.advanceTimersByTimeAsync(120_000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(3)
  })

  test.each([
    ["the window gets the focus back", () => window.dispatchEvent(new Event("focus"))],
    ["the network comes back", () => window.dispatchEvent(new Event("online"))],
    ["the page becomes visible", () => document.dispatchEvent(new Event("visibilitychange"))],
  ])("a waiting change is sent at once when %s", async (_, comeBack) => {
    vi.useFakeTimers()
    settingsUpdateMock.mockRejectedValue(new TypeError("Failed to fetch"))

    await settingSyncQueue.init()
    setGeneralSetting("actionLanguage", "fr-FR")
    // Failures at 1, 3, 6 and 11 s: the next try is eight seconds of back-off away
    await vi.advanceTimersByTimeAsync(11_000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(4)

    settingsUpdateMock.mockResolvedValue({ code: 0 })
    comeBack()
    await vi.advanceTimersByTimeAsync(1000)

    expect(settingsUpdateMock).toHaveBeenCalledTimes(5)
    expect(settingSyncQueue.queue).toEqual([])
  })

  test("a change made while a retry is pending goes out with it", async () => {
    vi.useFakeTimers()
    settingsUpdateMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    settingsUpdateMock.mockResolvedValue({ code: 0 })

    await settingSyncQueue.init()
    setGeneralSetting("actionLanguage", "fr-FR")
    await vi.advanceTimersByTimeAsync(1000)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(1)

    setGeneralSetting("actionLanguage", "de-DE")
    await vi.advanceTimersByTimeAsync(500)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1500)
    expect(settingsUpdateMock).toHaveBeenCalledTimes(2)
    expect(settingsUpdateMock).toHaveBeenLastCalledWith({ tab: "general", actionLanguage: "de-DE" })
    expect(settingSyncQueue.queue).toEqual([])
  })

  test("changes left from the last session are sent after a restart", async () => {
    vi.useFakeTimers()
    localStorage.setItem(
      getStorageNS("setting_sync_queue"),
      JSON.stringify({
        ownerUserId: "user-1",
        queue: [{ tab: "general", payload: { actionLanguage: "de-DE" }, date: Date.now() }],
      }),
    )

    await settingSyncQueue.init()
    await vi.advanceTimersByTimeAsync(1000)

    expect(settingsUpdateMock).toHaveBeenCalledWith({ tab: "general", actionLanguage: "de-DE" })
    expect(settingSyncQueue.queue).toEqual([])
  })

  test("newer settings from the account replace the local ones except the device-local ones", () => {
    setGeneralSetting("actionLanguage", "ja")
    setGeneralSetting("language", "ja")
    setAISetting("personalizePrompt", "Keep answers short.")

    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: {
        general: { actionLanguage: "fr-FR", language: "en" },
        ai: { personalizePrompt: "Call me Captain." },
      },
      updated: {
        general: "2030-04-14T12:00:00.000Z",
        ai: "2030-04-14T12:00:00.000Z",
      },
    })

    expect(getGeneralSettings()).toMatchObject({ actionLanguage: "fr-FR", language: "ja" })
    expect(getAISettings().personalizePrompt).toBe("Call me Captain.")
  })

  test("once per account, settings changed on the device go up before the account's are taken", async () => {
    localStorage.clear()
    setGeneralSetting("actionLanguage", "zh-CN")
    setGeneralSetting("language", "ja")
    setAISetting("personalizePrompt", "Call me Captain.")
    vi.useFakeTimers()

    await settingSyncQueue.init()
    // The account still holds what the clients synced before 1.6.0.
    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: {
        general: { actionLanguage: "ja", unreadOnly: true },
        ai: { personalizePrompt: "Answer like a pirate." },
      },
      updated: {
        general: "2030-04-14T12:00:00.000Z",
        ai: "2030-04-14T12:00:00.000Z",
      },
    })

    // Only what was changed here keeps the account's out
    expect(getGeneralSettings()).toMatchObject({ actionLanguage: "zh-CN", unreadOnly: true })
    expect(getAISettings().personalizePrompt).toBe("Call me Captain.")

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(settingsUpdateMock).toHaveBeenCalledTimes(2)
    expect(settingsUpdateMock).toHaveBeenCalledWith({ tab: "general", actionLanguage: "zh-CN" })
    expect(settingsUpdateMock).toHaveBeenCalledWith({
      tab: "ai",
      personalizePrompt: "Call me Captain.",
    })

    // Once the upload is through, the settings left at their defaults take the account's.
    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: { general: { actionLanguage: "zh-CN", unreadOnly: true } },
      updated: { general: "2030-04-15T12:00:00.000Z" },
    })
    expect(getGeneralSettings()).toMatchObject({ actionLanguage: "zh-CN", unreadOnly: true })

    settingsUpdateMock.mockClear()
    await settingSyncQueue.init()
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()
    expect(settingsUpdateMock).not.toHaveBeenCalled()
  })

  test("a device left at its defaults sends nothing and takes the account's settings", async () => {
    localStorage.clear()
    vi.useFakeTimers()

    await settingSyncQueue.init()
    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: { general: { actionLanguage: "ja" } },
      updated: { general: "2030-04-14T12:00:00.000Z" },
    })

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(getGeneralSettings().actionLanguage).toBe("ja")
    expect(settingsUpdateMock).not.toHaveBeenCalled()
  })

  test("a fresh device takes the account's AI shortcuts instead of uploading the built-in ones", async () => {
    // Signing out clears the local settings and the once-per-account upload mark, and a new
    // browser starts without them too.
    localStorage.clear()
    const builtInShortcuts = addServerShortcuts()
    vi.useFakeTimers()

    await settingSyncQueue.init()
    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: { ai: { shortcuts: [customShortcut, ...builtInShortcuts] } },
      updated: { ai: "2030-04-14T12:00:00.000Z" },
    })

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(settingsUpdateMock).not.toHaveBeenCalled()
    expect(getAISettings().shortcuts).toEqual([customShortcut, ...builtInShortcuts])
  })

  test.each([
    ["a shortcut of its own", (shortcuts: AIShortcut[]) => [...shortcuts, customShortcut]],
    [
      "a built-in shortcut it turned off",
      (shortcuts: AIShortcut[]) =>
        shortcuts.map((shortcut) =>
          shortcut.id === "default-analyze" ? { ...shortcut, enabled: false } : shortcut,
        ),
    ],
  ])("once per account, a device with %s still uploads its AI shortcuts", async (_, change) => {
    localStorage.clear()
    const builtInShortcuts = addServerShortcuts()
    const localShortcuts = change(builtInShortcuts)
    setAISetting("shortcuts", localShortcuts)
    vi.useFakeTimers()

    await settingSyncQueue.init()
    settingSyncQueue.applyRemoteSettings({
      code: 0,
      settings: { ai: { shortcuts: builtInShortcuts } },
      updated: { ai: "2030-04-14T12:00:00.000Z" },
    })

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.resolve()

    expect(settingsUpdateMock).toHaveBeenCalledTimes(1)
    expect(settingsUpdateMock).toHaveBeenCalledWith({ tab: "ai", shortcuts: localShortcuts })
    expect(getAISettings().shortcuts).toEqual(localShortcuts)
  })

  test("replaceRemoteIfEmpty does not overwrite existing remote settings", async () => {
    settingsGetMock.mockResolvedValue({
      code: 0,
      settings: {
        general: {
          language: "ja",
        },
      },
      updated: {
        general: "2026-04-14T12:00:00.000Z",
      },
    })

    await settingSyncQueue.replaceRemoteIfEmpty()

    expect(settingsUpdateMock).not.toHaveBeenCalled()
  })

  describe("a change", () => {
    const QUEUE_KEY = getStorageNS("setting_sync_queue")
    const ANSWERED_KEY = getStorageNS("setting_sync_answered")
    const offline = new TypeError("Failed to fetch")
    const refused = new FollowAPIError("invalid", 400)
    const rules = [createRule(), { ...createRule(), id: "rule-2", pattern: "beta" }]

    /** The change log of the server, and how far the app is in it. */
    let log: SyncAction[] = []
    let cursor = 100
    const askLog = vi.fn<SyncAPI["delta"]>()
    const answerLog: SyncAPI["delta"] = async ({ lastSyncId }) => {
      const actions = log.filter(({ id }) => id > lastSyncId)
      const data = { actions, lastSyncId: actions.at(-1)?.id ?? lastSyncId, hasMore: false }
      return { code: 0, data: { ...data, reset: false } }
    }
    const row = (id: number, tab: string, payload: object): SyncAction => ({
      // Whatever the clocks say, the id tells which one is newer
      ...settingAction(tab, { payload, updatedAt: "2020-01-01T00:00:00.000Z" }),
      id,
    })
    /** Stands in for the sync engine. */
    const catchUp = async () => {
      for (const action of log.filter(({ id }) => id > cursor)) {
        await settingSyncQueue.applyRemoteChange(action)
        cursor = action.id
      }
      transactionQueue.markSynced(cursor)
      return true
    }
    /** Other devices change something, and the log brings it. */
    const bring = async (...rows: SyncAction[]) => {
      log.push(...rows)
      await catchUp()
    }
    const sent = () => settingsUpdateMock.mock.calls.map(([body]) => body as object)
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
    const restart = async () => {
      endApp()
      transactionQueue.clearInSession()
      transactionQueue.markSynced(cursor)
      await settingSyncQueue.init()
    }

    beforeEach(async () => {
      vi.useFakeTimers()
      log = []
      cursor = 100
      askLog.mockReset().mockImplementation(answerLog)
      syncApiContext.provide({ delta: askLog, state: vi.fn() })
      registerSyncEngine({
        catchUp,
        whenApplied: async () => {},
      } as unknown as SyncEngineHandle)
      settingsUpdateMock.mockReset().mockResolvedValue({ code: 0 })
      await restart()
      return () => {
        registerSyncEngine(null)
        transactionQueue.clearInSession()
      }
    })

    test("is sent after a crash, however often the app is started before", async () => {
      settingsUpdateMock.mockRejectedValue(offline)
      setGeneralSetting("unreadOnly", true)
      await restart()
      await restart()
      settingsUpdateMock.mockReset().mockResolvedValue({ code: 0 })
      await wait(5000)
      expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])

      await restart()
      await wait(5000)
      expect(sent()).toHaveLength(1)
      expect(localStorage.getItem(QUEUE_KEY)).toBeNull()
    })

    test("is all that is kept of the ones before it of the same setting", async () => {
      settingsUpdateMock.mockRejectedValue(offline)
      setGeneralSetting("dimRead", true)
      for (const pattern of ["b", "be", "beta"]) {
        setSpotlightSetting("spotlights", [{ ...createRule(), pattern }])
      }
      const { queue } = JSON.parse(localStorage.getItem(QUEUE_KEY)!)
      expect(queue.map(({ payload }: { payload: object }) => payload)).toEqual([
        { dimRead: true },
        { spotlights: [{ ...createRule(), pattern: "beta" }] },
      ])
    })

    test("is kept when it cannot be written down, and sent all the same", async () => {
      const failing = vi.spyOn(localStorage, "setItem").mockImplementation((key) => {
        if (key.startsWith(getStorageNS("setting_sync_"))) throw new Error("the quota is exceeded")
      })
      settingsUpdateMock.mockResolvedValue({ code: 0, lastSyncId: 102 })
      setGeneralSetting("unreadOnly", true)
      settingSyncQueue.enqueue("spotlight", { spotlights: rules })
      await wait(1500)
      failing.mockRestore()
      expect(sent()).toMatchObject([{ unreadOnly: true }, { spotlights: rules }])
      expect(settingSyncQueue.queue).toEqual([])

      // Nor is it undone by what is older
      await bring(row(101, "general", { unreadOnly: false }))
      expect(getGeneralSettings().unreadOnly).toBe(true)
    })

    test("of a version that gave them no id is only taken out if it was sent itself", async () => {
      const item = (tab: string, payload: object) => ({ tab, payload, date: 1 })
      const queue = [item("general", { unreadOnly: true }), item("ai", { personalizePrompt: "x" })]
      localStorage.setItem(QUEUE_KEY, JSON.stringify({ ownerUserId: "user-1", queue }))
      settingsUpdateMock.mockImplementation(async ({ tab }: { tab: string }) => {
        if (tab === "ai") throw offline
        return { code: 0 }
      })
      await restart()
      await wait(1500)
      expect(settingSyncQueue.queue).toMatchObject([{ tab: "ai" }])
    })

    test("is not looked up in the log of somebody else", async () => {
      settingsUpdateMock.mockRejectedValue(offline)
      setGeneralSetting("unreadOnly", true)
      await wait(90_000)
      askLog.mockClear()
      // The page does not know yet that another account has signed in elsewhere
      startSessionCheck().confirm("user-2")
      await bring(row(101, "general", { unreadOnly: true }))
      settingSyncQueue.resume()
      await wait(5000)
      expect(askLog).not.toHaveBeenCalled()
      expect(settingSyncQueue.queue).toHaveLength(1)
    })

    test("is looked up from its first try on if nobody knew the log when it was made", async () => {
      settingsUpdateMock.mockRejectedValue(offline)
      setGeneralSetting("unreadOnly", true)
      await wait(1500)
      const stored = JSON.parse(localStorage.getItem(QUEUE_KEY)!)
      stored.queue[0].madeAfter = 0
      localStorage.setItem(QUEUE_KEY, JSON.stringify(stored))
      await restart()
      await wait(5000)
      expect(askLog).toHaveBeenCalledWith(expect.objectContaining({ lastSyncId: 100 }))
    })

    test("is not mixed up with settings that were loaded for the account before", async () => {
      let answer!: (value: object) => void
      settingsPrefetchMock.mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
      )
      const loaded = settingSyncQueue.syncLocal({ rethrow: true })
      await wait(0)
      whoamiMock.mockReturnValue({ id: "user-2" })
      clearAccountInSession()
      startSessionCheck().confirm("user-2")
      answer({
        code: 0,
        settings: { general: { unreadOnly: true } },
        updated: { general: "2030-01-01T00:00:00.000Z" },
      })
      await expect(loaded).rejects.toThrow()
      expect(getGeneralSettings().unreadOnly).toBe(false)
    })

    describe("in several browser tabs", () => {
      const readStored = () =>
        JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "null") as {
          ownerUserId: string
          queue: { id: string; payload: object }[]
        } | null
      /** What another tab does with the changes that all of them store in one place. */
      const store = (change: (queue: { id: string; payload: object }[]) => object[]) => {
        const stored = readStored()!
        localStorage.setItem(QUEUE_KEY, JSON.stringify({ ...stored, queue: change(stored.queue) }))
      }
      const other = { id: "other", tab: "general", payload: { unreadOnly: false }, date: 1 }

      beforeEach(async () => {
        settingsUpdateMock.mockRejectedValue(offline)
        setGeneralSetting("unreadOnly", true)
        await wait(1500)
        settingsUpdateMock.mockReset().mockResolvedValue({ code: 0 })
      })

      test("is not sent any more once another tab has sent or replaced it", async () => {
        // This one was opened later, and has the first one as well
        await restart()
        store(() => [other])
        await wait(5000)
        expect(sent()).toEqual([{ tab: "general", unreadOnly: false }])
        expect(readStored()).toBeNull()

        settingsUpdateMock.mockClear()
        setGeneralSetting("dimRead", true)
        localStorage.removeItem(QUEUE_KEY)
        await wait(5000)
        expect(sent()).toEqual([])
        expect(settingSyncQueue.queue).toEqual([])
      })

      test("replaces an older one of the same setting there, and no other one", async () => {
        const unrelated = { ...other, id: "unrelated", payload: { dimRead: true } }
        store((queue) => [...queue, other, unrelated])
        setGeneralSetting("unreadOnly", true)
        const ids = readStored()!.queue.map(({ id }) => id)
        expect(ids).not.toContain("other")
        expect(ids).toContain("unrelated")
        await wait(5000)
        expect(sent()).toEqual([{ tab: "general", dimRead: true, unreadOnly: true }])
        expect(readStored()).toBeNull()
      })

      test("keeps when another tab has sent it first", async () => {
        await restart()
        const firstTry = { after: 100 }
        store((queue) => queue.map((item) => ({ ...item, firstTry })))
        log.push(
          row(101, "general", { unreadOnly: true }),
          row(102, "general", { unreadOnly: false }),
        )
        await wait(5000)
        expect(sent()).toEqual([])
        expect(getGeneralSettings().unreadOnly).toBe(false)
      })
    })

    test("of another account is not sent for the one that is signed in now", async () => {
      settingsUpdateMock.mockRejectedValue(offline)
      setGeneralSetting("unreadOnly", true)
      whoamiMock.mockReturnValue({ id: "user-2" })
      localStorage.setItem(getStorageNS("setting_sync_local_first_user-2"), "1")
      clearAccountInSession()
      startSessionCheck().confirm("user-2")
      await restart()
      await wait(5000)
      expect(sent()).toEqual([])
      expect(settingSyncQueue.queue).toEqual([])
    })

    test("is sent with what it changes alone, as the rest may be newer on the server", async () => {
      setGeneralSetting("unreadOnly", true)
      setSpotlightSetting("spotlights", rules)
      await wait(5000)
      expect(sent()).toEqual([
        { tab: "general", unreadOnly: true },
        { tab: "appearance", spotlights: rules, spotlightsUpdated: expect.any(Number) },
      ])
      expect(settingsPrefetchMock).not.toHaveBeenCalled()
    })

    test("waits until it is known whose session it is when the server refuses that", async () => {
      settingsUpdateMock.mockRejectedValue(new FollowAPIError("Unauthorized", 401))
      setGeneralSetting("unreadOnly", true)
      await wait(5000)
      expect(settingSyncQueue.queue).toHaveLength(1)

      settingsUpdateMock.mockReset().mockResolvedValue({ code: 0 })
      invalidateSessionUser()
      startSessionCheck().confirm(null)
      await wait(5000)
      expect(sent()).toEqual([])
      startSessionCheck().confirm("user-1")
      await wait(5000)
      expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
    })

    test("that is refused stays here, is not sent again and holds nothing up", async () => {
      settingsUpdateMock.mockImplementation(async (body: object) => {
        if ("actionLanguage" in body) throw refused
        return { code: 0 }
      })
      setGeneralSetting("actionLanguage", "xx")
      setGeneralSetting("unreadOnly", true)
      await wait(120_000)
      expect(sent()).toEqual([
        { tab: "general", actionLanguage: "xx", unreadOnly: true },
        { tab: "general", actionLanguage: "xx" },
        { tab: "general", unreadOnly: true },
      ])
      expect(getGeneralSettings()).toMatchObject({ actionLanguage: "xx", unreadOnly: true })

      await bring(row(101, "general", { dimRead: true }))
      expect(getGeneralSettings()).toMatchObject({ actionLanguage: "xx", dimRead: true })
    })

    test("that is refused gives way to what others have set since", async () => {
      let refuse!: (error: unknown) => void
      settingsUpdateMock.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)))
      setGeneralSetting("actionLanguage", "xx")
      await wait(1500)
      await bring(row(101, "general", { actionLanguage: "ja" }))
      expect(getGeneralSettings().actionLanguage).toBe("xx")
      refuse(refused)
      await wait(1500)
      expect(getGeneralSettings().actionLanguage).toBe("ja")
    })

    test("that is refused gives way as well to what came while it was not sent yet", async () => {
      settingsUpdateMock.mockRejectedValue(refused)
      setGeneralSetting("actionLanguage", "xx")
      await bring(row(101, "general", { actionLanguage: "ja" }))
      expect(getGeneralSettings().actionLanguage).toBe("xx")
      await wait(1500)
      expect(getGeneralSettings().actionLanguage).toBe("ja")
    })

    test("that is refused does not give way to what was set before it", async () => {
      await bring(row(101, "general", { actionLanguage: "ja" }))
      settingsUpdateMock.mockRejectedValue(refused)
      setGeneralSetting("actionLanguage", "xx")
      await wait(1500)
      expect(getGeneralSettings().actionLanguage).toBe("xx")
    })

    describe("and those of other devices", () => {
      test("count by their place in the log, however fast the clock of this one is", async () => {
        settingsUpdateMock.mockResolvedValue({ code: 0, lastSyncId: 101 })
        setGeneralSetting("unreadOnly", true)
        await wait(5000)
        await bring(
          row(101, "general", { unreadOnly: true }),
          row(102, "general", { unreadOnly: false }),
        )
        expect(getGeneralSettings().unreadOnly).toBe(false)
      })

      test("arrive although a setting of the device was changed after them", async () => {
        setGeneralSetting("language", "ja")
        await bring(row(101, "general", { unreadOnly: true }))
        expect(getGeneralSettings()).toMatchObject({ language: "ja", unreadOnly: true })
      })

      test("wait for an own change of the same setting, and only for that", async () => {
        settingsUpdateMock.mockRejectedValue(offline)
        setGeneralSetting("unreadOnly", true)
        await bring(row(101, "general", { unreadOnly: false, dimRead: true }))
        expect(getGeneralSettings()).toMatchObject({ unreadOnly: true, dimRead: true })
      })

      test("count when the log brought them before the answer to an older own change", async () => {
        let answer!: (value: object) => void
        settingsUpdateMock.mockImplementationOnce(
          () => new Promise((resolve) => (answer = resolve)),
        )
        setGeneralSetting("unreadOnly", true)
        await wait(1500)
        await bring(
          row(101, "general", { unreadOnly: true }),
          row(102, "general", { unreadOnly: false }),
        )
        expect(getGeneralSettings().unreadOnly).toBe(true)
        answer({ code: 0, lastSyncId: 101 })
        await wait(100)
        expect(getGeneralSettings().unreadOnly).toBe(false)
      })

      test.each([
        { name: "", again: async () => {} },
        { name: " after a restart", again: restart },
      ])("do not undo it$name when they are older", async ({ again }) => {
        settingsUpdateMock.mockResolvedValue({ code: 0, lastSyncId: 102 })
        setGeneralSetting("unreadOnly", true)
        setSpotlightSetting("spotlights", rules)
        await wait(5000)
        await again()

        await bring(row(101, "general", { unreadOnly: false, dimRead: true }), {
          ...row(101, "appearance", { spotlights: rules.slice(0, 1) }),
        })
        expect(getGeneralSettings()).toMatchObject({ unreadOnly: true, dimRead: true })
        await settingSyncQueue.applyRemoteChange(
          row(101, "appearance", { spotlights: rules.slice(0, 1) }),
        )
        expect(getSpotlightSettings().spotlights).toEqual(rules)

        await bring(
          row(102, "general", { unreadOnly: true }),
          row(103, "appearance", { spotlights: [] }),
        )
        expect(getSpotlightSettings().spotlights).toEqual([])
        expect(localStorage.getItem(ANSWERED_KEY)).toBeNull()
      })

      test("do not undo it either when all settings are loaded that are from before it", async () => {
        settingsUpdateMock.mockResolvedValue({ code: 0, lastSyncId: 102 })
        let answer!: (value: object) => void
        settingsPrefetchMock.mockImplementationOnce(
          () => new Promise((resolve) => (answer = resolve)),
        )
        const loaded = settingSyncQueue.syncLocal()
        setGeneralSetting("unreadOnly", true)
        await wait(5000)
        answer({
          code: 0,
          settings: { general: { unreadOnly: false, dimRead: true } },
          updated: { general: "2030-01-01T00:00:00.000Z" },
        })
        await wait(100)
        await loaded
        expect(getGeneralSettings()).toMatchObject({ unreadOnly: true, dimRead: true })
      })
    })

    describe("whose answer was lost", () => {
      const lose = async (make: () => void, ...rows: SyncAction[]) => {
        settingsUpdateMock.mockRejectedValue(offline)
        make()
        await wait(1500)
        expect(sent()).toHaveLength(1)
        log.push(...rows)
        settingsUpdateMock.mockReset().mockResolvedValue({ code: 0, lastSyncId: 200 })
      }

      test("does not undo what others have set since", async () => {
        await lose(
          () => setGeneralSetting("unreadOnly", true),
          row(101, "general", { unreadOnly: true }),
          row(102, "general", { unreadOnly: false, dimRead: true }),
        )
        await restart()
        await wait(5000)
        expect(sent()).toEqual([])
        expect(getGeneralSettings()).toMatchObject({ unreadOnly: false, dimRead: true })
        expect(localStorage.getItem(QUEUE_KEY)).toBeNull()
      })

      test("does not bring back Spotlight rules that others have deleted since", async () => {
        await lose(
          () => setSpotlightSetting("spotlights", rules),
          row(101, "appearance", { spotlights: rules }),
          row(102, "appearance", { spotlights: rules.slice(1) }),
        )
        await restart()
        await wait(5000)
        expect(sent()).toEqual([])
        expect(getSpotlightSettings().spotlights).toEqual(rules.slice(1))
      })

      test.each([
        {
          name: "has signed in",
          confirm: () => {
            whoamiMock.mockReturnValue({ id: "user-2" })
            clearAccountInSession()
            startSessionCheck().confirm("user-2")
          },
        },
        {
          name: "is signed in, which the page has only just learned",
          confirm: () => {
            invalidateSessionUser()
            startSessionCheck().confirm("user-2")
          },
        },
      ])("is not sent for somebody who $name while the log was asked", async ({ confirm }) => {
        await lose(() => setGeneralSetting("unreadOnly", true))
        askLog.mockImplementation(async (query) => {
          confirm()
          return answerLog(query)
        })
        await restart()
        await wait(10_000)
        expect(askLog).toHaveBeenCalled()
        expect(sent()).toEqual([])
      })

      test("is sent again if the log has another value of the same setting", async () => {
        await lose(
          () => setGeneralSetting("unreadOnly", true),
          row(101, "general", { unreadOnly: false }),
        )
        await restart()
        await wait(5000)
        expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
      })

      test("is sent again as far as the log does not have it", async () => {
        await lose(
          () => settingSyncQueue.enqueue("general", { unreadOnly: true, dimRead: true }),
          row(101, "general", { unreadOnly: true }),
        )
        await restart()
        await wait(5000)
        expect(sent()).toEqual([{ tab: "general", dimRead: true }])
      })

      test("is sent again if nobody can tell, as with a tab that is logged without its content", async () => {
        await lose(() => setAISetting("personalizePrompt", "Call me Captain."), {
          ...settingAction("ai", { updatedAt: "2030-01-01T00:00:00.000Z" }),
          id: 101,
        })
        await restart()
        await wait(5000)
        expect(sent()).toEqual([{ tab: "ai", personalizePrompt: "Call me Captain." }])
      })

      test("waits as long as the log does not answer", async () => {
        await lose(() => setGeneralSetting("unreadOnly", true))
        askLog.mockRejectedValue(new FollowAPIError("Internal error", 500))
        await restart()
        await wait(300_000)
        expect(sent()).toEqual([])
        askLog.mockReset().mockImplementation(answerLog)
        await wait(65_000)
        expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
      })
    })
  })
})
