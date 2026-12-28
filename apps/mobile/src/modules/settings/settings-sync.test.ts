import type { SpotlightRule } from "@follow/shared/spotlight"
import type { SyncAction, SyncAPI } from "@follow/store/sync/types"
import { FollowAPIError } from "@follow-app/client-sdk"
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

/**
 * The settings with the queue that syncs them, on a phone whose storage outlives the app. Only
 * the requests, the storage and what the phone itself says are stand-ins.
 */

const { requests, storage, database } = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("__DEV__", false)
  // Changes are announced on the window, which React Native has as well
  vi.stubGlobal("window", new EventTarget())
  return {
    requests: { get: vi.fn(), update: vi.fn() },
    storage: new Map<string, string>(),
    /** What the database has besides the data of the account. Signing out empties it. */
    database: new Map<string, string>(),
  }
})

vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => storage.get(key) ?? null,
    setItemSync: (key: string, value: string) => void storage.set(key, value),
    removeItemSync: (key: string) => storage.delete(key),
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void storage.set(key, value),
    removeItem: async (key: string) => storage.delete(key),
    getAllKeysSync: () => [...storage.keys()],
  },
}))
vi.mock("@/src/lib/i18n", () => ({ getDeviceLanguage: () => "en" }))
// It reads the browser's window at import
vi.mock("@follow/hooks", () => ({}))
vi.mock("@/src/lib/api-client", () => ({ followClient: { api: { settings: requests } } }))
vi.mock("@follow/tracker", () => ({
  tracker: { manager: { captureException: vi.fn() } },
}))
vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: {
    get: async (key: string) => database.get(key) ?? null,
    set: async (key: string, value: string) => void database.set(key, value),
    delete: async (key: string) => void database.delete(key),
  },
}))

const load = async () => {
  const [
    { settingSyncQueue },
    general,
    ui,
    spotlight,
    { useUserStore },
    account,
    syncStatus,
    { transactionQueue },
    { syncApiContext },
  ] = await Promise.all([
    import("./sync-queue"),
    import("@/src/atoms/settings/general"),
    import("@/src/atoms/settings/ui"),
    import("@/src/atoms/settings/spotlight"),
    import("@follow/store/user/store"),
    import("@follow/store/sync/account"),
    import("@follow/store/sync/sync-status"),
    import("@follow/store/sync/transaction-queue"),
    import("@follow/store/context"),
  ])
  return {
    settingSyncQueue,
    general,
    ui,
    spotlight,
    useUserStore,
    account,
    syncStatus,
    transactionQueue,
    syncApiContext,
  }
}

let app: Awaited<ReturnType<typeof load>>

/** The session endpoint says whose session it is, as it does after signing in and at launch. */
const signIn = (userId: string | null) => {
  app.account.invalidateSessionUser()
  app.useUserStore.setState({ whoami: userId ? ({ id: userId } as never) : null })
  app.account.startSessionCheck().confirm(userId)
}

/** The change log of the server, and how far the app is in it. */
let serverLog: SyncAction[] = []
let cursor = 0
const askLog = vi.fn<SyncAPI["delta"]>()
const answerLog: SyncAPI["delta"] = async ({ lastSyncId }) => {
  const actions = serverLog.filter(({ id }) => id > lastSyncId)
  const data = { actions, lastSyncId: actions.at(-1)?.id ?? lastSyncId, hasMore: false }
  return { code: 0, data: { ...data, reset: false } }
}
/** Stands in for the sync engine. */
const catchUp = async () => {
  for (const action of serverLog.filter(({ id }) => id > cursor)) {
    await app.settingSyncQueue.applyRemoteChange(action)
    cursor = action.id
  }
  app.transactionQueue.markSynced(cursor)
  return true
}

interface Launch {
  /** The session endpoint can answer before the database was read */
  first?: () => void
  /** The sync engine runs before the queue is started, and can have an answer by then */
  before?: () => Promise<unknown>
  /** As the queue starts */
  meanwhile?: () => void
}

/** Ends the app without a warning and starts it again. */
const launch = async (userId: string | null, { first, before, meanwhile }: Launch = {}) => {
  // What is still waiting belongs to the app that ended
  vi.clearAllTimers()
  app?.settingSyncQueue.teardown()
  vi.resetModules()
  app = await load()
  app.syncApiContext.provide({ delta: askLog, state: vi.fn() })
  app.syncStatus.registerSyncEngine({
    catchUp,
    whenApplied: async () => {},
    reloadModel: async () => {},
  } as never)
  app.syncStatus.setSyncEngineActive(true)
  app.transactionQueue.markSynced(cursor)
  app.ui.initializeDefaultUISettings()
  app.general.initializeDefaultGeneralSettings()
  app.spotlight.initializeDefaultSpotlightSettings()
  if (userId) app.useUserStore.setState({ whoami: { id: userId } as never })
  first?.()
  await app.account.loadLocalDataOwner(userId)
  await before?.()
  const started = app.settingSyncQueue.init()
  meanwhile?.()
  await started
  if (userId) signIn(userId)
}

/** Signing out empties the database and starts the app anew. */
const signOut = () => {
  database.clear()
  return launch(null)
}

/** What the server has from now on, for whoever asks. */
const answerWith = (settings: Record<string, object>, updated = "2026-12-27T00:00:00.000Z") =>
  requests.get.mockReset().mockResolvedValue({
    code: 0,
    settings,
    updated: Object.fromEntries(Object.keys(settings).map((tab) => [tab, updated])),
  })

/** What the sync engine does for an account that is new on the device: it loads the settings. */
const loadFromServer = (settings: Record<string, object>) => {
  answerWith(settings)
  return app.settingSyncQueue.syncLocal()
}

/** A row of the change log: the tab as the server has it since then, by the server's clock. */
const createRow = (
  id: number,
  tab: string,
  payload: Record<string, unknown>,
  updatedAt = "2026-12-26T12:00:00.000Z",
): SyncAction => ({
  id,
  model: "setting",
  modelId: tab,
  action: "U",
  data: { payload, updatedAt },
  createdAt: updatedAt,
})
const log = (...row: Parameters<typeof createRow>) =>
  app.settingSyncQueue.applyRemoteChange(createRow(...row))

const rule = {
  id: "rule-1",
  enabled: true,
  pattern: "Folo",
  patternType: "keyword",
  caseSensitive: false,
  color: "#FDE68A",
} as const

const sent = () => requests.update.mock.calls.map(([body]) => body as Record<string, unknown>)

// Every start of the app loads its modules again, which takes long on a busy machine
vi.setConfig({ testTimeout: 60_000 })
beforeAll(async () => {
  await load()
}, 60_000)

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:00.000Z") })
  storage.clear()
  database.clear()
  requests.get.mockReset().mockResolvedValue({ code: 0, settings: {}, updated: {} })
  requests.update.mockReset().mockResolvedValue({ code: 0 })
  serverLog = []
  cursor = 100
  askLog.mockReset().mockImplementation(answerLog)
  return () => {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})

