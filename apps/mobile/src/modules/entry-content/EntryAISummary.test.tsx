// @vitest-environment happy-dom
import * as React from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { EntryAISummary } from "./EntryAISummary"

const { renderMarkdown, state } = vi.hoisted(() => ({
  renderMarkdown: vi.fn(),
  state: { summary: "" },
}))

vi.mock("react-native", () => import("@/src/test/react-native"))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("jotai", () => ({ useAtomValue: () => false }))
vi.mock("@follow/store/entry/hooks", () => ({ useEntry: () => ({ target: "content" }) }))
vi.mock("@follow/store/summary/hooks", () => ({
  usePrefetchSummary: () => ({ error: null, refetch: () => {} }),
  useSummary: () => ({ summary: state.summary }),
  useSummaryStatus: () => null,
}))
vi.mock("@/src/atoms/settings/general", () => ({
  useActionLanguage: () => "en",
  useGeneralSettingKey: () => true,
}))
vi.mock("@/src/components/common/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: React.PropsWithChildren) => children,
}))
vi.mock("@/src/components/ui/typography/Text", () => ({ Text: () => null }))
vi.mock("@/src/lib/markdown", () => ({ renderMarkdown }))
vi.mock("../ai/summary", () => ({
  AISummary: ({ summary }: { summary: React.ReactNode }) => <div>{summary}</div>,
}))
vi.mock("./ctx", () => ({ useEntryContentContext: () => ({}) }))

const container = document.createElement("div")
let root: ReturnType<typeof createRoot>

const show = async (summary: string) => {
  state.summary = summary
  await React.act(async () => root.render(<EntryAISummary entryId="entry-1" />))
  return container.textContent
}

beforeEach(() => {
  vi.stubGlobal("React", React)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  renderMarkdown.mockReset().mockImplementation((text: string) => `read: ${text.slice(0, 5)}`)
  root = createRoot(container)
})
afterEach(async () => {
  await React.act(async () => root.unmount())
  vi.unstubAllGlobals()
})

it("reads the Markdown of a summary", async () => {
  expect(await show("**One** thing")).toBe("read: **One")
})

it("shows a summary as it is written that is too long or deep, or cannot be read", async () => {
  const long = `**One** thing${" and another".repeat(500)}`
  expect(await show(long)).toBe(long)
  const deep = `${"> ".repeat(12)}**One** thing`
  expect(await show(deep)).toBe(deep)
  expect(renderMarkdown).not.toHaveBeenCalled()

  renderMarkdown.mockImplementation(() => {
    throw new RangeError("Too deep")
  })
  expect(await show("**One** thing")).toBe("**One** thing")
})
