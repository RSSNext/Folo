import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"

import { ErrorElement } from "./ErrorElement"

const mocks = vi.hoisted(() => ({ error: undefined as unknown }))

vi.mock("react-router", () => ({
  isRouteErrorResponse: () => false,
  useNavigate: () => vi.fn(),
  useRouteError: () => mocks.error,
}))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("sonner", () => ({ toast: { info: vi.fn() } }))
vi.mock("@follow/tracker", () => ({ tracker: { manager: { captureException: vi.fn() } } }))
vi.mock("@follow/components/ui/button/index.js", () => ({
  Button: ({ children }: { children: React.ReactNode }) => (
    <button type="button">{children}</button>
  ),
}))
vi.mock("~/lib/app", () => ({ removeAppSkeleton: vi.fn() }))
vi.mock("~/lib/dev", () => ({ attachOpenInEditor: (stack: string) => stack }))
vi.mock("~/lib/issues", () => ({ getNewIssueUrl: () => "" }))
vi.mock("~/store/utils/clear", () => ({ clearLocalPersistStoreData: vi.fn() }))
vi.mock("./PoweredByFooter", () => ({ PoweredByFooter: () => null }))

const chromium = (name: string) =>
  `Failed to fetch dynamically imported module: https://app.folo.is/assets/${name}.js`
const SAFARI = "Importing a module script failed."

describe("ErrorElement", () => {
  let reload: ReturnType<typeof vi.spyOn>
  let root: Root | null = null

  beforeAll(() => {
    ;(globalThis as typeof globalThis & { React: typeof React }).React = React
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    window.sessionStorage.clear()
    reload = vi.spyOn(window.location, "reload").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    act(() => root?.unmount())
    root = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // Every call stands for a freshly loaded page that fails with the message
  const failWith = (message: string) => {
    act(() => root?.unmount())
    reload.mockClear()
    mocks.error = new TypeError(message)
    const container = document.createElement("div")
    root = createRoot(container)
    act(() => root?.render(<ErrorElement />))
    const showsErrorPage = container.textContent?.includes("errors_page.crashed_title")
    const reloads = reload.mock.calls.length
    expect(reloads).toBe(showsErrorPage ? 0 : 1)
    return showsErrorPage ? "error page" : "reload"
  }

  test("reloads once for a module and shows the error page when it fails again", () => {
    expect(failWith(chromium("a"))).toBe("reload")
    expect(failWith(chromium("a"))).toBe("error page")
  })

  test("reloads again when another module fails", () => {
    expect(failWith(chromium("a"))).toBe("reload")
    expect(failWith(chromium("b"))).toBe("reload")
  })

  test("ends on the error page when two modules fail in turn", () => {
    expect(["a", "b", "a", "b"].map((name) => failWith(chromium(name)))).toEqual([
      "reload",
      "reload",
      "error page",
      "error page",
    ])
  })

  test("reloads for the same Safari message once per release", () => {
    vi.stubGlobal("GIT_COMMIT_SHA", "release-1")
    expect(failWith(SAFARI)).toBe("reload")
    expect(failWith(SAFARI)).toBe("error page")

    vi.stubGlobal("GIT_COMMIT_SHA", "release-2")
    expect(failWith(SAFARI)).toBe("reload")
    expect(failWith(SAFARI)).toBe("error page")
  })

  test.each([
    "error loading dynamically imported module: https://app.folo.is/assets/a.js",
    "'text/html' is not a valid JavaScript MIME type.",
  ])("recognizes %s", (message) => {
    expect(failWith(message)).toBe("reload")
  })

  test("stays blank when it renders again before the reload", () => {
    mocks.error = new TypeError(chromium("a"))
    const container = document.createElement("div")
    root = createRoot(container)
    act(() => root?.render(<ErrorElement />))
    act(() => root?.render(<ErrorElement />))

    expect(reload).toHaveBeenCalledOnce()
    expect(container.textContent).toBe("")
  })

  test("shows the error page when the reload cannot be recorded", () => {
    vi.spyOn(window.sessionStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    expect(failWith(chromium("a"))).toBe("error page")
  })

  test("shows the error page for other errors", () => {
    expect(failWith("Cannot read properties of undefined")).toBe("error page")
  })
})