describe("a change that was not sent yet", () => {
  it("is sent later, however often the app is ended before", async () => {
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(3000)
    // Ended again before it could send anything
    await launch("me")
    await launch("me")
    expect(app.general.getGeneralSettings().unreadOnly).toBe(true)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    app.settingSyncQueue.resume()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])

    await launch("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toHaveLength(1)
  })

  it("is not sent again after a restart once it was answered, whatever else is on its way", async () => {
    await launch("me")
    requests.update.mockImplementation(({ tab }: { tab: string }) =>
      tab === "general" ? Promise.resolve({ code: 0 }) : new Promise(() => {}),
    )
    app.general.setGeneralSetting("unreadOnly", true)
    app.ui.setUISetting("colorScheme", "dark")
    await vi.advanceTimersByTimeAsync(3000)
    expect(sent()).toHaveLength(2)

    // Another device may have changed it since
    requests.update.mockReset().mockResolvedValue({ code: 0 })
    await launch("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "appearance", colorScheme: "dark" }])
  })

  it("is sent together with one that is made while the app starts", async () => {
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(3000)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    await launch("me", { meanwhile: () => app.general.setGeneralSetting("dimRead", true) })
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true, dimRead: true }])
  })

  it("is sent as well when the change log is faster than the start of the app", async () => {
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(3000)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    await launch("me", {
      before: () => log(101, "general", { unreadOnly: false, dimRead: true }),
    })
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
    expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: true, dimRead: true })
  })

  it("is all that is kept of the ones before it of the same setting", async () => {
    // Every letter of a rule changes the whole list, also while nobody is signed in
    await launch(null)
    app.general.setGeneralSetting("dimRead", true)
    for (const pattern of ["b", "ba", "bakery"]) {
      app.spotlight.setSpotlightSetting("spotlights", [{ ...rule, pattern }])
    }
    app.general.setGeneralSetting("unreadOnly", true)
    app.general.setGeneralSetting("unreadOnly", false)

    const { queue } = JSON.parse(storage.get("setting_sync_queue")!)
    expect(queue.map(({ payload }: { payload: object }) => payload)).toEqual([
      { dimRead: true },
      { spotlights: [{ ...rule, pattern: "bakery" }] },
      { unreadOnly: false },
    ])
  })

  it("is sent as well when it is made while the one before it is on its way", async () => {
    await launch("me")
    const answers: ((value: object) => void)[] = []
    requests.update.mockImplementation(() => new Promise((resolve) => answers.push(resolve)))
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(1500)
    app.general.setGeneralSetting("unreadOnly", false)
    answers[0]!({ code: 0, lastSyncId: 101 })
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([
      { tab: "general", unreadOnly: true },
      { tab: "general", unreadOnly: false },
    ])
    expect(app.general.getGeneralSettings().unreadOnly).toBe(false)
  })

  it("is sent once also when nothing can be written down any more", async () => {
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    app.ui.setUISetting("colorScheme", "dark")
    const failing = vi.spyOn(storage, "set").mockImplementation(() => {
      throw new Error("database or disk is full")
    })
    onTestFinished(() => failing.mockRestore())
    requests.update.mockImplementation(async ({ tab }: { tab: string }) => {
      if (tab === "appearance") throw new Error("fetch failed: offline")
      return { code: 0, lastSyncId: 102 }
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent().filter(({ tab }) => tab === "general")).toHaveLength(1)
    expect(app.settingSyncQueue.queue).toMatchObject([{ tab: "appearance" }])

    failing.mockRestore()
    // Nor is it undone by what is older
    await log(101, "general", { unreadOnly: false })
    expect(app.general.getGeneralSettings().unreadOnly).toBe(true)
    requests.update.mockReset().mockResolvedValue({ code: 0, lastSyncId: 103 })
    app.settingSyncQueue.resume()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "appearance", colorScheme: "dark" }])
    expect(storage.has("setting_sync_queue")).toBe(false)
  })

  it("does not get in the way when it cannot be read", async () => {
    storage.set("setting_sync_queue", "{")
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })
})

describe("a refused session", () => {
  const unauthorized = () => new FollowAPIError("Unauthorized", 401)

  it("keeps a change until it is known whose session it is", async () => {
    await launch("me")
    requests.update.mockRejectedValueOnce(unauthorized())
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(60_000)
    // Asking again and again would not help
    expect(sent()).toHaveLength(1)

    // The app asks whose session it is after such an answer. It is still this account's
    signIn("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([
      { tab: "general", unreadOnly: true },
      { tab: "general", unreadOnly: true },
    ])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent()).toHaveLength(2)
  })

  it("keeps a change that was refused while another one is still on its way", async () => {
    await launch("me")
    let answer: (value: object) => void = () => {}
    requests.update.mockImplementation(({ tab }: { tab: string }) =>
      tab === "general"
        ? Promise.reject(unauthorized())
        : new Promise((resolve) => {
            answer = resolve
          }),
    )
    app.general.setGeneralSetting("unreadOnly", true)
    app.ui.setUISetting("colorScheme", "dark")
    await vi.advanceTimersByTimeAsync(5000)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    signIn("me")
    await vi.advanceTimersByTimeAsync(5000)
    answer({ code: 0 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })

  it("keeps a change until the account signs in again", async () => {
    await launch("me")
    requests.update.mockRejectedValue(unauthorized())
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)
    signIn(null)
    await vi.advanceTimersByTimeAsync(5000)
    await launch(null)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    signIn("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })

  it("does not count as having loaded the settings of an account that is not signed in any more", async () => {
    const load = () => app.settingSyncQueue.syncLocal({ rethrow: true })
    await launch("me")
    let answer: (value: object) => void = () => {}
    requests.get.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    const loaded = load()
    signIn("other")
    answer({ code: 0, settings: {}, updated: {} })
    await expect(loaded).rejects.toThrow()

    signIn(null)
    await expect(load()).rejects.toThrow()
  })

  it("keeps a change when the settings cannot be loaded, which counts as not loaded", async () => {
    await launch("me")
    requests.update.mockRejectedValue(unauthorized())
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)

    requests.get.mockRejectedValue(unauthorized())
    await expect(app.settingSyncQueue.syncLocal({ rethrow: true })).rejects.toThrow()
    await app.settingSyncQueue.syncLocal()
    expect(app.settingSyncQueue.queue).toHaveLength(1)
  })
})

describe("a change that the server refuses", () => {
  const refused = () => new FollowAPIError("No", 422, "3")

  it("stays here, is not sent again and holds nothing up", async () => {
    await launch("me")
    requests.update.mockRejectedValue(refused())
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sent()).toHaveLength(1)
    expect(app.general.getGeneralSettings().unreadOnly).toBe(true)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    app.general.setGeneralSetting("dimRead", true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "general", dimRead: true }])
  })

  it("does not take the others along that were sent with it", async () => {
    await launch("me")
    requests.update.mockImplementation(async (body: Record<string, unknown>) => {
      if ("actionLanguage" in body) throw refused()
      return { code: 0 }
    })
    app.general.setGeneralSetting("unreadOnly", true)
    app.general.setGeneralSetting("actionLanguage", "")
    app.general.setGeneralSetting("dimRead", true)
    await vi.advanceTimersByTimeAsync(120_000)

    expect(sent()).toEqual([
      { tab: "general", unreadOnly: true, actionLanguage: "", dimRead: true },
      { tab: "general", unreadOnly: true },
      { tab: "general", actionLanguage: "" },
      { tab: "general", dimRead: true },
    ])
  })
})

