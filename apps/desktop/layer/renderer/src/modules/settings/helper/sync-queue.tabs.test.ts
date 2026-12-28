import type { SyncAction } from "@follow/store/sync/types"
import { getStorageNS } from "@follow/utils/ns"
import { beforeEach, describe, expect, test, vi } from "vitest"

/**
 * Several browser tabs, each with modules of its own as each has a page of its own, and one storage
 * for all of them. The same way an app is started again after it has ended.
 */

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  whoami: vi.fn(),
}))

vi.mock("@follow/store/user/getters", () => ({ whoami: mocks.whoami }))
vi.mock("@follow/tracker", () => ({ tracker: { manager: { captureException: vi.fn() } } }))
vi.mock("~/lib/api-client", () => ({
  followClient: { api: { settings: { get: mocks.get, update: mocks.update } } },
}))
vi.mock("~/queries/settings", () => ({
  settings: { get: () => ({ key: ["settings"], fn: mocks.get }) },
}))

const QUEUE_KEY = getStorageNS("setting_sync_queue")
const offline = new TypeError("Failed to fetch")
const rule = (id: string) => ({
  id,
  enabled: true,
  pattern: id,
  patternType: "keyword" as const,
  caseSensitive: false,
  color: "#FDE68A",
})
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** What the server gets: the ids of the rules, or the settings. */
const sent = () =>
  mocks.update.mock.calls.map(([{ tab: _, spotlightsUpdated: __, spotlights, ...rest }]) =>
    spotlights ? spotlights.map(({ id }: { id: string }) => id) : rest,
  )
const row = (id: number, tab: string, payload?: object, time = "2030-04-14T12:00:00.000Z") => ({
  id,
  model: "setting",
  modelId: tab,
  action: "U" as const,
  data: { payload, updatedAt: time },
  createdAt: time,
})

let log: SyncAction[] = []

const openTab = async ({ isStarted = true } = {}) => {
  vi.resetModules()
  const [queue, account, outbox, status, context, spotlight, general, ui, ai, configs] =
    await Promise.all([
      import("./sync-queue"),
      import("@follow/store/sync/account"),
      import("@follow/store/sync/transaction-queue"),
      import("@follow/store/sync/sync-status"),
      import("@follow/store/context"),
      import("~/atoms/settings/spotlight"),
      import("~/atoms/settings/general"),
      import("~/atoms/settings/ui"),
      import("~/atoms/settings/ai"),
      import("~/atoms/server-configs"),
    ])
  let cursor = 100
  const tab = {
    queue: queue.settingSyncQueue,
    account,
    ai,
    configs,
    ui,
    /** It has all of the change log by now. */
    catchUp: async () => {
      for (const action of log.filter(({ id }) => id > cursor)) {
        await tab.queue.applyRemoteChange(action)
        cursor = action.id
      }
      outbox.transactionQueue.markSynced(cursor)
      return true
    },
    close: () => tab.queue.teardown(),
    setRules: (...ids: string[]) =>
      spotlight.setSpotlightSetting(
        "spotlights",
        ids.map((id) => rule(id)),
      ),
    getRules: () => spotlight.getSpotlightSettings().spotlights.map(({ id }) => id),
    set: general.setGeneralSetting,
    getGeneral: general.getGeneralSettings,
  }
  context.syncApiContext.provide({
    delta: async ({ lastSyncId }) => {
      const actions = log.filter(({ id }) => id > lastSyncId)
      const data = { actions, lastSyncId: actions.at(-1)?.id ?? lastSyncId, hasMore: false }
      return { code: 0, data: { ...data, reset: false } }
    },
    state: vi.fn(),
  })
  status.registerSyncEngine({ catchUp: tab.catchUp, whenApplied: async () => {} } as never)
  status.setSyncEngineActive(true)
  outbox.transactionQueue.markSynced(cursor)
  ui.initializeDefaultUISettings()
  general.initializeDefaultGeneralSettings()
  ai.initializeDefaultAISettings()
  spotlight.initializeDefaultSpotlightSettings()
  account.startSessionCheck().confirm(mocks.whoami()?.id ?? null)
  if (isStarted) await tab.queue.init()
  return tab
}

