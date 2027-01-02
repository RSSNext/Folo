import type { ReactNode } from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => {
  vi.stubEnv("VITE_API_URL", "https://api.example")
  vi.stubEnv("VITE_WEB_URL", "https://app.example")
  // The auth client keeps the fetch that it finds when it is made
  const fetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
  globalThis.fetch = fetch as typeof globalThis.fetch
  return {
    fetch,
    me: { current: { twoFactorEnabled: false } },
    reload: vi.fn(),
    toastError: vi.fn(),
    present: vi.fn(),
  }
})

vi.mock("react-i18next", () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }), initReactI18next: { type: "3rdParty", init: vi.fn() } }
})
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))
vi.mock("@follow/store/user/getters", () => ({ whoami: () => mocks.me.current }))
vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useModalStack: () => ({ present: mocks.present }),
}))
vi.mock("~/lib/reload-at-app-root", () => ({ reloadAtAppRoot: mocks.reload }))
vi.mock("~/store/utils/clear", () => ({ clearLocalPersistStoreData: vi.fn(async () => {}) }))

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query")
const { DeleteAccount } = await import("./delete-account")

const DELETE_URL = "https://api.example/better-auth/delete-user-custom"
/** What the server was asked about the account, as method and body */
const getDeletions = () =>
  mocks.fetch.mock.calls
    .filter(([url]) => String(url) === DELETE_URL)
    .map(([, init]) => [init?.method, init?.body])

describe("deleting an account", () => {
  let roots: Root[]

  const render = async (node: ReactNode) => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    await act(async () =>
      root.render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>),
    )
    return container
  }
  const clickDelete = async (container: HTMLElement) => {
    await act(async () => container.querySelector("button")!.click())
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
  }
  /** Presses the button of the page, and then the one that confirms it */
  const confirmDeletion = async () => {
    await clickDelete(await render(<DeleteAccount />))
    const { content: Content } = mocks.present.mock.calls[0]![0]
    const dialog = await render(<Content dismiss={() => {}} />)
    await clickDelete(dialog)
    return dialog
  }

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    roots = []
    for (const mock of [mocks.reload, mocks.toastError, mocks.present]) mock.mockReset()
    mocks.fetch.mockReset().mockImplementation(async () => Response.json({}))
    mocks.me.current = { twoFactorEnabled: false }
  })
  afterEach(async () => {
    for (const root of roots) await act(async () => root.unmount())
  })

  test("needs no two-factor authentication, as the server does not ask for it", async () => {
    await confirmDeletion()
    expect(getDeletions()).toEqual([["POST", "{}"]])
    expect(mocks.reload).toHaveBeenCalledOnce()
    expect(mocks.present).toHaveBeenCalledOnce()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  test("asks for a code where two-factor authentication is on", async () => {
    mocks.me.current = { twoFactorEnabled: true }
    await confirmDeletion()
    expect(getDeletions()).toEqual([])
    expect(mocks.present.mock.calls.map(([modal]) => modal.title)).toEqual([
      "profile.delete_account.confirm_title",
      "profile.totp_code.title",
    ])
  })

  test("says that the account is still there when the server refuses", async () => {
    mocks.fetch.mockImplementation(async () =>
      Response.json({ code: 29999, message: "Not now" }, { status: 400 }),
    )
    await confirmDeletion()
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("profile.delete_account.failed", {
      description: "Not now",
    })
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  test("does not claim that it is still there when something in between answers", async () => {
    mocks.fetch.mockImplementation(
      async () => new Response(null, { status: 504, statusText: "Gateway Timeout" }),
    )
    await confirmDeletion()
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("Gateway Timeout")
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  test("does not claim that it is still there when no answer came back", async () => {
    mocks.fetch.mockRejectedValue(new TypeError("Failed to fetch"))
    await confirmDeletion()
    expect(getDeletions()).toHaveLength(1)
    expect(mocks.toastError).toHaveBeenCalledOnce()
    expect(mocks.toastError.mock.calls[0]![0]).not.toBe("profile.delete_account.failed")
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  test("is asked for once, however often somebody clicks", async () => {
    mocks.fetch.mockImplementation(() => new Promise(() => {}))
    const dialog = await confirmDeletion()
    await clickDelete(dialog)
    expect(getDeletions()).toHaveLength(1)
  })
})