describe("a change that the server refuses after another device has changed the same", () => {
  const general = () => app.general.getGeneralSettings()
  const refused = new FollowAPIError("invalid", 400)

  it("gives way to that, and what nobody else has set stays", async () => {
    await launch("me")
    let refuse!: (error: unknown) => void
    requests.update.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)))
    app.general.setGeneralSetting("unreadOnly", true)
    app.general.setGeneralSetting("dimRead", true)
    await vi.advanceTimersByTimeAsync(1500)
    await log(101, "general", { unreadOnly: false })
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })

    requests.update.mockRejectedValue(refused)
    refuse(refused)
    await vi.advanceTimersByTimeAsync(5000)
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
    await launch("me")
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
  })

  it("does so as well if the app was started again in between", async () => {
    await launch("me")
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(1500)
    serverLog = [createRow(101, "general", { unreadOnly: false, dimRead: true })]
    await catchUp()
    requests.update.mockRejectedValue(refused)
    await launch("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
  })

  it("gives way as well to what came while it was not sent yet", async () => {
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    serverLog = [createRow(101, "general", { unreadOnly: false, dimRead: true })]
    await catchUp()
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })
    requests.update.mockRejectedValue(refused)
    await vi.advanceTimersByTimeAsync(5000)
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
  })

  it("does so also if the app was ended before it was sent once more", async () => {
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    serverLog = [createRow(101, "general", { unreadOnly: false })]
    await catchUp()
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    await vi.advanceTimersByTimeAsync(1500)
    requests.update.mockRejectedValue(refused)
    await launch("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(general().unreadOnly).toBe(false)
  })

  it("does not give way to what was set before it", async () => {
    await launch("me")
    await log(101, "general", { unreadOnly: false })
    app.transactionQueue.markSynced(101)
    requests.update.mockRejectedValue(refused)
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(general().unreadOnly).toBe(true)
  })
})

describe("changes from other devices", () => {
  const answered = (lastSyncId: number) => ({ code: 0, lastSyncId })
  const general = () => app.general.getGeneralSettings()

  it("count as newer by their place in the log, however fast the clock of this one is", async () => {
    await launch("me")
    requests.update.mockResolvedValue(answered(101))
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)

    await log(101, "general", { unreadOnly: true })
    expect(general().unreadOnly).toBe(true)
    await log(102, "general", { unreadOnly: false })
    expect(general().unreadOnly).toBe(false)
  })

  it("arrive although a setting of the device was changed after them", async () => {
    await launch("me")
    app.general.setGeneralSetting("language", "ja")
    await log(101, "general", { unreadOnly: true })

    expect(general()).toMatchObject({ language: "ja", unreadOnly: true })
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([])
  })

  it("wait for an own change of the same setting, and only for that", async () => {
    await launch("me")
    let answer: (value: object) => void = () => {}
    requests.update.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    app.general.setGeneralSetting("unreadOnly", true)
    // Not sent yet, then on its way, then answered with an id that the log has not reached
    await log(101, "general", { unreadOnly: false, dimRead: true })
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })
    await vi.advanceTimersByTimeAsync(5000)
    await log(102, "general", { unreadOnly: false, dimRead: false })
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: false })
    answer(answered(104))
    await vi.advanceTimersByTimeAsync(0)
    await log(103, "general", { unreadOnly: false, dimRead: true })
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })

    await log(104, "general", { unreadOnly: true, dimRead: true })
    await log(105, "general", { unreadOnly: false, dimRead: true })
    expect(general().unreadOnly).toBe(false)
  })

  it("count when the log brought them before the answer to an older own change", async () => {
    await launch("me")
    let answer: (value: object) => void = () => {}
    requests.update.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)
    await log(101, "general", { unreadOnly: true })
    await log(102, "general", { unreadOnly: false })
    expect(general().unreadOnly).toBe(true)

    answer(answered(101))
    await vi.advanceTimersByTimeAsync(0)
    expect(general().unreadOnly).toBe(false)
  })

  it("are not undone by a change of another setting of the same tab", async () => {
    await launch("me")
    app.ui.setUISetting("colorScheme", "dark")
    await vi.advanceTimersByTimeAsync(5000)

    // Not the tab as this device knows it, with keys that others may have changed since
    expect(sent()).toEqual([{ tab: "appearance", colorScheme: "dark" }])
    expect(requests.get).not.toHaveBeenCalled()
  })

  it("are not undone by settings that took longer to load", async () => {
    await launch("me")
    let answer!: (value: object) => void
    requests.get.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const loaded = app.settingSyncQueue.syncLocal()
    await log(101, "general", { unreadOnly: true })
    answer({
      code: 0,
      settings: { general: { unreadOnly: false }, appearance: { colorScheme: "dark" } },
      updated: { general: "2026-12-26T11:59:59.000Z", appearance: "2026-12-26T11:59:59.000Z" },
    })
    await loaded
    expect(general().unreadOnly).toBe(true)
    expect(app.ui.getUISettings().colorScheme).toBe("dark")

    // Those that are as new as the last row are as good
    answerWith({ general: { unreadOnly: true, dimRead: true } }, "2026-12-26T12:00:00.000Z")
    await app.settingSyncQueue.syncLocal()
    expect(general().dimRead).toBe(true)
  })

  it("bring Spotlight rules, and leave them alone when they say nothing of them", async () => {
    await launch("me")
    await loadFromServer({})
    const rules = () => app.spotlight.getSpotlightSettings().spotlights
    app.spotlight.setSpotlightSetting("spotlights", [rule])
    const changedAt = Date.now()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([
      { tab: "appearance", spotlights: [rule], spotlightsUpdated: changedAt },
    ])

    await log(101, "appearance", { colorScheme: "dark" })
    expect(rules()).toEqual([rule])
    expect(app.ui.getUISettings().colorScheme).toBe("dark")
    await log(102, "appearance", { spotlights: [{ ...rule, enabled: false }] })
    expect(rules()).toEqual([{ ...rule, enabled: false }])
  })
})

