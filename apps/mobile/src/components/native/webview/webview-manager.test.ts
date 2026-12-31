import type { EntryModel } from "@follow/store/entry/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { WebViewManager } from "./webview-manager"

const { dispatch } = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  return { dispatch: vi.fn() }
})
vi.mock("./index", () => ({ SharedWebViewModule: { dispatch } }))

const show = (entry: Partial<EntryModel>) => {
  WebViewManager.setEntry(entry as EntryModel)
  const [name, json] = dispatch.mock.lastCall!
  expect(name).toBe("setEntry")
  return JSON.parse(json) as Partial<EntryModel>
}

describe("an entry that welcomes somebody new", () => {
  const url = "folo://onboarding/entry/1"

  beforeEach(() => void dispatch.mockClear())

  it("is given to the page as Markdown", () => {
    const entry = { id: "entry-1", url, content: "### Welcome\n\n- to **Folo**" }
    expect(show(entry)).toEqual(entry)
  })

  // The page belongs to the installed app, and takes anything with this address for Markdown
  it.each([
    { name: "long", more: "One line\n".repeat(600) },
    { name: "deep", more: `${"> ".repeat(12)}A quote` },
  ])("is given to it as HTML with the text as it is written if that is too $name", ({ more }) => {
    const { url: givenUrl, content } = show({
      id: "entry-1",
      url,
      content: `### One <b>line</b>\n\n${more}`,
    })
    expect(givenUrl).toBeNull()
    expect(content).toMatch(/^<p>### One &lt;b&gt;line&lt;\/b&gt;<\/p><p>/)
  })
})

it("gives other entries to the page as they are, however long", () => {
  const entry = { id: "entry-1", url: "https://example.com/1", content: "<p>One</p>".repeat(1000) }
  expect(show(entry)).toEqual(entry)
})
