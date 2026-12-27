import type { MeModel } from "@follow/store/user/store"
import { useUserStore } from "@follow/store/user/store"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  clearLocalDataOfAnotherAccount,
  clearLocalPersistStoreData,
  forgetSignedInAfterClear,
  getSignedInAfterClear,
  reloadWhenAnotherTabClearsLocalData,
} from "./clear"

const mocks = vi.hoisted(() => ({
  deleteDB: vi.fn(async () => {}),
  clearImageDimensionsDb: vi.fn(async () => {}),
  reloadAtAppRoot: vi.fn(),
}))

vi.mock("@follow/database/db", () => ({ deleteDB: mocks.deleteDB }))
vi.mock("../image/db", () => ({ clearImageDimensionsDb: mocks.clearImageDimensionsDb }))
vi.mock("~/lib/reload-at-app-root", () => ({ reloadAtAppRoot: mocks.reloadAtAppRoot }))

describe("clearLocalDataOfAnotherAccount", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it("starts over without the settings of the account before, keeping the new session", async () => {
    // Synced with the "ai" tab, so the next account's first sync would upload them
    localStorage.setItem(
      "follow:ai",
      JSON.stringify({
        byok: { enabled: true, providers: [{ provider: "openai", apiKey: "sk-a" }] },
      }),
    )
    localStorage.setItem("follow:integration", JSON.stringify({ readwiseToken: "token-a" }))
    localStorage.setItem("follow:REACT_QUERY_OFFLINE_CACHE", "{}")
    localStorage.setItem("follow:auth_session_token", "session-of-b")
    localStorage.setItem("another-app", "kept")

    await clearLocalDataOfAnotherAccount()

    expect(mocks.deleteDB).toHaveBeenCalledTimes(1)
    expect(mocks.clearImageDimensionsDb).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem("follow:ai")).toBeNull()
    expect(localStorage.getItem("follow:integration")).toBeNull()
    expect(localStorage.getItem("follow:REACT_QUERY_OFFLINE_CACHE")).toBeNull()
    expect(localStorage.getItem("follow:auth_session_token")).toBe("session-of-b")
    expect(localStorage.getItem("another-app")).toBe("kept")
    // Not on the page the account before had open
    expect(mocks.reloadAtAppRoot).toHaveBeenCalledTimes(1)
  })

  it("keeps no session token when the new session lives in a cookie", async () => {
    localStorage.setItem("follow:general", JSON.stringify({ language: "fr-FR" }))

    await clearLocalDataOfAnotherAccount()

    expect(localStorage.getItem("follow:general")).toBeNull()
    expect(localStorage.getItem("follow:auth_session_token")).toBeNull()
    expect(mocks.reloadAtAppRoot).toHaveBeenCalledTimes(1)
  })

  it("hands on who has signed in, as the server has said so already", async () => {
    expect(getSignedInAfterClear()).toBeNull()
    const user = { id: "user-b", name: "B" } as MeModel
    useUserStore.setState({ whoami: user })

    await clearLocalDataOfAnotherAccount()

    expect(getSignedInAfterClear()).toEqual(user)
    forgetSignedInAfterClear()
    expect(getSignedInAfterClear()).toBeNull()
  })
})

describe("local data cleared with other tabs open", () => {
  const otherTabs: BroadcastChannel[] = []
  // The channel of the app in another tab
  const openOtherTab = () => {
    const channel = new BroadcastChannel("follow:local-data-cleared")
    otherTabs.push(channel)
    return channel
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    for (const channel of otherTabs.splice(0)) channel.close()
  })

  it("tells the other tabs, whose open database holds the deletion back", async () => {
    const received = vi.fn()
    openOtherTab().onmessage = received

    await clearLocalPersistStoreData()

    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))
  })

  it("reloads on the start page when another tab cleared it", async () => {
    reloadWhenAnotherTabClearsLocalData()

    openOtherTab().postMessage(null)

    await vi.waitFor(() => expect(mocks.reloadAtAppRoot).toHaveBeenCalledTimes(1))
  })

  it("leaves the reload of the tab that cleared it to its caller", async () => {
    reloadWhenAnotherTabClearsLocalData()
    const received = vi.fn()
    openOtherTab().onmessage = received

    await clearLocalPersistStoreData()

    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mocks.reloadAtAppRoot).not.toHaveBeenCalled()
  })
})
