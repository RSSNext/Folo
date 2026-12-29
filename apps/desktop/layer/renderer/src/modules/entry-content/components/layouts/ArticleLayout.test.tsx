import type { PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, test, vi } from "vitest"

import { inboxEmailCSS } from "../entry-content/InboxEmailStyle"
import { ArticleLayout } from "./ArticleLayout"

const state = vi.hoisted(() => ({ isInbox: false }))
const customCSS = "img { max-width: 50%; }"

vi.mock("@follow/store/entry/hooks", () => ({ useEntry: () => ({ inboxId: "inbox" }) }))
vi.mock("@follow/store/feed/hooks", () => ({ useFeedById: () => null }))
vi.mock("@follow/store/inbox/hooks", () => ({ useIsInbox: () => state.isInbox }))
vi.mock("~/atoms/settings/ai", () => ({
  AIChatPanelStyle: { Floating: "floating" },
  useAIChatPanelStyle: () => "fixed",
  useAIPanelVisibility: () => true,
}))
vi.mock("~/atoms/settings/ui", async () => {
  const { atom } = await import("jotai")
  return {
    customCSSPreviewAtom: atom(null),
    useUISettingKey: (key: string) => (key === "customCSS" ? customCSS : true),
  }
})
vi.mock("~/components/common/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: PropsWithChildren) => children,
}))
vi.mock("~/components/common/ShadowDOM", () => ({
  ShadowDOM: ({ children, injectHostStyles }: PropsWithChildren<{ injectHostStyles: boolean }>) => (
    <div data-host-styles={injectHostStyles}>{children}</div>
  ),
}))
vi.mock("~/components/ui/modal/inspire/InPeekModal", () => ({ useInPeekModal: () => true }))
vi.mock("~/hooks/biz/useRenderStyle", () => ({ useRenderStyle: () => ({}) }))
vi.mock("~/modules/ai-chat/store/hooks", () => ({ useOptionalChatHasMessages: () => false }))
vi.mock("~/modules/renderer/html", () => ({
  EntryContentHTMLRenderer: ({ children }: PropsWithChildren) => <article>{children}</article>,
}))
vi.mock("~/modules/renderer/markdown", () => ({ EntryContentMarkdownRenderer: () => null }))
vi.mock("~/providers/wrapped-element-provider", () => ({
  WrappedElementProvider: ({ children }: PropsWithChildren) => children,
}))
vi.mock("../../hooks", () => ({
  useEntryContent: () => ({ content: "email" }),
  useEntryMediaInfo: () => ({}),
}))
vi.mock("../AISummary", () => ({ AISummary: () => null }))
vi.mock("../entry-content/accessories/ContainerToc", () => ({ ContainerToc: () => null }))
vi.mock("../entry-content/EntryRenderError", () => ({ EntryRenderError: () => null }))
vi.mock("../entry-content/ReadabilityNotice", () => ({ ReadabilityNotice: () => null }))
vi.mock("../EntryAttachments", () => ({ EntryAttachments: () => null }))
vi.mock("../EntryTitle", () => ({ EntryTitle: () => null }))
vi.mock("./shared", () => ({
  MediaTranscript: () => null,
  TranscriptToggle: () => null,
  useTranscription: () => ({}),
}))
vi.mock("./shared/AudioPlayer", () => ({ ArticleAudioPlayer: () => null }))

const renderStyles = () => {
  const container = document.createElement("div")
  container.innerHTML = renderToStaticMarkup(<ArticleLayout entryId="entry" />)
  return {
    hostStyles: container.querySelector("[data-host-styles]")?.getAttribute("data-host-styles"),
    styles: Array.from(container.querySelectorAll("style"), (style) => style.textContent),
  }
}

describe("ArticleLayout styles", () => {
  beforeEach(() => {
    state.isInbox = false
  })

  test("limits the width of inbox emails and lets the custom CSS come after it", () => {
    state.isInbox = true

    expect(renderStyles()).toEqual({ hostStyles: "false", styles: [inboxEmailCSS, customCSS] })
  })

  test("leaves feed entries to the host styles", () => {
    expect(renderStyles()).toEqual({ hostStyles: "true", styles: [customCSS] })
  })
})