describe("a change that the server has and the log did not bring yet", () => {
  const ANSWERED_KEY = "setting_sync_answered"
  const general = () => app.general.getGeneralSettings()
  const rules = () => app.spotlight.getSpotlightSettings().spotlights
  const otherRule = { ...rule, id: "rule-2", pattern: "RSS" }

  /** Changes a setting and gets the answer that the log has it at this place. */
  const change = async (
    key: "unreadOnly" | "dimRead",
    value: boolean,
    { lastSyncId }: { lastSyncId: number },
  ) => {
    requests.update.mockResolvedValue({ code: 0, lastSyncId })
    app.general.setGeneralSetting(key, value)
    await vi.advanceTimersByTimeAsync(5000)
  }

  it("is not undone by an older row after a restart, and waits for no newer one", async () => {
    await launch("me")
    await change("unreadOnly", true, { lastSyncId: 102 })
    await launch("me")

    await log(101, "general", { unreadOnly: false, dimRead: true })
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })
    await log(102, "general", { unreadOnly: true, dimRead: true })
    await log(103, "general", { unreadOnly: false, dimRead: true })
    expect(general().unreadOnly).toBe(false)
  })

  it("keeps a Spotlight rule on all devices when another one is changed right after a restart", async () => {
    await launch("me")
    await loadFromServer({ appearance: { spotlights: [rule] } })
    requests.update.mockResolvedValue({ code: 0, lastSyncId: 102 })
    app.spotlight.setSpotlightSetting("spotlights", [rule, otherRule])
    await vi.advanceTimersByTimeAsync(5000)
    await launch("me")

    await log(101, "appearance", { spotlights: [rule] })
    expect(rules()).toEqual([rule, otherRule])
    app.spotlight.setSpotlightSetting("spotlights", [
      { ...rule, enabled: false },
      ...rules().slice(1),
    ])
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent().at(-1)).toMatchObject({ spotlights: [{ ...rule, enabled: false }, otherRule] })
  })

  it("covers nothing any more once a newer row came, however often the app is started", async () => {
    await launch("me")
    await change("unreadOnly", true, { lastSyncId: 102 })
    await change("dimRead", true, { lastSyncId: 104 })
    await launch("me")
    // The server puts changes together, so this row has the first one as well
    await log(103, "general", { unreadOnly: false, dimRead: false })
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })

    await launch("me")
    await log(104, "general", { unreadOnly: false, dimRead: true })
    expect(storage.has(ANSWERED_KEY)).toBe(false)
  })

  it("covers nothing any more once all settings were loaded", async () => {
    await launch("me")
    await change("unreadOnly", true, { lastSyncId: 102 })
    await launch("me")
    await loadFromServer({ general: { unreadOnly: false } })

    expect(general().unreadOnly).toBe(false)
    expect(storage.has(ANSWERED_KEY)).toBe(false)
  })

  it("still covers older rows when the settings could not be loaded", async () => {
    await launch("me")
    await change("unreadOnly", true, { lastSyncId: 102 })
    await launch("me")
    requests.get.mockRejectedValue(new Error("fetch failed: offline"))
    await app.settingSyncQueue.syncLocal()
    await launch("me")

    await log(101, "general", { unreadOnly: false })
    expect(general().unreadOnly).toBe(true)
  })

  it("counts as not there when it cannot be read", async () => {
    for (const stored of ["{", "null", "[]", '{"ownerUserId":"me"}']) {
      storage.set(ANSWERED_KEY, stored)
      await launch("me")
      await log(101, "general", { unreadOnly: true })
      expect(general().unreadOnly).toBe(true)
      app.general.setGeneralSetting("unreadOnly", false)
      await vi.advanceTimersByTimeAsync(5000)
    }
    expect(sent()).toHaveLength(4)
  })

  it("is sent once and holds nothing up when it cannot be written down", async () => {
    await launch("me")
    const write = storage.set.bind(storage)
    const failing = vi.spyOn(storage, "set").mockImplementation((key, value) => {
      if (key === ANSWERED_KEY) throw new Error("database or disk is full")
      return write(key, value)
    })
    await change("unreadOnly", true, { lastSyncId: 102 })
    await change("dimRead", true, { lastSyncId: 103 })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sent()).toEqual([
      { tab: "general", unreadOnly: true },
      { tab: "general", dimRead: true },
    ])
    expect(storage.has("setting_sync_queue")).toBe(false)

    // Until the app is ended it is known all the same
    await log(101, "general", { unreadOnly: false, dimRead: false })
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })
    failing.mockRestore()
  })

  it("holds nothing up when it cannot be deleted", async () => {
    await launch("me")
    await change("unreadOnly", true, { lastSyncId: 102 })
    const remove = storage.delete.bind(storage)
    const failing = vi.spyOn(storage, "delete").mockImplementation((key) => {
      if (key === ANSWERED_KEY) throw new Error("database is locked")
      return remove(key)
    })
    await log(102, "general", { unreadOnly: true, dimRead: true })
    await log(103, "general", { unreadOnly: false, dimRead: true })
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
    failing.mockRestore()

    // What is left of it does no harm: whatever comes now is newer
    await launch("me")
    await log(104, "general", { unreadOnly: true })
    expect(general().unreadOnly).toBe(true)
  })

  it("covers nothing of another account", async () => {
    await launch("me")
    await change("unreadOnly", true, { lastSyncId: 102 })
    const left = storage.get(ANSWERED_KEY)!
    await signOut()
    signIn("other")
    app.settingSyncQueue.resume()
    expect(storage.has(ANSWERED_KEY)).toBe(false)

    // Or if an app from before, which knows nothing of it, had the account change
    storage.set(ANSWERED_KEY, left)
    await launch("other")
    await log(101, "general", { unreadOnly: true })
    expect(general().unreadOnly).toBe(true)
    await log(101, "general", { unreadOnly: false })
    expect(general().unreadOnly).toBe(false)
  })
})

