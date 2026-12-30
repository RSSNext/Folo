// @vitest-environment happy-dom
import { Component as Register } from "@client/pages/(login)/register"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { MemoryRouter } from "react-router"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Login } from "./index"

// The auth client keeps the fetch that it finds when it is made
const fetchMock = vi.hoisted(() => {
  vi.stubEnv("VITE_API_URL", "https://api.example")
  vi.stubEnv("VITE_WEB_URL", "https://app.example")
  const mock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
  globalThis.fetch = mock as typeof fetch
  return mock
})

const PROVIDERS = ["google", "github", "apple"]
const providers = Object.fromEntries(
  [...PROVIDERS, "credential"].map((id) => [
    id,
    { id, name: id, color: "", icon: "", icon64: "data:," },
  ]),
)

vi.mock("@client/hooks/useRecaptchaToken", () => ({ useRecaptchaToken: () => async () => null }))
vi.mock("@client/query/users", () => ({
  useAuthProviders: () => ({ data: providers, isLoading: false }),
}))
vi.mock("@client/components/ui/user-avatar", () => ({ UserAvatar: () => null }))
vi.mock("react-i18next", () => {
  const t = (key: string, options?: { provider?: string }) =>
    [key, options?.provider].filter(Boolean).join(" ")
  return { Trans: () => null, useTranslation: () => ({ t }) }
})
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

type Answer = () => Promise<Response>
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
/** The client leaves for this address, which a test cannot do */
const accepted: Answer = async () =>
  json({ url: "https://provider.example/consent", redirect: true })
const refused: Answer = async () => json({ message: "Something broke" }, 500)
const offline: Answer = async () => {
  throw new TypeError("Failed to fetch")
}

let answer: Answer
/** How long the page takes to know that nobody is signed in */
let sessionMs: number
let requests: { provider: string; callbackURL: string }[]
let root: Root
let container: HTMLElement

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

const open = async (page: React.ReactNode, address = "/login") => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[address]}>{page}</MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await pass(50)
}

const getButton = (provider: string) =>
  [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(`login.continueWith ${provider}`),
  )

const click = async (provider: string) => {
  await act(async () => getButton(provider)!.click())
}

const comeBack = async (persisted: boolean) => {
  await act(async () => {
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }))
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  answer = accepted
  sessionMs = 0
  requests = []
  fetchMock.mockImplementation(async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input)
    if (pathname !== "/better-auth/sign-in/social") {
      await new Promise((resolve) => setTimeout(resolve, sessionMs))
      return json(null)
    }
    expect(init?.method).toBe("POST")
    requests.push(JSON.parse(init!.body as string))
    // Long enough for a second click
    await new Promise((resolve) => setTimeout(resolve, 300))
    return answer()
  })
  vi.spyOn(window.location, "href", "set").mockImplementation(() => {})
  window.stop = vi.fn()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  // The one under way belongs to the page, which stays for the next test
  await comeBack(true)
  await act(async () => root.unmount())
  container.remove()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe.each([
  { name: "the sign-in page", page: <Login /> },
  { name: "the sign-up page", page: <Register /> },
])("a provider's button on $name", ({ page }) => {
  it.each(PROVIDERS)("starts one sign-in when it is clicked twice: %s", async (provider) => {
    await open(page)
    await click(provider)
    await pass(80)
    await click(provider)
    await pass(1000)
    expect(requests).toMatchObject([{ provider }])
    expect(getButton(provider)!.disabled).toBe(true)
  })

  it("starts one sign-in when two clicks come before anything is drawn", async () => {
    await open(page)
    await act(async () => {
      const button = getButton("google")!
      button.click()
      button.click()
    })
    expect(requests).toHaveLength(1)
  })

  it("starts none beside that of another provider", async () => {
    await open(page)
    await click("google")
    await click("github")
    expect(requests).toMatchObject([{ provider: "google" }])
    expect(getButton("credential")!.disabled).toBe(false)
  })

  it.each([
    { name: "the server refuses", failure: refused },
    { name: "there is no connection", failure: offline },
  ])("works again when $name", async ({ failure }) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    answer = failure
    await open(page)
    await click("google")
    await pass(400)
    expect(getButton("google")!.disabled).toBe(false)
    answer = accepted
    await click("google")
    expect(requests).toHaveLength(2)
  })

  it("works again when one comes back to the page as it was", async () => {
    await open(page)
    await click("google")
    await pass(400)
    // A page that was loaded says so, too
    await comeBack(false)
    expect(getButton("google")!.disabled).toBe(true)
    await comeBack(true)
    await click("github")
    expect(requests.map(({ provider }) => provider)).toEqual(["google", "github"])
  })

  it("works again when the provider's page does not open", async () => {
    await open(page)
    await click("google")
    await pass(300 + 9900)
    expect(getButton("github")!.disabled).toBe(true)
    await pass(200)
    expect(window.stop).not.toHaveBeenCalled()

    // The first one may still open, but no longer beside the second
    await click("github")
    expect(window.stop).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
  })

  it("starts one sign-in when the connection is so slow that one clicks on and on", async () => {
    answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 15_000))
      return accepted()
    }
    await open(page)
    for (let second = 0; second < 20; second += 1) {
      await click("google")
      await pass(1000)
    }
    expect(requests).toHaveLength(1)
  })

  it("works again when the server does not answer, and is not freed by its late failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 31_000))
      return refused()
    }
    await open(page)
    await click("google")
    await pass(29_000)
    expect(getButton("github")!.disabled).toBe(true)
    await pass(1000)
    answer = accepted
    await click("github")
    expect(window.stop).toHaveBeenCalledOnce()
    await pass(2000)
    expect(getButton("google")!.disabled).toBe(true)
  })
})

describe("the sign-in page with a provider in its address", () => {
  it("starts one sign-in, and shows the buttons when it fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    answer = refused
    await open(<Login />, "/login?provider=google")
    expect(container.textContent).toContain("login.redirecting")
    expect(getButton("google")).toBeUndefined()
    await pass(400)
    expect(requests).toHaveLength(1)
    await click("google")
    expect(requests).toHaveLength(2)
  })

  // The page shows its buttons until it knows that nobody is signed in, which takes seconds for some
  it("starts none beside the one that somebody has started while it was loading", async () => {
    sessionMs = 2000
    await open(<Login />, "/login?provider=google")
    await click("google")
    await pass(1000)
    await pass(2000)
    expect(requests).toHaveLength(1)
  })

  it("shows the buttons when one comes back", async () => {
    await open(<Login />, "/login?provider=google")
    await pass(400)
    await comeBack(true)
    expect(getButton("google")!.disabled).toBe(false)
    expect(requests).toHaveLength(1)
  })
})

it("goes back to the page that a command line has opened, with one sign-in", async () => {
  const address = `${window.location.origin}${window.location.pathname}`
  await open(<Login />, "/login?cli_callback=http%3A%2F%2F127.0.0.1%3A9%2F")
  await click("google")
  await click("google")
  expect(requests).toHaveLength(1)
  expect(requests[0]!.callbackURL).toBe(address)
})

it("says to try again when a sign-in comes back with state_mismatch", async () => {
  await open(<Login />, "/login?error=state_mismatch")
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("auth.error.sign_in_failed", {
    description: "state_mismatch",
  })
})