/** Only one tab at a time has it, as in a browser. */
const createLocks = () => {
  let chain: Promise<unknown> = Promise.resolve()
  return {
    request: (_name: string, callback: () => Promise<unknown>) => {
      const result = chain.then(callback)
      chain = result.catch(() => {})
      return result
    },
  }
}

// Each tab loads its modules, which takes long on a busy machine
vi.setConfig({ testTimeout: 60_000 })

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(navigator, "locks", { configurable: true, value: createLocks() })
  log = []
  localStorage.clear()
  localStorage.setItem(getStorageNS("setting_sync_local_first_me"), "1")
  localStorage.setItem(getStorageNS("setting_sync_rules_added"), "1")
  mocks.whoami.mockReset().mockReturnValue({ id: "me" })
  mocks.update.mockReset().mockResolvedValue({ code: 0 })
  mocks.get.mockReset().mockResolvedValue({ code: 0, settings: {}, updated: {} })
  return () => {
    vi.clearAllTimers()
    vi.useRealTimers()
    localStorage.clear()
    Reflect.deleteProperty(navigator, "locks")
  }
})

describe("settings that are changed in several browser tabs", () => {
  test("are sent once, the last value of each, whichever tab is the last to send", async () => {
    const [a, b] = [await openTab(), await openTab()]
    mocks.update.mockRejectedValue(offline)
    a.queue.enqueue("spotlight", { spotlights: [rule("r1")] })
    b.queue.enqueue("spotlight", { spotlights: [rule("r1"), rule("r2")] })
    a.queue.enqueue("general", { unreadOnly: true })
    await wait(1500)
    mocks.update.mockReset().mockResolvedValue({ code: 0 })
    b.queue.resume()
    a.queue.resume()
    await wait(5000)
    expect(sent()).toEqual([["r1", "r2"], { unreadOnly: true }])
    expect(localStorage.getItem(QUEUE_KEY)).toBeNull()
  })

  test("are sent by one tab at a time, so that the older ones cannot be the last to arrive", async () => {
    const [a, b] = [await openTab(), await openTab()]
    let answer!: (value: object) => void
    mocks.update.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    a.queue.enqueue("spotlight", { spotlights: [rule("r1")] })
    await wait(1500)
    b.queue.enqueue("spotlight", { spotlights: [rule("r1"), rule("r2")] })
    await wait(5000)
    expect(sent()).toEqual([["r1"]])
    answer({ code: 0 })
    await wait(1500)
    expect(sent()).toEqual([["r1"], ["r1", "r2"]])
  })

  test("are not brought back by a tab that is closed last, or by one without an account", async () => {
    mocks.whoami.mockReturnValue(null)
    const old = await openTab()
    mocks.whoami.mockReturnValue({ id: "me" })
    const [a, b] = [await openTab(), await openTab()]
    mocks.update.mockRejectedValue(offline)
    a.queue.enqueue("spotlight", { spotlights: [rule("r1")] })
    b.queue.enqueue("spotlight", { spotlights: [rule("r1"), rule("r2")] })
    await wait(1500)
    for (const tab of [b, old, a]) tab.close()
    vi.clearAllTimers()

    mocks.update.mockReset().mockResolvedValue({ code: 0 })
    await openTab()
    await wait(5000)
    expect(sent()).toEqual([["r1", "r2"]])
  })

  test("are looked up in the change log by whichever tab sends them again", async () => {
    const a = await openTab()
    mocks.update.mockRejectedValue(offline)
    a.queue.enqueue("general", { unreadOnly: true })
    const b = await openTab()
    // The first tab has sent it and got no answer, and is closed
    await wait(1100)
    a.close()
    vi.clearAllTimers()
    log = [row(101, "general", { unreadOnly: true }), row(102, "general", { unreadOnly: false })]
    mocks.update.mockReset().mockResolvedValue({ code: 0, lastSyncId: 103 })
    const c = await openTab()
    await wait(5000)
    expect(sent()).toEqual([])
    expect(c.getGeneral().unreadOnly).toBe(false)
    b.close()
  })

  test("are not undone by a tab that is behind in the log", async () => {
    const [a, b] = [await openTab(), await openTab()]
    mocks.update.mockRejectedValue(offline)
    a.setRules("r1", "r2")
    log = [row(101, "appearance", { spotlights: [rule("r1")] })]
    await b.catchUp()
    const read = () => JSON.parse(localStorage.getItem(getStorageNS("spotlight"))!).spotlights
    expect(read()).toHaveLength(2)

    // Nor once it was answered, before the log has it
    mocks.update.mockReset().mockResolvedValue({ code: 0, lastSyncId: 103 })
    a.queue.resume()
    await wait(5000)
    log = [...log, row(102, "appearance", { spotlights: [] })]
    await b.catchUp()
    expect(read()).toHaveLength(2)
  })
})