describe("a change whose answer was lost", () => {
  it("is looked up from its first try on if nobody was signed in when it was made", async () => {
    await launch("me")
    cursor = 0
    await signOut()
    app.general.setGeneralSetting("unreadOnly", true)
    cursor = 100
    app.transactionQueue.markSynced(cursor)
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    signIn("me")
    await vi.advanceTimersByTimeAsync(1500)
    expect(sent()).toHaveLength(1)
    await launch("me")
    await vi.advanceTimersByTimeAsync(5000)
    expect(askLog).toHaveBeenCalledWith(expect.objectContaining({ lastSyncId: 100 }))
    expect(askLog).not.toHaveBeenCalledWith(expect.objectContaining({ lastSyncId: 0 }))
  })

  const general = () => app.general.getGeneralSettings()
  const rules = () => app.spotlight.getSpotlightSettings().spotlights
  const otherRule = { ...rule, id: "rule-2", pattern: "RSS" }
  const lose = () => requests.update.mockRejectedValue(new Error("fetch failed: offline"))
  /** Makes a change that gets no answer, and says how it is in the log. */
  const change = async (make: () => void, ...rows: SyncAction[]) => {
    lose()
    make()
    await vi.advanceTimersByTimeAsync(1500)
    expect(sent()).toHaveLength(1)
    serverLog = rows
  }
  /** From now on requests are answered. The tries before that do not matter. */
  const answer = (lastSyncId = 200) =>
    requests.update.mockReset().mockResolvedValue({ code: 0, lastSyncId })
  const setUnreadOnly = (value = true) => app.general.setGeneralSetting("unreadOnly", value)

  it("is sent again within a minute without asking anybody", async () => {
    await launch("me")
    await change(setUnreadOnly)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent().length).toBeGreaterThan(2)
    expect(askLog).not.toHaveBeenCalled()
  })

  it.each([
    { name: "after more than a minute", wait: () => vi.advanceTimersByTimeAsync(59_000) },
    { name: "after a restart", wait: () => launch("me") },
    {
      name: "after a restart, if the app had all of the log before",
      wait: async () => {
        await catchUp()
        await launch("me")
      },
    },
  ])("does not undo what others have set since: $name", async ({ wait }) => {
    await launch("me")
    await change(
      setUnreadOnly,
      createRow(101, "general", { unreadOnly: true }),
      createRow(102, "general", { unreadOnly: false, dimRead: true }),
    )
    await wait()
    answer()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(sent()).toEqual([])
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
    expect(storage.has("setting_sync_queue")).toBe(false)
  })

  it("is only sent again as far as the log does not have it", async () => {
    await launch("me")
    await change(
      // As one change, like what an update uploads once
      () => void app.settingSyncQueue.enqueue("general", { unreadOnly: true, dimRead: true }),
      createRow(101, "general", { unreadOnly: true }),
      createRow(102, "general", { unreadOnly: false }),
    )
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", dimRead: true }])
    expect(general().unreadOnly).toBe(false)
  })

  it("is found as well if a later one was sent when the log had gone on", async () => {
    await launch("me")
    await change(setUnreadOnly, createRow(101, "general", { unreadOnly: true }))
    await catchUp()
    app.general.setGeneralSetting("dimRead", true)
    app.settingSyncQueue.resume()
    await vi.advanceTimersByTimeAsync(1500)
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", dimRead: true }])
  })

  it("is sent again if the log has other values of the same settings", async () => {
    await launch("me")
    await change(setUnreadOnly, createRow(101, "general", { unreadOnly: false, dimRead: true }))
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
    expect(general()).toMatchObject({ unreadOnly: true, dimRead: true })
  })

  it.each([
    { name: "right after it", wait: async () => {} },
    { name: "after a restart", wait: () => launch("me") },
  ])("is not taken for an earlier one that was answered, $name", async ({ wait }) => {
    await launch("me")
    // Both are in the log, but the app does not have them yet
    for (const [index, value] of [true, false].entries()) {
      requests.update.mockResolvedValue({ code: 0, lastSyncId: 101 + index })
      setUnreadOnly(value)
      await vi.advanceTimersByTimeAsync(5000)
    }
    requests.update.mockClear()
    await wait()
    await change(
      setUnreadOnly,
      createRow(101, "general", { unreadOnly: true }),
      createRow(102, "general", { unreadOnly: false }),
    )
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })

  it("goes by the clock of the server where that is known", async () => {
    await launch("me")
    const { trackServerTime } = await import("@follow/store/sync/server-clock")
    trackServerTime({
      addResponseInterceptor: (interceptor) => {
        const date = "Mon, 28 Dec 2026 12:00:00 GMT"
        interceptor({ response: new Response(null, { headers: { date } }) })
      },
    })
    await change(
      setUnreadOnly,
      createRow(101, "general", { unreadOnly: true }, "2026-12-28T11:00:00.000Z"),
      createRow(102, "general", { unreadOnly: false }, "2026-12-28T11:30:00.000Z"),
    )
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })

  it("lets a later one of the same setting go out", async () => {
    await launch("me")
    await change(setUnreadOnly, createRow(101, "general", { unreadOnly: true }))
    app.general.setGeneralSetting("dimRead", true)
    setUnreadOnly(false)
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: false, dimRead: true }])
    expect(general()).toMatchObject({ unreadOnly: false, dimRead: true })
  })

  it("waits as long as the log does not answer, as without a connection", async () => {
    await launch("me")
    await change(setUnreadOnly)
    askLog.mockRejectedValue(new FollowAPIError("Internal error", 500))
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(sent()).toEqual([])
    expect(general().unreadOnly).toBe(true)

    askLog.mockReset().mockImplementation(answerLog)
    await vi.advanceTimersByTimeAsync(65_000)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })

  it.each([
    {
      name: "starts over",
      mock: () =>
        askLog.mockResolvedValue({
          code: 0,
          data: { actions: [], lastSyncId: 100, hasMore: false, reset: true },
        }),
    },
    {
      name: "is not there at all",
      mock: () => askLog.mockRejectedValue(new FollowAPIError("Not found", 404)),
    },
  ])("is sent again if the log $name, as nobody can tell then", async ({ mock }) => {
    await launch("me")
    await change(setUnreadOnly, createRow(101, "general", { unreadOnly: true }))
    mock()
    await launch("me")
    answer()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })

  it("is sent all the same when it cannot be written down that it was", async () => {
    await launch("me")
    const write = storage.set.bind(storage)
    const failing = vi.spyOn(storage, "set").mockImplementation((key, value) => {
      if (value.includes("firstTry")) throw new Error("database or disk is full")
      return write(key, value)
    })
    setUnreadOnly()
    await vi.advanceTimersByTimeAsync(1500)
    failing.mockRestore()
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
    expect(app.settingSyncQueue.queue).toEqual([])
  })

  it.each([
    { name: "has signed in", confirm: () => signIn("other") },
    {
      name: "is signed in, which the app has only just learned",
      confirm: () => {
        app.account.invalidateSessionUser()
        app.account.startSessionCheck().confirm("other")
      },
    },
  ])("is not sent for somebody who $name while the log was asked", async ({ confirm }) => {
    await launch("me")
    app.general.setGeneralSetting("dimRead", true)
    await vi.advanceTimersByTimeAsync(5000)
    requests.update.mockClear()
    await change(setUnreadOnly)
    await launch("me")
    askLog.mockImplementation(async () => {
      confirm()
      return { code: 0, data: { actions: [], lastSyncId: 100, hasMore: false, reset: false } }
    })
    answer()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sent()).toEqual([])
  })

  describe("about Spotlight rules", () => {
    it("does not bring back a list that others have changed since", async () => {
      await launch("me")
      await loadFromServer({ appearance: { spotlights: [rule] } })
      await change(
        () => app.spotlight.setSpotlightSetting("spotlights", [rule, otherRule]),
        createRow(101, "appearance", { spotlights: [rule, otherRule] }),
        createRow(102, "appearance", { spotlights: [otherRule] }),
      )
      await launch("me")
      answer()
      await vi.advanceTimersByTimeAsync(5000)

      expect(sent()).toEqual([])
      expect(rules()).toEqual([otherRule])
    })

    it("does not add those again that others have deleted since, only the rest", async () => {
      const third = { ...rule, id: "rule-3", pattern: "bakery" }
      await launch(null)
      app.spotlight.setSpotlightSetting("spotlights", [otherRule, third])
      signIn("me")
      await loadFromServer({ appearance: { spotlights: [rule] } })
      lose()
      await vi.advanceTimersByTimeAsync(5000)
      expect(sent()[0]).toMatchObject({ spotlights: [rule, otherRule, third] })

      // The engine has the last one only, as when it has loaded everything meanwhile
      serverLog = [
        createRow(101, "appearance", { spotlights: [rule, { ...otherRule, id: "other-id" }] }),
        createRow(102, "appearance", { spotlights: [rule] }),
      ]
      cursor = 102
      answerWith({ appearance: { spotlights: [rule] } })
      await launch("me")
      answer()
      await vi.advanceTimersByTimeAsync(5000)

      expect(sent()).toEqual([expect.objectContaining({ spotlights: [rule, third] })])
      expect(rules()).toEqual([rule, third])
    })

    it("does not add them again if others have changed the list while it waited", async () => {
      await launch(null)
      app.spotlight.setSpotlightSetting("spotlights", [otherRule])
      signIn("me")
      await loadFromServer({ appearance: { spotlights: [rule] } })
      lose()
      await vi.advanceTimersByTimeAsync(2000)
      // Joined anew with what the account has by now, which does not make it a new change
      await log(101, "appearance", { spotlights: [{ ...rule, enabled: false }] })
      serverLog = [
        createRow(102, "appearance", { spotlights: [rule, otherRule] }),
        createRow(103, "appearance", { spotlights: [rule] }),
      ]
      cursor = 103
      answerWith({ appearance: { spotlights: [rule] } })
      await launch("me")
      answer()
      await vi.advanceTimersByTimeAsync(5000)

      expect(sent()).toEqual([])
      expect(rules()).toEqual([rule])
    })
  })
})

