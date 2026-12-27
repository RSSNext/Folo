// @vitest-environment happy-dom

import { FeedViewType } from "@follow/constants"
import { jotaiStore } from "@follow/utils"
import { atom, Provider } from "jotai"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { Route } from "@/src/lib/navigation/ChainNavigationContext"
import { Navigation } from "@/src/lib/navigation/Navigation"
import type { FeedSource } from "@/src/modules/screen/atoms"
import { getFetchEntryPayload, selectTimeline } from "@/src/modules/screen/atoms"

import { FeedScreen } from "./FeedScreen"

vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
})

vi.mock("react-native", () => import("@/src/test/react-native"))
vi.mock("react-native-reanimated", () => ({}))
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
vi.mock("expo", () => ({
  EventEmitter: class {
    addListener() {
      return { remove: () => {} }
    }

    emit() {}
  },
}))
vi.mock("@follow/store/collection/hooks", () => ({ useCollectionEntryList: () => [] }))
vi.mock("@follow/store/entry/hooks", () => ({
  useEntriesQuery: () => ({ isFetching: false }),
  useEntryIdsByFeedId: () => [],
  useEntryIdsByFeedIds: () => [],
  useEntryIdsByInboxId: () => [],
  useEntryIdsByListId: () => [],
  useEntryIdsByView: () => [],
}))
vi.mock("@follow/store/entry/store", () => ({ useEntryStore: () => [] }))
vi.mock("@follow/store/feed/hooks", () => ({ useFeedById: () => {} }))
vi.mock("@follow/store/inbox/hooks", () => ({ useInboxById: () => {} }))
vi.mock("@follow/store/list/hooks", () => ({ useListById: () => {} }))
vi.mock("@follow/store/subscription/getter", () => ({
  getSubscriptionByCategory: ({ category, view }: { category: string; view: FeedViewType }) => [
    `${category} in ${view}`,
  ],
}))
vi.mock("@follow/store/subscription/hooks", () => ({
  useIsSubscribed: () => true,
  useSubscriptionByFeedId: () => {},
  // What is followed is in Pictures. Categories and inboxes are no subscriptions of their own
  useSubscriptionById: (id: string) =>
    id.startsWith("list") || id.startsWith("feed") ? { view: FeedViewType.Pictures } : undefined,
  useViewWithSubscription: () => [],
}))
vi.mock("@/src/atoms/settings/general", () => ({ useFetchEntriesSettings: () => ({}) }))
vi.mock("@/src/constants/views", () => ({ views: [] }))
vi.mock("@/src/lib/error-parser", () => ({ toastFetchError: () => {} }))
vi.mock("@/src/lib/navigation/hooks", () => ({ useNavigation: () => ({}) }))
vi.mock("@/src/components/common/ThemedBlurView", () => ({ ThemedBlurView: () => null }))
vi.mock("@/src/components/ui/typography/Text", () => ({ Text: () => null }))
vi.mock("@/src/modules/player/hooks", () => ({ useFloatingPlayerBarInset: () => 0 }))
vi.mock("@/src/modules/entry-split/EntrySplitView", async () => {
  const { Fragment } = await import("react")
  return { EntrySplitView: Fragment }
})
vi.mock("@/src/screens/(modal)/FollowScreen", () => ({ FollowScreen: () => null }))
vi.mock("@/src/theme/colors", () => ({ accentColor: "orange" }))
vi.mock("@/src/modules/screen/TimelineSelectorProvider", () => ({ TimelineHeader: () => null }))
// Writes down what the buttons of a screen mark as read, instead of its entries
vi.mock("@/src/modules/entry-list/EntryListSelector", async () => {
  const { useSelectedFeed, useSelectedView } = await import("@/src/modules/screen/atoms")
  return {
    EntryListSelector: () => {
      const view = useSelectedView()
      return <pre>{JSON.stringify({ view, ...getFetchEntryPayload(useSelectedFeed(), view) })}</pre>
    },
  }
})

describe("feed screens", () => {
  let navigation: Navigation
  let container: HTMLElement
  let root: Root

  const open = async (source: FeedSource) => {
    navigation.pushControllerView(FeedScreen, { source })
    await render()
  }
  const goBack = async () => {
    navigation.back()
    await render()
  }
  const render = () =>
    act(async () => {
      const routes = jotaiStore.get(navigation.__dangerous_getCtxValue().routesAtom)
      root.render(
        <Provider store={jotaiStore}>
          {routes.map(({ id, props }) => (
            <FeedScreen key={id} {...(props as { source: FeedSource })} />
          ))}
        </Provider>,
      )
    })
  /** What each screen shows, the one on top last */
  const shown = () =>
    [...container.querySelectorAll("pre")].map(
      ({ textContent }) => JSON.parse(textContent) as unknown,
    )

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    navigation = new Navigation({ routesAtom: atom<Route[]>([]) })
    selectTimeline({ type: "view", viewId: FeedViewType.Articles })
    container = document.createElement("div")
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  it("show what they were opened for, also after another one was opened over them", async () => {
    await open({ type: "list", listId: "list-1" })
    expect(shown()).toEqual([{ view: FeedViewType.Pictures, listId: "list-1" }])

    await open({ type: "feed", feedId: "feed-1" })
    expect(shown()).toEqual([
      { view: FeedViewType.Pictures, listId: "list-1" },
      { view: FeedViewType.Pictures, feedId: "feed-1" },
    ])

    await goBack()
    expect(shown()).toEqual([{ view: FeedViewType.Pictures, listId: "list-1" }])
  })

  it("keep the view that a category was opened in", async () => {
    await open({ type: "category", categoryName: "Daily" })
    await act(async () => selectTimeline({ type: "view", viewId: FeedViewType.Videos }))

    expect(shown()).toEqual([{ view: FeedViewType.Articles, feedIdList: ["Daily in 0"] }])
  })

  it("open once for two quick taps on the same feed", async () => {
    await open({ type: "feed", feedId: "feed-1" })
    await open({ type: "feed", feedId: "feed-1" })
    expect(shown()).toHaveLength(1)
  })
})
