// @vitest-environment happy-dom

import { FeedViewType } from "@follow/constants"
import type { PropsWithChildren } from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  EntryListSourceContext,
  useEntryListSourceValue,
} from "../entry-content/entry-navigation/entry-list-source"
import { EntryItemContextMenu } from "./entry"

const mocks = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  return {
    markSeenAsRead: vi.fn(),
    sortOrder: "desc",
    entry: { read: false, feedId: "feed-1", inboxHandle: null as string | null },
  }
})

vi.mock("react-native", async () => ({
  ...(await import("@/src/test/react-native")),
  Share: {},
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { which?: string }) => options?.which ?? key,
  }),
}))
vi.mock("@gorhom/portal", () => ({ PortalProvider: () => null }))
vi.mock("@follow/hooks", () => ({ useRefValue: <T,>(value: T) => ({ current: value }) }))
vi.mock("@follow/store/collection/hooks", () => ({ useIsEntryStarred: () => false }))
vi.mock("@follow/store/collection/store", () => ({}))
vi.mock("@follow/store/entry/getter", () => ({}))
vi.mock("@follow/store/entry/hooks", () => ({
  useEntry: (_id: string, selector: (entry: object) => object) => selector(mocks.entry),
}))
vi.mock("@follow/store/unread/store", () => ({
  unreadSyncService: { markSeenAsRead: mocks.markSeenAsRead },
}))
vi.mock("@follow/store/user/hooks", () => ({ useIsLoggedIn: () => true }))
vi.mock("@/src/atoms/settings/general", () => ({
  getHidePrivateSubscriptionsInTimeline: () => false,
  useEffectiveEntrySortOrder: () => mocks.sortOrder,
}))
vi.mock("@/src/components/native/webview/EntryContentWebView", () => ({}))
vi.mock("@/src/components/native/webview/webview-manager", () => ({}))
vi.mock("@/src/components/ui/context-menu", () => {
  const Slot = ({ children }: PropsWithChildren) => <>{children}</>
  const Item = ({ children, onSelect }: PropsWithChildren<{ onSelect: () => void }>) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  )
  return {
    ContextMenu: {
      Root: Slot,
      Trigger: Slot,
      Content: Slot,
      Item,
      ItemTitle: Slot,
      ItemIcon: () => null,
      Preview: () => null,
    },
  }
})
vi.mock("@/src/components/ui/typography/Text", () => ({}))
vi.mock("@/src/lib/navigation/hooks", () => ({ useNavigation: () => ({}) }))
vi.mock("@/src/lib/share", () => ({}))
vi.mock("@/src/lib/toast", () => ({}))
vi.mock("@/src/modules/entry-content/external-url", () => ({ useEntryExternalUrl: () => null }))
vi.mock("@/src/modules/entry-split/context", async () => {
  const { createContext } = await import("react")
  return { EntrySplitContext: createContext(null) }
})
vi.mock("@/src/modules/player/entry-tts", () => ({}))
vi.mock("@/src/modules/screen/atoms", () => ({
  getFetchEntryPayload: () => ({ view: FeedViewType.Articles }),
  useIsTimelineEntrySource: () => true,
  useSelectedFeed: () => null,
  useSelectedView: () => FeedViewType.Articles,
}))
vi.mock("@/src/screens/(stack)/entries/[entryId]/EntryDetailScreen", () => ({}))

describe("the menu of an entry", () => {
  let container: HTMLElement
  let root: Root

  const List = () => {
    const list = useEntryListSourceValue({
      entryIds: ["entry-1", "entry-2", "entry-3"],
      fetchedTime: 1000,
      hasNextPage: true,
      fetchNextPage: () => {},
      revealEntry: () => {},
    })
    return (
      <EntryListSourceContext value={list}>
        <EntryItemContextMenu id="entry-2" view={FeedViewType.Articles}>
          {null}
        </EntryItemContextMenu>
      </EntryListSourceContext>
    )
  }

  beforeEach(async () => {
    mocks.markSeenAsRead.mockReset()
    container = document.createElement("div")
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  it.each([
    { name: "has a star for an entry of a feed", inboxHandle: null, hasStar: true },
    { name: "has none for a mail, as the server takes none", inboxHandle: "mail", hasStar: false },
  ])("$name", async ({ inboxHandle, hasStar }) => {
    mocks.entry = { read: false, feedId: inboxHandle ?? "feed-1", inboxHandle }
    await act(async () => root.render(<List />))
    const titles = [...container.querySelectorAll("button")].map((one) => one.textContent)
    expect(titles.includes("operation.star")).toBe(hasStar)
    expect(titles).toContain("operation.mark_as_read")
  })

  it.each([
    ["above", "desc"],
    ["below", "desc"],
    ["above", "asc"],
    ["below", "asc"],
  ] as const)("marks what is %s it in a %s list, by the list and its time", async (...side) => {
    const [position, sortOrder] = side
    mocks.sortOrder = sortOrder
    await act(async () => root.render(<List />))

    const title = `operation.mark_all_as_read_which_${position}`
    const item = [...container.querySelectorAll("button")].find((one) => one.textContent === title)
    item!.click()

    expect(mocks.markSeenAsRead.mock.calls).toEqual([
      [
        {
          view: FeedViewType.Articles,
          filter: { view: FeedViewType.Articles },
          excludePrivate: false,
          entryIds: ["entry-1", "entry-2", "entry-3"],
          fetchedTime: 1000,
          side: { entryId: "entry-2", position, sortOrder },
        },
      ],
    ])
  })
})