describe("another account", () => {
  it("gets its own settings and the defaults, not those of the account before", async () => {
    await launch("me")
    await loadFromServer({})
    app.general.setGeneralSetting("unreadOnly", true)
    app.general.setGeneralSetting("language", "ja")
    app.ui.setUISetting("colorScheme", "dark")
    app.ui.setUISetting("fontScale", 1.2)
    app.spotlight.setSpotlightSetting("spotlights", [rule])
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toHaveLength(2)
    requests.update.mockClear()

    await signOut()
    signIn("other")
    await loadFromServer({ general: { dimRead: true } })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(sent()).toEqual([])
    expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: false, dimRead: true })
    expect(app.ui.getUISettings()).toMatchObject({ colorScheme: "system" })
    expect(app.spotlight.getSpotlightSettings().spotlights).toEqual([])
    // What belongs to the device stays
    expect(app.general.getGeneralSettings().language).toBe("ja")
    expect(app.ui.getUISettings().fontScale).toBe(1.2)
  })

  it("does not get changes of the account before that were not sent yet", async () => {
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)
    requests.update.mockReset().mockResolvedValue({ code: 0 })

    // The session was replaced by one of another account, and the app has not noticed
    app.account.invalidateSessionUser()
    app.account.startSessionCheck().confirm("other")
    app.settingSyncQueue.resume()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent()).toEqual([])

    await signOut()
    signIn("other")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent()).toEqual([])
    expect(app.general.getGeneralSettings().unreadOnly).toBe(false)
  })

  describe("when the settings are from an app that did not write down whose they are", () => {
    beforeEach(() => {
      storage.set("follow-rn-general", JSON.stringify({ unreadOnly: true, language: "ja" }))
      storage.set("setting_sync_local_first_me", "1")
    })

    it.each([
      { name: "was updated while they were in use", update: () => launch("me") },
      { name: "was updated after they were", update: () => Promise.resolve() },
    ])("gets none of them if the app $name", async ({ update }) => {
      await update()
      await signOut()
      signIn("other")
      // The app can be ended before the settings of this account are there
      await launch("other")
      await vi.advanceTimersByTimeAsync(60_000)
      await loadFromServer({ general: { dimRead: true } })
      await vi.advanceTimersByTimeAsync(60_000)

      expect(sent()).toEqual([])
      expect(app.general.getGeneralSettings()).toMatchObject({
        unreadOnly: false,
        dimRead: true,
        language: "ja",
      })
    })

    it("gets none of them if it had just signed in when the app was updated", async () => {
      // Its data is here, but its settings were not loaded yet
      database.set("localDataOwner", "other")
      await launch("other")
      await vi.advanceTimersByTimeAsync(60_000)
      await loadFromServer({ general: { dimRead: true } })
      await vi.advanceTimersByTimeAsync(60_000)

      expect(sent()).toEqual([])
      expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: false, dimRead: true })
    })

    it("gets none of them if its session is known before the app has read whose data it has", async () => {
      // It was here before as well
      storage.set("setting_sync_local_first_other", "1")
      database.set("localDataOwner", "me")
      await launch(null, { first: () => signIn("other") })
      await vi.advanceTimersByTimeAsync(60_000)

      expect(sent()).toEqual([])
      expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: false, language: "ja" })
    })
  })

  it("gets none of them when its first answers are faster than the start of the app", async () => {
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)
    requests.update.mockClear()

    await signOut()
    signIn("other")
    await launch("other", { before: () => loadFromServer({ general: { dimRead: true } }) })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(sent()).toEqual([])
    expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: false, dimRead: true })
  })
})

describe("an answer that was on its way when another account signed in", () => {
  it("is not taken for one to that account", async () => {
    await launch("me")
    const answers: ((value: object) => void)[] = []
    requests.get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)))
    const load = (settings: Record<string, object>) => ({
      code: 0,
      settings,
      updated: Object.fromEntries(
        Object.keys(settings).map((tab) => [tab, "2026-12-27T00:00:00.000Z"]),
      ),
    })
    const loadedBefore = app.settingSyncQueue.syncLocal()
    signIn("other")
    const loaded = app.settingSyncQueue.syncLocal()

    expect(answers).toHaveLength(2)
    answers[1]!(load({ general: { dimRead: true } }))
    await loaded
    answers[0]!(load({ general: { unreadOnly: true }, appearance: { spotlights: [rule] } }))
    await loadedBefore
    expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: false, dimRead: true })
    expect(app.spotlight.getSpotlightSettings().spotlights).toEqual([])
  })
})