describe("settings that wait", () => {
  test("are not undone by rows that are faster than the start of the app", async () => {
    const a = await openTab()
    mocks.update.mockRejectedValue(offline)
    a.setRules("r1", "r2")
    await wait(1500)
    a.close()
    vi.clearAllTimers()

    const b = await openTab({ isStarted: false })
    log = [row(101, "appearance", { spotlights: [rule("r1")] })]
    await b.catchUp()
    expect(b.getRules()).toEqual(["r1", "r2"])
  })

  test("are shown again when the same person signs in after signing out", async () => {
    const a = await openTab()
    mocks.update.mockRejectedValue(offline)
    a.setRules("r1", "r2")
    await wait(1500)
    a.queue.keepWhile(() => localStorage.clear())
    a.close()
    vi.clearAllTimers()

    mocks.update.mockReset().mockResolvedValue({ code: 0, lastSyncId: 101 })
    const b = await openTab()
    expect(b.getRules()).toEqual(["r1", "r2"])
    b.setRules("r1", "r2", "r3")
    await wait(5000)
    expect(sent()).toEqual([["r1", "r2", "r3"]])
  })

  test("are sent if they were changed after the session had ended", async () => {
    const a = await openTab()
    mocks.whoami.mockReturnValue(null)
    a.setRules("r1")
    a.set("unreadOnly", true)
    await wait(5000)
    expect(sent()).toEqual([])
    a.close()
    vi.clearAllTimers()

    mocks.whoami.mockReturnValue({ id: "me" })
    mocks.get.mockResolvedValue({
      code: 0,
      settings: { appearance: { spotlights: [] }, general: { unreadOnly: false } },
      updated: { appearance: "2030-01-01T00:00:00Z", general: "2030-01-01T00:00:00Z" },
    })
    const b = await openTab()
    await b.queue.syncLocal()
    await wait(5000)
    expect(sent()).toEqual([["r1"], { unreadOnly: true }])
    expect(b.getRules()).toEqual(["r1"])
    expect(b.getGeneral().unreadOnly).toBe(true)
  })

  test("go to nobody else: those of an account whose data is about to be deleted", async () => {
    const a = await openTab()
    mocks.update.mockRejectedValue(offline)
    a.setRules("r1")
    await wait(1500)
    // The session is that of another account all of a sudden
    mocks.update.mockReset().mockResolvedValue({ code: 0 })
    mocks.whoami.mockReturnValue({ id: "other" })
    a.account.startSessionCheck().confirm("other")
    log = [row(101, "general", { unreadOnly: true })]
    await a.catchUp()
    a.set("dimRead", true)
    await wait(120_000)
    expect(sent()).toEqual([])
  })
})

