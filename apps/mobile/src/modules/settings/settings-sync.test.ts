import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The settings with the queue that syncs them, on a phone whose storage outlives the app. Only
 * the requests, the storage and what the phone itself says are stand-ins.
 */

const { requests, storage } = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("__DEV__", false)
  // Changes are announced on the window, which React Native has as well
  vi.stubGlobal("window", new EventTarget())
  return {
    requests: { get: vi.fn(), update: vi.fn() },
    storage: new Map<string, string>(),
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
  SyncMetaService: { get: async () => null, set: async () => {}, delete: async () => {} },
}))

const load = async () => {
  const [{ settingSyncQueue }, general, ui, spotlight, { useUserStore }, account] =
    await Promise.all([
      import("./sync-queue"),
      import("@/src/atoms/settings/general"),
      import("@/src/atoms/settings/ui"),
      import("@/src/atoms/settings/spotlight"),
      import("@follow/store/user/store"),
      import("@follow/store/sync/account"),
    ])
  return { settingSyncQueue, general, ui, spotlight, useUserStore, account }
}

let app: Awaited<ReturnType<typeof load>>

/** The session endpoint says whose session it is, as it does after signing in and at launch. */
const signIn = (userId: string | null) => {
  app.account.invalidateSessionUser()
  app.useUserStore.setState({ whoami: userId ? ({ id: userId } as never) : null })
  app.account.startSessionCheck().confirm(userId)
}

/** Ends the app without a warning and starts it again. `meanwhile` happens as it starts. */
const launch = async (userId: string | null, meanwhile = () => {}) => {
  // What is still waiting belongs to the app that ended
  vi.clearAllTimers()
  app?.settingSyncQueue.teardown()
  vi.resetModules()
  app = await load()
  app.ui.initializeDefaultUISettings()
  app.general.initializeDefaultGeneralSettings()
  app.spotlight.initializeDefaultSpotlightSettings()
  if (userId) app.useUserStore.setState({ whoami: { id: userId } as never })
  const started = app.settingSyncQueue.init()
  meanwhile()
  await started
  if (userId) signIn(userId)
}

const sent = () => requests.update.mock.calls.map(([body]) => body as Record<string, unknown>)

// Every start of the app loads its modules again, which takes long on a busy machine
vi.setConfig({ testTimeout: 60_000 })
beforeAll(async () => {
  await load()
}, 60_000)

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:00.000Z") })
  storage.clear()
  requests.get.mockReset().mockResolvedValue({ code: 0, settings: {}, updated: {} })
  requests.update.mockReset().mockResolvedValue({ code: 0 })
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

  it("is sent together with one that is made while the app starts", async () => {
    requests.update.mockRejectedValue(new Error("fetch failed: offline"))
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(3000)

    requests.update.mockReset().mockResolvedValue({ code: 0 })
    await launch("me", () => app.general.setGeneralSetting("dimRead", true))
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true, dimRead: true }])
  })

  it("does not get in the way when it cannot be read", async () => {
    storage.set("setting_sync_queue", "{")
    await launch("me")
    app.general.setGeneralSetting("unreadOnly", true)
    await vi.advanceTimersByTimeAsync(5000)

    expect(sent()).toEqual([{ tab: "general", unreadOnly: true }])
  })
})
