import { BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME } from "@follow/shared/auth-cookie"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { AuthService } from "./auth"

const mocks = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", true)
  return {
    cookies: [] as { name: string; value: string; domain: string; path: string }[],
    deleteToken: vi.fn(),
    fetch: vi.fn(),
  }
})

vi.mock("electron", () => ({ app: { getPath: () => "" }, net: { fetch: mocks.fetch } }))
vi.mock("electron-ipc-decorator", () => ({ IpcService: class {}, IpcMethod: () => () => {} }))
vi.mock("@follow/shared/env.desktop", () => ({
  env: { VITE_API_URL: "https://api.folo.is", VITE_WEB_URL: "https://app.folo.is" },
}))
vi.mock("~/logger", () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock("../../lib/user", () => ({
  deleteNotificationsToken: mocks.deleteToken,
  updateNotificationsToken: vi.fn(),
}))
vi.mock("../../lib/cli-session-sync", () => ({
  getCliSessionToken: vi.fn(),
  isCliSyncEnabled: () => false,
  syncSessionToCliConfig: vi.fn(async () => {}),
}))
vi.mock("~/manager/window", () => ({
  WindowManager: {
    getMainWindow: () => ({
      webContents: {
        session: {
          cookies: {
            get: async ({ name }: { name?: string }) =>
              mocks.cookies.filter((cookie) => !name || cookie.name === name),
            remove: async (_url: string, name: string) => {
              mocks.cookies = mocks.cookies.filter((cookie) => cookie.name !== name)
            },
            set: vi.fn(),
            flushStore: vi.fn(),
          },
        },
      },
    }),
  },
}))

/** The cookie that a request went out with. */
const getSentCookie = () => {
  const [url, init] = mocks.fetch.mock.calls.at(-1)!
  expect(url).toBe("https://api.folo.is/better-auth/sign-out")
  return new Headers(init.headers).get("cookie")
}

beforeEach(() => {
  mocks.fetch.mockReset().mockResolvedValue(new Response("{}"))
  mocks.deleteToken.mockReset().mockResolvedValue(undefined)
  mocks.cookies = [
    {
      name: BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME,
      value: "from-browser",
      domain: "api.folo.is",
      path: "/",
    },
  ]
})

describe("signing out", () => {
  it("ends the session of somebody who signed in through the browser, whose token only the cookie has", async () => {
    await new AuthService().signOutRemote()
    expect(getSentCookie()).toBe(`${BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME}=from-browser`)
    expect(mocks.cookies).toEqual([])
  })

  it("ends the session of the page if it names one", async () => {
    await new AuthService().signOutRemote("from-page")
    expect(getSentCookie()).toContain("from-page")
    expect(getSentCookie()).not.toContain("from-browser")
  })

  it("asks in JSON, as the server refuses anything else with 415 and the session goes on", async () => {
    await new AuthService().signOutRemote()
    const init = mocks.fetch.mock.lastCall![1]
    expect(new Headers(init.headers).get("content-type")).toBe("application/json")
    expect(init.body).toBe("{}")
  })

  it("removes the cookies as well if the server cannot be reached", async () => {
    mocks.fetch.mockRejectedValue(new TypeError("Failed to fetch"))
    await new AuthService().signOutRemote()
    expect(mocks.cookies).toEqual([])
  })

  it("does not end the session before the push token was deleted, which needs it", async () => {
    let answer!: () => void
    mocks.deleteToken.mockReturnValue(new Promise<void>((resolve) => (answer = resolve)))
    const service = new AuthService()
    // The page asks for both at once
    const both = Promise.all([service.signOut(), service.signOutRemote()])
    await vi.waitFor(() => expect(mocks.deleteToken).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(mocks.fetch).not.toHaveBeenCalled()
    answer()
    await both
    expect(getSentCookie()).toBe(`${BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME}=from-browser`)
  })

  it("ends the session also if the push token could not be deleted", async () => {
    mocks.deleteToken.mockRejectedValue(new Error("Bad gateway"))
    const service = new AuthService()
    await Promise.allSettled([service.signOut(), service.signOutRemote()])
    expect(getSentCookie()).toBe(`${BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME}=from-browser`)
  })
})
