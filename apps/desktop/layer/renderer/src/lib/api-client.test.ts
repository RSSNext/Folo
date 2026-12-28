import { beforeEach, describe, expect, test, vi } from "vitest"

vi.mock("@follow/shared/env.desktop", () => ({
  env: { VITE_API_URL: "https://api.example.com", VITE_WEB_URL: "https://app.example.com" },
}))
vi.mock("@follow/database/services/user", () => ({
  UserService: { removeCurrentUser: async () => {}, upsertMany: async () => {} },
}))
vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: { get: async () => null, set: async () => {}, delete: async () => {} },
}))

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

// Each test loads the modules again, which takes long on a busy machine
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

describe("a request that is refused with 401", () => {
  const me = { id: "me", name: "Me", email: "me@example.com" }
  /** What the session endpoint answers. */
  const session = vi.fn<() => Promise<Response>>()
  let client: typeof import("./api-client")

  let user: typeof import("@follow/store/user/store")
  let atoms: typeof import("~/atoms/user")

  /** Lists that are loaded, as many at once. The session is asked about a moment later. */
  const refuse = async (times = 1) => {
    const lists = Array.from({ length: times }, () => client.followApi.entries.list({ view: 0 }))
    const answers = await Promise.allSettled(lists)
    expect(answers.every(({ status }) => status === "rejected")).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
  }
  const isSignedOut = () =>
    user.useUserStore.getState().whoami === null && atoms.getLoginModalShow()

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    vi.stubGlobal("fetch", async (request: Request) =>
      request.url.includes("/get-session")
        ? session()
        : json({ code: 1000, message: "Unauthorized" }, 401),
    )
    const { QueryClient } = await import("@tanstack/react-query")
    const { apiContext, queryClientContext } = await import("@follow/store/context")
    client = await import("./api-client")
    user = await import("@follow/store/user/store")
    atoms = await import("~/atoms/user")
    user.useUserStore.setState({ whoami: me as never })
    atoms.setLoginModalShow(false)
    apiContext.provide(client.followApi)
    queryClientContext.provide(new QueryClient())
    session.mockReset()
    return () => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  test("has the app ask whose session it is, once for all of them", async () => {
    session.mockImplementation(async () => json({ user: me }))
    await refuse(5)
    expect(session).toHaveBeenCalledTimes(1)
    expect(isSignedOut()).toBe(false)
    await refuse()
    expect(session).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    await refuse()
    expect(session).toHaveBeenCalledTimes(2)
    expect(isSignedOut()).toBe(false)
  })

  test("signs out once the server has said that nobody is signed in", async () => {
    session.mockImplementation(async () => json(null))
    await refuse()
    expect(isSignedOut()).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(session).toHaveBeenCalledTimes(1)
  })

  test.each([
    { name: "cannot be reached", answer: () => Promise.reject(new TypeError("Failed to fetch")) },
    { name: "has an error", answer: async () => json({ code: 500, message: "Internal" }, 500) },
    { name: "has too many requests", answer: async () => json({ message: "Slow down" }, 429) },
    { name: "does not answer", answer: () => new Promise<Response>(() => {}) },
  ])("signs nobody out if the server $name", async ({ answer }) => {
    session.mockImplementation(answer)
    await refuse()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(session).toHaveBeenCalled()
    expect(user.useUserStore.getState().whoami).toEqual(me)
    expect(atoms.getLoginModalShow()).toBe(false)
  })
})
