import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { AccountManagement } from "./account-management"

const state = vi.hoisted(() => ({ unlink: vi.fn() }))
// The auth client keeps the fetch that it finds when it is made
const fetchMock = vi.hoisted(() => {
  vi.stubEnv("VITE_API_URL", "https://api.example")
  vi.stubEnv("VITE_WEB_URL", "https://app.example")
  const mock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
  globalThis.fetch = mock as typeof fetch
  return mock
})

vi.mock("react-i18next", () => {
  const t = (key: string, options?: { provider?: string }) =>
    [key, options?.provider].filter(Boolean).join(" ")
  return { useTranslation: () => ({ t }) }
})
vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutate: state.unlink, isPending: false }),
}))
vi.mock("~/queries/auth", () => ({
  auth: {},
  useSocialAccounts: () => ({ data: [{ id: "1", provider: "apple", profile: null }] }),
}))
vi.mock("~/queries/users", () => ({
  useAuthProviders: () => ({
    data: Object.fromEntries(
      ["google", "github", "apple", "credential"].map((id) => [id, { id, name: id }]),
    ),
  }),
}))

let root: Root
let container: HTMLElement
let status: number

const getButton = (provider: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label$=" ${provider}"]`)!
const click = (provider: string) => act(async () => getButton(provider).click())
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const comeBack = () =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
  })

describe("linking an account", () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    vi.spyOn(window.location, "href", "set").mockImplementation(() => {})
    status = 200
    fetchMock.mockReset().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      return Response.json({ url: "https://provider.example/consent", redirect: true }, { status })
    })
    state.unlink.mockReset()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root.render(<AccountManagement />))
  })

  afterEach(async () => {
    // The one under way belongs to the page, which stays for the next test
    await comeBack()
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  test("starts once when a provider is clicked twice, or another one after it", async () => {
    await click("google")
    await pass(80)
    await click("google")
    await click("github")
    await pass(1000)

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe("https://api.example/better-auth/link-social")
    expect(JSON.parse(init!.body as string)).toEqual({ provider: "google" })
  })

  test("works again when it has failed, and when one comes back", async () => {
    status = 500
    await click("google")
    await pass(400)
    status = 200
    await click("google")
    await pass(400)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getButton("github").disabled).toBe(true)

    await comeBack()
    await click("github")
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  test("leaves the button alone that unlinks an account", async () => {
    await click("google")
    await click("apple")
    expect(state.unlink).toHaveBeenCalledOnce()
  })
})
