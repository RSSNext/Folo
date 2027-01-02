import type { BrowserWindow } from "electron"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  applyOneTimeToken: vi.fn(),
  cookiesSet: vi.fn(),
  fetch: vi.fn(),
  handle: vi.fn(),
  handleUrlRouting: vi.fn(),
  reload: vi.fn(),
}))

vi.mock("@electron-toolkit/utils", () => ({
  electronApp: { setAppUserModelId: vi.fn() },
  optimizer: { watchWindowShortcuts: vi.fn() },
}))
vi.mock("@follow/shared/bridge", () => ({
  callWindowExpose: () => ({ applyOneTimeToken: mocks.applyOneTimeToken }),
}))
vi.mock("@follow/shared/constants", () => ({ DEV: false, LEGACY_APP_PROTOCOL: "follow" }))
vi.mock("@follow/shared/env.desktop", () => ({
  env: { VITE_API_URL: "https://api.example.com", VITE_WEB_URL: "https://app.example.com" },
}))
vi.mock("@follow/utils/headers", () => ({ createBuildSafeHeaders: () => vi.fn() }))
vi.mock("@follow/utils/img-proxy", () => ({ IMAGE_PROXY_URL: "https://img.example.com" }))
vi.mock("electron", () => {
  const session = {
    cookies: { flushStore: vi.fn(), set: mocks.cookiesSet },
    webRequest: { onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
  }
  return {
    app: {
      isReady: () => true,
      on: vi.fn(),
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow: { getAllWindows: () => [] },
    net: { fetch: mocks.fetch },
    protocol: { handle: mocks.handle },
    session: { defaultSession: session },
  }
})
vi.mock("~/constants/app", () => ({
  BUILT_IN_RENDER_ENTRY_DIR: "/app/dist/renderer",
  HOTUPDATE_RENDER_ENTRY_DIR: "/data/render",
}))
vi.mock("~/manager/window", () => ({
  WindowManager: {
    getMainWindow: () =>
      ({
        reload: mocks.reload,
        webContents: { session: { cookies: { set: mocks.cookiesSet } } },
      }) as unknown as BrowserWindow,
    getMainWindowOrCreate: vi.fn(),
  },
}))
vi.mock("../env", () => ({ isMacOS: true }))
vi.mock("../lib/auth-cookie-migration", () => ({ migrateAuthCookiesToNewApiDomain: vi.fn() }))
vi.mock("../lib/auth-cookies", () => ({ dedupeManagedAuthCookies: vi.fn() }))
vi.mock("../lib/deep-link", () => ({
  isDeepLink: () => false,
  openDeepLink: vi.fn(),
  setDeepLinkHandler: vi.fn(),
}))
vi.mock("../lib/router", () => ({ handleUrlRouting: mocks.handleUrlRouting }))
vi.mock("../logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))
vi.mock("../updater/hot-updater", () => ({ cleanupOldRender: () => Promise.resolve() }))
vi.mock("./app", () => ({ AppManager: { init: vi.fn() } }))

const { BootstrapManager } = await import("./bootstrap")
const { setDeepLinkHandler } = await import("../lib/deep-link")

BootstrapManager.start()
await vi.waitFor(() => expect(setDeepLinkHandler).toHaveBeenCalled())
const serve = mocks.handle.mock.calls[0]![1] as (request: { url: string }) => Promise<Response>
const openLink = vi.mocked(setDeepLinkHandler).mock.calls[0]![0]

describe("app protocol", () => {
  beforeEach(() => {
    mocks.fetch.mockReset()
  })

  // The paths are those of macOS and Linux; app-protocol.test.ts has the ones of Windows
  it.skipIf(process.platform === "win32")("serves the built-in and the updated pages", async () => {
    mocks.fetch.mockResolvedValue(new Response("page"))

    await serve({ url: "app://folo.is/app/dist/renderer/index.html#/timeline" })
    await serve({ url: "app://folo.is/data/render/1.21.0/assets/a%20b.js?v=1" })

    expect(mocks.fetch.mock.calls).toEqual([
      ["file:///app/dist/renderer/index.html"],
      ["file:///data/render/1.21.0/assets/a%20b.js"],
    ])
  })

  it("answers 404 for everything else", async () => {
    for (const url of ["app://folo.is/data/other.html", "app://example.com/data/render/a.html"]) {
      expect((await serve({ url })).status).toBe(404)
    }
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})

describe("sign-in links", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("hands the token to the renderer", async () => {
    openLink("folo://auth?token=link-token")

    await vi.waitFor(() => {
      expect(mocks.applyOneTimeToken).toHaveBeenCalledExactlyOnceWith("link-token")
    })
  })

  it("takes nothing but a token", async () => {
    openLink(`folo://auth?ck=${btoa("name=value")}&userId=1`)
    await new Promise((resolve) => setImmediate(resolve))

    expect(mocks.applyOneTimeToken).not.toHaveBeenCalled()
    expect(mocks.cookiesSet).not.toHaveBeenCalled()
    expect(mocks.reload).not.toHaveBeenCalled()
    expect(mocks.handleUrlRouting).not.toHaveBeenCalled()
  })
})