describe("settings that the server has", () => {
  test("do not undo newer ones if they took long to load", async () => {
    const a = await openTab()
    let answer!: (value: object) => void
    mocks.get.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const loaded = a.queue.syncLocal()
    mocks.update.mockResolvedValue({ code: 0, lastSyncId: 101 })
    a.setRules("r1", "r2")
    await wait(1500)
    log = [
      row(101, "appearance", { spotlights: [rule("r1"), rule("r2")] }),
      row(102, "general", { unreadOnly: true }),
    ]
    await a.catchUp()
    const [old, same] = ["2030-04-14T11:59:59.000Z", "2030-04-14T12:00:00.000Z"]
    answer({
      code: 0,
      settings: { appearance: { spotlights: [rule("r1")] }, general: { unreadOnly: false } },
      updated: { appearance: old, general: old },
    })
    await loaded
    expect(a.getRules()).toEqual(["r1", "r2"])
    expect(a.getGeneral().unreadOnly).toBe(true)

    // As new as the last row is as good
    mocks.get.mockResolvedValue({
      code: 0,
      settings: { general: { unreadOnly: true, dimRead: true } },
      updated: { general: same },
    })
    await a.queue.syncLocal()
    expect(a.getGeneral().dimRead).toBe(true)
  })

  test("count in a tab without its content too, if they came before an own answer", async () => {
    const a = await openTab()
    let answer!: (value: object) => void
    mocks.update.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    a.ai.setAISetting("personalizePrompt", "mine")
    await wait(1500)
    mocks.get.mockResolvedValue({
      code: 0,
      settings: { ai: { personalizePrompt: "theirs" } },
      updated: { ai: "2030-01-01T00:00:00.000Z" },
    })
    log = [row(101, "ai"), row(102, "ai")]
    await a.catchUp()
    expect(a.ai.getAISettings().personalizePrompt).toBe("mine")
    answer({ code: 0, lastSyncId: 101 })
    await wait(1000)
    expect(a.ai.getAISettings().personalizePrompt).toBe("theirs")
  })

  test("count there also if they are still being loaded when the own answer comes", async () => {
    const a = await openTab()
    let answer!: (value: object) => void
    mocks.update.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    a.ai.setAISetting("personalizePrompt", "mine")
    await wait(1500)
    const settingsWith = (prompt: string) => ({
      code: 0,
      settings: { ai: { personalizePrompt: prompt } },
      updated: { ai: "2030-01-01T00:00:00.000Z" },
    })
    let load!: (value: object) => void
    mocks.get
      .mockResolvedValueOnce(settingsWith("mine"))
      .mockImplementationOnce(() => new Promise((resolve) => (load = resolve)))
    log = [row(101, "ai"), row(102, "ai")]
    const caughtUp = a.catchUp()
    await wait(100)
    answer({ code: 0, lastSyncId: 101 })
    await wait(1000)
    load(settingsWith("theirs"))
    await caughtUp
    expect(a.ai.getAISettings().personalizePrompt).toBe("theirs")

    // An own one is over as well once its answer has been loaded
    mocks.update.mockResolvedValue({ code: 0, lastSyncId: 103 })
    a.ai.setAISetting("personalizePrompt", "mine again")
    await wait(1500)
    expect(localStorage.getItem(getStorageNS("setting_sync_answered"))).not.toBeNull()
    mocks.get.mockResolvedValue(settingsWith("mine again"))
    log.push(row(103, "ai"))
    await a.catchUp()
    expect(localStorage.getItem(getStorageNS("setting_sync_answered"))).toBeNull()
  })

  test("leave the shortcuts there that the server has added since", async () => {
    const a = await openTab()
    const shortcuts = ["s1", "s2"].map((id) => ({
      id,
      name: id,
      defaultPrompt: id,
      displayTargets: ["list" as const],
    }))
    a.configs.setServerConfigs({ AI_SHORTCUTS: shortcuts } as never)
    a.ai.syncServerShortcuts(shortcuts)
    const getIds = () => a.ai.getAISettings().shortcuts.map(({ id }) => id)
    expect(getIds()).toEqual(["s1", "s2"])
    a.queue.applyRemoteSettings({
      code: 0,
      settings: { ai: { shortcuts: a.ai.getAISettings().shortcuts.slice(0, 1) } },
      updated: { ai: "2030-01-01T00:00:00.000Z" },
    })
    expect(getIds()).toEqual(["s1", "s2"])
  })
})

