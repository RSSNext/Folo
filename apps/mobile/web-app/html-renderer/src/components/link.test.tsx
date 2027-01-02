import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"

import { parseHtml } from "../parser"

describe("MarkdownLink", () => {
  const seekAudio = vi.fn()
  let root: Root
  let container: HTMLElement

  beforeAll(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    seekAudio.mockClear()
    vi.stubGlobal("bridge", { seekAudio })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const renderEntry = (html: string) => act(async () => root.render(parseHtml(html).toContent()))

  test.each([
    ["a URL", "https://example.com/post"],
    ["a title with a colon", "Release notes: version 2"],
    ["a title with two colons", "Part 2: Rust: lifetimes"],
  ])("keeps the link when its text is %s", async (_, text) => {
    await renderEntry(`<p>See <a href="https://example.com/post">${text}</a></p>`)

    const link = container.querySelector("a")
    expect(link?.getAttribute("href")).toBe("https://example.com/post")
    expect(link?.textContent).toBe(text)
    expect(container.querySelector("button")).toBeNull()
  })

  test("keeps the link made from a URL in plain text", async () => {
    await renderEntry("<p>See https://example.com/post</p>")

    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com/post")
  })

  test.each([
    ["1:30", 90],
    ["01:02:03", 3723],
  ])("seeks the audio when the link text is the time %s", async (time, seconds) => {
    await renderEntry(`<p><a href="https://example.com/episode">${time}</a> Introduction</p>`)

    expect(container.querySelector("a")).toBeNull()
    await act(async () => container.querySelector("button")?.click())
    expect(seekAudio).toHaveBeenCalledExactlyOnceWith(seconds)
  })
})
