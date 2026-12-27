// @vitest-environment happy-dom

import { FeedViewType } from "@follow/constants"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { EntryListContext } from "@/src/modules/screen/atoms"

import {
  EntryListSourceContext,
  useEntryListSourceValue,
} from "../entry-content/entry-navigation/entry-list-source"
import { EntryListFooter, GridEntryListFooter } from "./EntryListFooter"

const { markSeenAsRead } = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  return { markSeenAsRead: vi.fn() }
})

vi.mock("react-native", () => import("@/src/test/react-native"))
vi.mock("react-native-reanimated", () => ({}))
vi.mock("@follow/store/unread/store", () => ({ unreadSyncService: { markSeenAsRead } }))
vi.mock("@follow/store/collection/hooks", () => ({}))
vi.mock("@follow/store/entry/hooks", () => ({}))
vi.mock("@follow/store/entry/store", () => ({}))
vi.mock("@follow/store/feed/hooks", () => ({}))
vi.mock("@follow/store/inbox/hooks", () => ({}))
vi.mock("@follow/store/list/hooks", () => ({}))
vi.mock("@follow/store/subscription/getter", () => ({}))
vi.mock("@follow/store/subscription/hooks", () => ({}))
vi.mock("@follow/store/user/hooks", () => ({ useUserRole: () => null }))
vi.mock("@follow/hooks", () => ({ useRefValue: <T,>(value: T) => ({ current: value }) }))
vi.mock("@/src/atoms/server-configs", () => ({
  useIsPaymentEnabled: () => false,
  useServerConfigs: () => null,
}))
vi.mock("@/src/atoms/settings/general", () => ({
  getHidePrivateSubscriptionsInTimeline: () => true,
}))
vi.mock("@/src/constants/views", () => ({ views: [] }))
vi.mock("@/src/lib/error-parser", () => ({}))
vi.mock("@/src/components/ui/typography/Text", () => import("@/src/test/react-native"))
vi.mock("@/src/icons/check_circle_cute_re", () => ({ CheckCircleCuteReIcon: () => null }))
vi.mock("@/src/theme/colors", () => ({ useColor: () => "black" }))
vi.mock("@/src/modules/settings/routes/navigateToPlanScreen", () => ({}))
vi.mock("@/src/modules/entry-list/ItemSeparator", () => ({ ItemSeparator: () => null }))

const feedScreen = {
  type: "feed",
  source: { type: "feed", feedId: "news" },
  view: FeedViewType.Pictures,
} as const

describe.each([
  ["the footer of a list", EntryListFooter],
  ["the footer of a grid", GridEntryListFooter],
])("%s", (_, Footer) => {
  let container: HTMLElement
  let root: Root

  const List = ({ fetchedTime }: { fetchedTime?: number }) => {
    const source = useEntryListSourceValue({
      entryIds: ["entry-1", "entry-2"],
      fetchedTime,
      hasNextPage: false,
      fetchNextPage: () => {},
      revealEntry: () => {},
    })
    return (
      <EntryListContext value={feedScreen}>
        <EntryListSourceContext value={source}>
          <Footer />
        </EntryListSourceContext>
      </EntryListContext>
    )
  }
  const press = async (fetchedTime?: number) => {
    await act(async () => root.render(<List fetchedTime={fetchedTime} />))
    container.querySelector("button")!.click()
  }

  beforeEach(() => {
    markSeenAsRead.mockReset()
    container = document.createElement("div")
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  it("marks what the list had when it was asked for", async () => {
    await press(1000)

    expect(markSeenAsRead.mock.calls).toEqual([
      [
        {
          view: FeedViewType.Pictures,
          filter: { feedId: "news" },
          excludePrivate: true,
          entryIds: ["entry-1", "entry-2"],
          fetchedTime: 1000,
        },
      ],
    ])
  })

  it("does not make up a time while the list has nothing from the server", async () => {
    await press()

    expect(markSeenAsRead).toHaveBeenCalledTimes(1)
    expect(markSeenAsRead.mock.calls[0]![0]).toMatchObject({
      entryIds: ["entry-1", "entry-2"],
      fetchedTime: undefined,
    })
  })
})
