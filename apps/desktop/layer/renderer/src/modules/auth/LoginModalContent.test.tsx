import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { LoginModalContent } from "./LoginModalContent"

const state = vi.hoisted(() => ({ isElectron: false }))
// The auth client keeps the fetch that it finds when it is made
const fetchMock = vi.hoisted(() => {
  vi.stubEnv("VITE_API_URL", "https://api.example")
  vi.stubEnv("VITE_WEB_URL", "https://app.example")
  const mock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
  globalThis.fetch = mock as typeof fetch
  return mock
})

vi.mock("@follow/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@follow/shared")>()),
  get IN_ELECTRON() {
    return state.isElectron
  },
}))
vi.mock("react-i18next", () => {
  const t = (key: string, options?: { provider?: string }) =>
    [key, options?.provider].filter(Boolean).join(" ")
  return { Trans: () => null, useTranslation: () => ({ t }) }
})
vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useCurrentModal: () => ({ dismiss: () => {} }),
  useModalStack: () => ({ present: () => {} }),
}))
vi.mock("~/queries/auth", () => ({ useSession: () => ({ status: "unauthenticated" }) }))
vi.mock("~/queries/users", () => ({
  useAuthProviders: () => ({
    data: Object.fromEntries(
      ["google", "github", "credential"].map((id) => [id, { id, name: id, icon64: "data:," }]),
    ),
    isLoading: false,
  }),
}))
vi.mock("./Form", () => ({ LoginWithPassword: () => null, RegisterForm: () => null }))
vi.mock("./TokenModal", () => ({ TokenModalContent: () => null }))

let root: Root
let container: HTMLElement
let openWindow: ReturnType<typeof vi.fn>

const getButton = (provider: string) =>
  container.querySelector<HTMLButtonElement>(`[data-testid="login-provider-${provider}"]`)!
const click = (provider: string) => act(async () => getButton(provider).click())
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

const open = async (isElectron: boolean) => {
  state.isElectron = isElectron
  await act(async () => root.render(<LoginModalContent runtime="app" />))
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  openWindow = vi.fn()
  vi.stubGlobal("open", openWindow)
  vi.spyOn(window.location, "href", "set").mockImplementation(() => {})
  fetchMock.mockReset().mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return Response.json({ url: "https://provider.example/consent", redirect: true })
  })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  // The one under way belongs to the page, which stays for the next test
  await vi.runAllTimersAsync()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test("starts one sign-in in the browser when a provider is clicked twice", async () => {
  await open(false)
  await click("google")
  await pass(80)
  await click("google")
  await click("github")
  await pass(1000)

  expect(fetchMock).toHaveBeenCalledOnce()
  expect(String(fetchMock.mock.calls[0]![0])).toBe("https://api.example/better-auth/sign-in/social")
  expect(getButton("google").disabled).toBe(true)
  expect(getButton("credential").disabled).toBe(false)
  expect(openWindow).not.toHaveBeenCalled()
})

test("opens one page from the desktop app when a provider is clicked twice, and another one later", async () => {
  await open(true)
  await click("google")
  await pass(80)
  await click("google")
  expect(openWindow.mock.calls).toEqual([["https://app.example/login?provider=google"]])

  await pass(1000)
  await click("github")
  expect(openWindow).toHaveBeenCalledTimes(2)
  expect(fetchMock).not.toHaveBeenCalled()
})
