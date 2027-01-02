import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createWebAppPage } from "./web-app-page"

const page = (build: string) => new Response(`<html><head>${build}</head></html>`)

describe("createWebAppPage", () => {
  const fetchMock = vi.fn<() => Promise<Response>>()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("fetch", fetchMock.mockReset())
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("asks once for many visitors, and again after a while", async () => {
    fetchMock.mockImplementation(async () => page("one"))
    const getPage = createWebAppPage("https://app.example/")

    const pages = await Promise.all([getPage(), getPage(), getPage()])
    expect(new Set(pages)).toEqual(new Set(["<html><head>one</head></html>"]))
    await getPage()
    expect(fetchMock).toHaveBeenCalledOnce()

    // After a release of the web app nobody gets the page of the build before
    fetchMock.mockImplementation(async () => page("two"))
    vi.advanceTimersByTime(10_000)
    expect(await getPage()).toContain("two")
  })

  it.each([
    ["does not answer", async () => Promise.reject(new TypeError("fetch failed"))],
    ["answers with an error", async () => new Response("<head>", { status: 502 })],
    ["answers with something else", async () => new Response("Hello")],
  ])("keeps the last page when the web app %s", async (_, answer) => {
    const getPage = createWebAppPage("https://app.example/")
    fetchMock.mockImplementation(answer)
    await expect(getPage()).rejects.toThrow()

    fetchMock.mockImplementation(async () => page("one"))
    await getPage()
    fetchMock.mockImplementation(answer)
    vi.advanceTimersByTime(10_000)
    expect(await getPage()).toContain("one")
  })
})