describe("Spotlight rules that a version before this one has left here alone", () => {
  const remote = (ids: string[], time: string) => ({
    code: 0 as const,
    settings: { appearance: { spotlights: ids.map((id) => rule(id)) } },
    updated: { appearance: time },
  })

  const keep = (spotlights: object[]) =>
    localStorage.setItem(
      getStorageNS("spotlight"),
      JSON.stringify({ spotlights, updated: Date.now() }),
    )

  beforeEach(() => {
    localStorage.removeItem(getStorageNS("setting_sync_rules_added"))
    vi.setSystemTime(Date.parse("2026-12-28T00:00:00.000Z"))
    keep([rule("r1"), rule("r2")])
  })

  test("are added once to those of the account", async () => {
    // The same rule may have been made on two devices
    keep([{ ...rule("r0"), id: "like r0" }, rule("r1"), rule("r2")])
    const a = await openTab()
    a.queue.applyRemoteSettings(remote(["r0", "r1"], "2026-12-27T00:00:00.000Z"))
    expect(a.getRules()).toEqual(["r0", "r1", "r2"])
    await wait(5000)
    expect(sent()).toEqual([["r0", "r1", "r2"]])

    // From then on what is gone there is gone here
    log = [row(101, "appearance", { spotlights: [rule("r0")] })]
    await a.catchUp()
    expect(a.getRules()).toEqual(["r0"])
    await wait(5000)
    expect(sent()).toHaveLength(1)
  })

  test("count as they are here if the account has them as they were before", async () => {
    const edited = { ...rule("r1"), pattern: "better", enabled: false }
    keep([edited])
    const a = await openTab()
    a.queue.applyRemoteSettings(remote(["r0", "r1"], "2026-12-27T00:00:00.000Z"))
    const { spotlights } = JSON.parse(localStorage.getItem(getStorageNS("spotlight"))!)
    expect(spotlights).toEqual([rule("r0"), edited])
    await wait(5000)
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ spotlights: [rule("r0"), edited] }),
    )
  })

  test("are not sent if the account has all of them as they are", async () => {
    const a = await openTab()
    a.queue.applyRemoteSettings(remote(["r2", "r1"], "2026-12-27T00:00:00.000Z"))
    expect(a.getRules()).toEqual(["r2", "r1"])
    await wait(5000)
    expect(sent()).toEqual([])
  })

  test("are added to newer settings of another kind, which say nothing of rules", async () => {
    const a = await openTab()
    const answer = remote(["r1"], "2026-12-29T00:00:00.000Z")
    const spotlightsUpdated = Date.parse("2026-12-27T00:00:00.000Z")
    Object.assign(answer.settings.appearance, { spotlightsUpdated })
    a.queue.applyRemoteSettings(answer)
    expect(a.getRules()).toEqual(["r1", "r2"])
  })

  test("are not once the rules were changed again, as all of them are sent then", async () => {
    const a = await openTab()
    a.setRules("r2", "r3")
    a.queue.applyRemoteSettings(remote(["r1", "r2"], "2026-12-27T00:00:00.000Z"))
    expect(a.getRules()).toEqual(["r2", "r3"])
    await wait(5000)
    expect(sent()).toEqual([["r2", "r3"]])
  })

  test("are not if those of the account are newer", async () => {
    const a = await openTab()
    a.queue.applyRemoteSettings(remote(["r1"], "2026-12-29T00:00:00.000Z"))
    await wait(5000)
    expect(a.getRules()).toEqual(["r1"])
    expect(sent()).toEqual([])
  })
})