/** They are one list, and a change replaces all of it on all devices of the account. */
describe("Spotlight rules, when somebody signs in", () => {
  const ruleOf = (id: string, pattern: string): SpotlightRule => ({ ...rule, id, pattern })
  const one = ruleOf("one", "library")
  const two = ruleOf("two", "bridge")
  const added = ruleOf("added", "bakery")
  const setRules = (...spotlights: SpotlightRule[]) =>
    app.spotlight.setSpotlightSetting("spotlights", spotlights)
  const rules = () => app.spotlight.getSpotlightSettings().spotlights
  const notAnswered = () => requests.get.mockRejectedValue(new Error("fetch failed: offline"))

  describe("where nobody was signed in before", () => {
    it("go behind those of the account, without those that it has", async () => {
      await launch(null)
      setRules(ruleOf("like-two", "bridge"), { ...one, color: "#A3E635" }, added)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(sent()).toEqual([])

      signIn("me")
      await loadFromServer({ appearance: { spotlights: [one, two], colorScheme: "dark" } })
      const joinedAt = Date.now()
      expect(rules()).toEqual([one, two, added])
      expect(app.ui.getUISettings().colorScheme).toBe("dark")
      await vi.advanceTimersByTimeAsync(60_000)
      // A second later, after another look at what the account has
      expect(sent()).toEqual([
        { tab: "appearance", spotlights: [one, two, added], spotlightsUpdated: joinedAt + 1000 },
      ])
    })

    it("go behind what the account has when they are sent, not when they were joined", async () => {
      await launch(null)
      setRules(added)
      requests.update.mockRejectedValue(new Error("fetch failed: offline"))
      signIn("me")
      await loadFromServer({ appearance: { spotlights: [one] } })
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([one, added])

      // Others change the list meanwhile, which the log brings, also after a restart
      await log(101, "appearance", { spotlights: [one, two] })
      expect(rules()).toEqual([one, two, added])
      await launch("me")
      await log(102, "appearance", { spotlights: [two] })
      expect(rules()).toEqual([two, added])

      // … or not yet
      const three = ruleOf("three", "harbor")
      requests.update.mockReset().mockResolvedValue({ code: 0, lastSyncId: 104 })
      answerWith({ appearance: { spotlights: [two, three] } })
      app.settingSyncQueue.resume()
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([two, three, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [two, three, added] })])
    })

    it("are not sent again if the server has them, though the answer was lost", async () => {
      await launch(null)
      setRules(added)
      signIn("me")
      requests.update.mockRejectedValueOnce(new Error("fetch failed: connection lost"))
      await loadFromServer({ appearance: { spotlights: [one] } })
      await vi.advanceTimersByTimeAsync(1500)
      expect(sent()).toHaveLength(1)

      answerWith({ appearance: { spotlights: [one, added] } })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(sent()).toHaveLength(1)
      expect(app.settingSyncQueue.queue).toEqual([])
      expect(rules()).toEqual([one, added])
    })

    it("are sent as they are if the account has none", async () => {
      await launch(null)
      setRules(added)
      signIn("me")
      await loadFromServer({})
      await vi.advanceTimersByTimeAsync(60_000)

      expect(rules()).toEqual([added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [added] })])
    })

    it("are not sent if the account has all of them", async () => {
      await launch(null)
      setRules(ruleOf("like-two", "bridge"))
      signIn("me")
      await loadFromServer({ appearance: { spotlights: [one, two] } })
      await vi.advanceTimersByTimeAsync(60_000)

      expect(rules()).toEqual([one, two])
      expect(sent()).toEqual([])
    })

    it("wait until those of the account are loaded, with what is changed meanwhile", async () => {
      await launch(null)
      setRules(added)
      app.general.setGeneralSetting("unreadOnly", true)
      notAnswered()
      signIn("me")
      await vi.advanceTimersByTimeAsync(5000)
      setRules(added, ruleOf("later", "river"))
      await launch("me")
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rules()).toEqual([added, ruleOf("later", "river")])
      // They hold up nothing
      expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
      requests.update.mockClear()

      await loadFromServer({ appearance: { spotlights: [one, two] } })
      await vi.advanceTimersByTimeAsync(5000)
      const all = [one, two, added, ruleOf("later", "river")]
      expect(rules()).toEqual(all)
      expect(sent()).toEqual([expect.objectContaining({ spotlights: all })])
    })

    it("have those of the account loaded if nobody else does", async () => {
      await launch(null)
      setRules(added)
      notAnswered()
      signIn("me")
      await vi.advanceTimersByTimeAsync(5000)
      expect(sent()).toEqual([])

      answerWith({ appearance: { spotlights: [one] } })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rules()).toEqual([one, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, added] })])
    })

    it("wait as well in an app that was installed anew while its session was kept", async () => {
      notAnswered()
      await launch("me")
      setRules(added)
      await vi.advanceTimersByTimeAsync(5000)
      expect(sent()).toEqual([])

      await loadFromServer({ appearance: { spotlights: [one] } })
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([one, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, added] })])
    })

    it("do not ask again and again whether the account has any after a refused session", async () => {
      await launch(null)
      setRules(added)
      requests.get.mockRejectedValue(new FollowAPIError("Unauthorized", 401))
      signIn("me")
      await vi.advanceTimersByTimeAsync(60_000)
      expect(requests.get).toHaveBeenCalledTimes(1)

      // The app asks whose session it is after such an answer. It is still this account's
      answerWith({ appearance: { spotlights: [one] } })
      signIn("me")
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([one, added])
      expect(sent()).toHaveLength(1)
    })

    it("go there as well if they are from an app before this one", async () => {
      storage.set("follow-rn-spotlight", JSON.stringify({ spotlights: [added], updated: 1 }))
      await launch(null)
      signIn("me")
      await loadFromServer({ appearance: { spotlights: [one] } })
      await vi.advanceTimersByTimeAsync(5000)

      expect(rules()).toEqual([one, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, added] })])
    })
  })

  describe("where an app from before did not note whether it had those of the account", () => {
    const reloadModel = vi.fn(async () => {})
    /** The app is updated with these rules on the device, which it dated, and what was not sent. */
    const update = async (spotlights: SpotlightRule[], updated: number, isUnsent = false) => {
      storage.set("follow-rn-spotlight", JSON.stringify({ spotlights, updated }))
      storage.set("setting_sync_local_first_me", "1")
      database.set("localDataOwner", "me")
      if (isUnsent) {
        const queue = [{ tab: "spotlight", payload: { spotlights }, date: updated }]
        storage.set("setting_sync_queue", JSON.stringify({ ownerUserId: "me", queue }))
      }
      reloadModel.mockClear()
      const before = async () => app.syncStatus.registerSyncEngine({ reloadModel } as never)
      await launch("me", { before })
      // Its settings were loaded long ago, so nothing else would have that done
      expect(reloadModel).toHaveBeenCalledWith("setting")
    }
    /** What the account has, and when somebody changed it last. */
    const ofAccount = (spotlights: SpotlightRule[], spotlightsUpdated: number) => ({
      appearance: { spotlights, spotlightsUpdated },
    })

    it("go behind them if it had none of them", async () => {
      // Made while nobody was signed in: they hid the older ones of the account then
      await update([added], 200)
      await loadFromServer(ofAccount([one, two], 100))
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([one, two, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, two, added] })])

      // Only once
      reloadModel.mockClear()
      await launch("me")
      expect(reloadModel).not.toHaveBeenCalled()
    })

    it.each([
      { name: "all of them", device: [one], account: [] },
      { name: "one of them", device: [one, two], account: [one] },
      { name: "them for another one", device: [one, two], account: [added] },
      { name: "nothing", device: [one, two], account: [one, two], updated: 100 },
    ])(
      "are not there again when somebody has given up $name elsewhere",
      async ({ device, account, updated = 200 }) => {
        await update(device, 100)
        await log(101, "appearance", ofAccount(account, updated).appearance)
        expect(rules()).toEqual(account)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(rules()).toEqual(account)
        expect(sent()).toEqual([])
      },
    )

    it("are sent if the account never had any, however new its appearance is", async () => {
      await update([added], 100)
      await loadFromServer({ appearance: { colorScheme: "dark" } })
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [added] })])
    })

    it("go there as well if they were added to them while nobody was signed in", async () => {
      await update([one, added], 200)
      await loadFromServer(ofAccount([one, two], 100))
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([one, two, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, two, added] })])
    })

    it("are sent as they are if they are a change of them that was not sent yet", async () => {
      const changed = [{ ...one, pattern: "libraries" }, added]
      await update(changed, 200, true)
      answerWith(ofAccount([one, two], 100))
      await vi.advanceTimersByTimeAsync(5000)

      expect(rules()).toEqual(changed)
      expect(sent()).toEqual([expect.objectContaining({ spotlights: changed })])
    })

    it("go behind them if they were not sent yet and have nothing in common with them", async () => {
      await update([added], 200, true)
      answerWith(ofAccount([one, two], 100))
      await vi.advanceTimersByTimeAsync(5000)
      expect(rules()).toEqual([one, two, added])
      expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, two, added] })])
    })
  })

  it("are sent as they are now if they are those of the same account", async () => {
    await launch("me")
    setRules(one, two)
    await vi.advanceTimersByTimeAsync(5000)
    requests.update.mockClear()
    await signOut()
    setRules(two, added)
    signIn("me")
    // Put behind these, the one that was deleted would be there again
    await loadFromServer({ appearance: { spotlights: [one, two] } })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(rules()).toEqual([two, added])
    expect(sent()).toEqual([expect.objectContaining({ spotlights: [two, added] })])
  })

  it("are deleted if they are those of another account, with what was added since", async () => {
    await launch("me")
    setRules(one)
    await vi.advanceTimersByTimeAsync(5000)
    requests.update.mockClear()
    await signOut()
    setRules(one, added)
    app.general.setGeneralSetting("unreadOnly", true)

    // At once: whatever is changed before its own are here must not have them
    signIn("other")
    expect(rules()).toEqual([])
    expect(app.settingSyncQueue.queue.map(({ tab }) => tab)).toEqual(["general"])
    notAnswered()
    setRules(...rules(), ruleOf("later", "river"))
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
    requests.update.mockClear()

    await loadFromServer({ appearance: { spotlights: [two] } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(rules()).toEqual([two, ruleOf("later", "river")])
    expect(sent()).toEqual([
      expect.objectContaining({ spotlights: [two, ruleOf("later", "river")] }),
    ])
  })

  it("are not taken for those of an account that was here before somebody else", async () => {
    await launch("me")
    setRules(one)
    await vi.advanceTimersByTimeAsync(5000)
    requests.update.mockClear()
    notAnswered()
    await signOut()
    signIn("other")
    await vi.advanceTimersByTimeAsync(5000)
    await signOut()
    signIn("me")
    setRules(added)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent()).toEqual([])

    await loadFromServer({ appearance: { spotlights: [one] } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(rules()).toEqual([one, added])
    expect(sent()).toEqual([expect.objectContaining({ spotlights: [one, added] })])
  })
})

describe("the same account", () => {
  it("keeps its settings when it signs in again", async () => {
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)
    await signOut()
    signIn("me")
    await loadFromServer({ general: { unreadOnly: true } })

    expect(app.general.getGeneralSettings().unreadOnly).toBe(true)
  })

  it.each([
    { name: "while it was signed in", update: () => launch("me") },
    { name: "after its session had ended", update: () => Promise.resolve() },
  ])("keeps its settings when the app was updated $name", async ({ update }) => {
    // Two accounts were here, with an app that did not write down whose settings it has
    storage.set("follow-rn-general", JSON.stringify({ unreadOnly: true }))
    storage.set("setting_sync_local_first_other", "1")
    storage.set("setting_sync_local_first_me", "1")
    database.set("localDataOwner", "me")

    await update()
    // Its session has ended, which leaves the database as it is, so nothing is loaded anew
    await launch(null)
    signIn("me")
    app.general.setGeneralSetting("dimRead", true)
    await vi.advanceTimersByTimeAsync(5000)

    expect(app.general.getGeneralSettings()).toMatchObject({ unreadOnly: true, dimRead: true })
    expect(sent()).toEqual([{ tab: "general", dimRead: true }])
  })

  it("has its settings loaded anew when nobody can tell whose were here", async () => {
    storage.set("follow-rn-general", JSON.stringify({ unreadOnly: true }))
    storage.set("setting_sync_local_first_other", "1")
    storage.set("setting_sync_local_first_me", "1")
    // Its session has ended, which leaves the database as it is. It does not say whose it is
    await launch(null)
    const reloadModel = vi.fn(async () => {})
    app.syncStatus.registerSyncEngine({ reloadModel } as never)
    signIn("me")

    expect(app.general.getGeneralSettings().unreadOnly).toBe(false)
    expect(reloadModel).toHaveBeenCalledExactlyOnceWith("setting")
  })

  it("sends what was changed while nobody was signed in", async () => {
    await launch("me")
    await signOut()
    app.general.setGeneralSetting("unreadOnly", true)
    app.general.setGeneralSetting("language", "ja")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent()).toEqual([])

    signIn("me")
    await loadFromServer({ general: { unreadOnly: false } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(app.general.getGeneralSettings().unreadOnly).toBe(true)
    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })
})

describe("whoever signs in first", () => {
  it("gets what was set before, and all else from the account", async () => {
    await launch(null)
    app.general.setGeneralSetting("unreadOnly", true)
    // The app may be ended in between
    await launch(null)

    signIn("me")
    await loadFromServer({ general: { unreadOnly: false, dimRead: true } })
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
    expect(app.general.getGeneralSettings().unreadOnly).toBe(true)
  })
})
