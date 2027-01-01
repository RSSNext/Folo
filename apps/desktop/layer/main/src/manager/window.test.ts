import { EventEmitter } from "node:events"

import type { BrowserWindow } from "electron"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  onWindowClose: vi.fn(),
  onWindowShow: vi.fn(),
  openExternal: vi.fn(),
}))

vi.mock("@electron-toolkit/utils", () => ({ is: { dev: false } }))
vi.mock("@follow/shared", () => ({ LEGACY_APP_PROTOCOL: "follow" }))
vi.mock("@follow/shared/bridge", () => ({
  callWindowExpose: () => ({
    dialog: { ask: mocks.ask },
    onWindowClose: mocks.onWindowClose,
    onWindowShow: mocks.onWindowShow,
  }),
  WindowState: {},
}))
vi.mock("@follow/shared/constants", () => ({ APP_PROTOCOL: "folo", DEV: false }))
vi.mock("electron", () => ({
  BrowserWindow: class {},
  screen: {},
  shell: { openExternal: mocks.openExternal },
}))
vi.mock("~/constants/app", () => ({ BUILT_IN_RENDER_ENTRY_DIR: "/app/dist/renderer" }))
vi.mock("~/env", () => ({ isMacOS: true, isWindows: false }))
vi.mock("~/helper", () => ({
  filePathToAppUrl: (filePath: string) => `app://folo.is${filePath}`,
  getIconPath: vi.fn(),
}))
vi.mock("~/lib/deep-link", () => ({ setRendererReady: vi.fn() }))
vi.mock("~/lib/i18n", () => ({ t: (key: string) => key }))
vi.mock("~/lib/store", () => ({ store: { get: vi.fn(), set: vi.fn() } }))
vi.mock("~/lib/tray", () => ({ getTrayConfig: () => false }))
vi.mock("~/lib/utils", () => ({ refreshBound: vi.fn() }))
vi.mock("~/logger", () => ({ logger: { info: vi.fn(), log: vi.fn(), warn: vi.fn() } }))
vi.mock("~/updater/hot-updater", () => ({ loadDynamicRenderEntry: vi.fn() }))

const { WindowManager } = await import("./window")

class FakeWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
  hide = vi.fn()
  isFullScreen = () => false
  isMaximized = () => false
  getBounds = () => ({ height: 700, width: 1000, x: 0, y: 0 })
}

const bindMainWindowCloseHandlers = (window: FakeWindow) => {
  const bind = Reflect.get(WindowManager, "bindMainWindowCloseHandlers") as (
    window: BrowserWindow,
  ) => void
  bind.call(WindowManager, window as unknown as BrowserWindow)
}

describe("main window visibility", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("tells the renderer when the window it hid on close is shown again", () => {
    const window = new FakeWindow()
    bindMainWindowCloseHandlers(window)

    window.emit("close", { preventDefault: vi.fn() })
    expect(window.hide).toHaveBeenCalledTimes(1)
    expect(mocks.onWindowClose).toHaveBeenCalledTimes(1)
    expect(mocks.onWindowShow).not.toHaveBeenCalled()

    window.emit("show")
    expect(mocks.onWindowShow).toHaveBeenCalledTimes(1)
  })
})

describe("main window navigation", () => {
  const navigate = (url: string) => {
    const window = new FakeWindow()
    const bindEvents = Reflect.get(WindowManager, "bindEvents") as (window: BrowserWindow) => void
    bindEvents.call(WindowManager, window as unknown as BrowserWindow)

    const event = { preventDefault: vi.fn() }
    window.webContents.emit("will-navigate", event, url)
    return event
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.ask.mockResolvedValue(true)
  })

  it("keeps the app's own pages, e.g. on a reload", () => {
    const event = navigate("app://folo.is/Applications/Folo.app/renderer/index.html#/timeline")

    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it("opens web pages in the browser instead of the window", () => {
    const event = navigate("https://example.com/folo-nav-test")

    expect(event.preventDefault).toHaveBeenCalled()
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/folo-nav-test")
  })

  it("blocks other local pages", () => {
    for (const url of ["app://other.host/tmp/page.html", "file:///tmp/page.html", "not a url"]) {
      const event = navigate(url)
      expect(event.preventDefault).toHaveBeenCalled()
    }
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it("leaves the app's deep links to the system", () => {
    const event = navigate("folo://feed?id=1")

    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it("asks before opening another app", async () => {
    const event = navigate("mailto:someone@example.com")

    expect(event.preventDefault).toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(mocks.openExternal).toHaveBeenCalledWith("mailto:someone@example.com")
    })
    expect(mocks.ask).toHaveBeenCalledTimes(1)
  })
})

describe("frames and webviews", () => {
  const bindWindow = () => {
    const window = new FakeWindow()
    const bindEvents = Reflect.get(WindowManager, "bindEvents") as (window: BrowserWindow) => void
    bindEvents.call(WindowManager, window as unknown as BrowserWindow)
    return window
  }
  const navigation = (url: string, isMainFrame: boolean) => ({
    isMainFrame,
    preventDefault: vi.fn(),
    url,
  })
  const localPages = ["app://folo.is/app/dist/renderer/index.html", "file:///tmp/page.html"]
  const otherPages = ["https://www.youtube.com/embed/1", "http://example.com/", "about:blank"]

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe.each(["will-frame-navigate", "will-redirect"])("%s", (eventName) => {
    it("keeps frames of the window from local pages only", () => {
      const { webContents } = bindWindow()

      for (const url of localPages) {
        const event = navigation(url, false)
        webContents.emit(eventName, event)
        expect(event.preventDefault, url).toHaveBeenCalledTimes(1)
      }
      for (const url of otherPages) {
        const event = navigation(url, false)
        webContents.emit(eventName, event)
        expect(event.preventDefault, url).not.toHaveBeenCalled()
      }
    })

    it("leaves the window's own page alone", () => {
      const event = navigation(localPages[0]!, true)
      bindWindow().webContents.emit(eventName, event)

      expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it.each([true, false])("keeps webviews from local pages (main frame: %s)", (isMainFrame) => {
      const guest = new EventEmitter()
      bindWindow().webContents.emit("did-attach-webview", {}, guest)

      for (const url of localPages) {
        const event = navigation(url, isMainFrame)
        guest.emit(eventName, event)
        expect(event.preventDefault, url).toHaveBeenCalledTimes(1)
      }
      for (const url of otherPages) {
        const event = navigation(url, isMainFrame)
        guest.emit(eventName, event)
        expect(event.preventDefault, url).not.toHaveBeenCalled()
      }
    })
  })

  const attachWebview = (src?: string) => {
    const event = { preventDefault: vi.fn() }
    const webPreferences = {
      contextIsolation: false,
      nodeIntegration: true,
      preload: "/preload.js",
    }
    bindWindow().webContents.emit("will-attach-webview", event, webPreferences, { src })
    return { event, webPreferences }
  }

  it("starts a webview with a web page, without a preload script or Node", () => {
    for (const src of ["https://www.youtube.com/embed/1", "http://example.com/"]) {
      const { event, webPreferences } = attachWebview(src)

      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(webPreferences).toEqual({
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
      })
    }
  })

  it("does not start a webview without a web page", () => {
    for (const src of [...localPages, "about:blank", "data:text/html,text", "", undefined]) {
      expect(attachWebview(src).event.preventDefault, src).toHaveBeenCalledTimes(1)
    }
  })
})
