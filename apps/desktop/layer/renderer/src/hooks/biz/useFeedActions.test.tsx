import { FeedViewType } from "@follow/constants"
import { useFeedStore } from "@follow/store/feed/store"
import type { FeedModel } from "@follow/store/feed/types"
import { subscriptionActions } from "@follow/store/subscription/store"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest"

import type { FollowMenuItem } from "~/atoms/context-menu"
import { MenuItemText } from "~/atoms/context-menu"

import { useFeedActions } from "./useFeedActions"

const { batchUpdate, present } = vi.hoisted(() => ({ batchUpdate: vi.fn(), present: vi.fn() }))

vi.mock("@follow/store/subscription/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@follow/store/subscription/store")>()
  original.subscriptionSyncService.batchUpdateSubscription = batchUpdate
  return original
})
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useModalStack: () => ({ present }),
  useCurrentModal: () => ({ dismiss: () => {} }),
}))
vi.mock("~/lib/auth", () => ({}))
vi.mock("~/lib/url-builder", () => ({ UrlBuilder: {} }))
vi.mock("~/modules/claim", () => ({ useFeedClaimModal: () => () => {} }))
vi.mock("~/modules/command/hooks/use-command-binding", () => ({ useCommandShortcuts: () => ({}) }))
vi.mock("~/modules/discover/FeedForm", () => ({ FeedForm: () => null }))
vi.mock("~/modules/discover/InboxForm", () => ({ InboxForm: () => null }))
vi.mock("~/modules/discover/ListForm", () => ({ ListForm: () => null }))
vi.mock("~/modules/modal/hooks/useConfirmUnsubscribeSubscriptionModal", () => ({
  useConfirmUnsubscribeSubscriptionModal: () => () => {},
}))
vi.mock("~/modules/settings/tabs/lists/modals", () => ({
  ListCreationModalContent: () => null,
  CategoryCreationModalContent: () => null,
}))
vi.mock("~/queries/feed", () => ({ useResetFeed: () => ({ mutateAsync: async () => {} }) }))
vi.mock("./useNavigateEntry", () => ({ navigateEntry: () => {} }))
vi.mock("./useRouteParams", () => ({ getRouteParams: () => ({}) }))

const follow = (feedId: string, view: FeedViewType, category: string | null) => ({
  feedId,
  listId: null,
  inboxId: null,
  userId: "user-1",
  view,
  isPrivate: false,
  hideFromTimeline: null,
  title: null,
  category,
  createdAt: "2026-10-01T00:00:00.000Z",
  type: "feed" as const,
})

describe("the menu to file a feed under a category", () => {
  const TITLE = "sidebar.feed_column.context_menu.add_feeds_to_category"
  const NEW = "sidebar.feed_column.context_menu.create_category"

  /** The items below "Move to category" in the menu of a list of entries. */
  const openMenu = async (props: Parameters<typeof useFeedActions>[0]) => {
    let items: FollowMenuItem[] = []
    const Probe = () => {
      items = useFeedActions(props) as FollowMenuItem[]
      return null
    }
    const root = createRoot(document.createElement("div"))
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      ),
    )
    const texts = items.filter((item) => item instanceof MenuItemText)
    const { submenu } = texts.find(({ label }) => label === TITLE)!
    const click = async (label: string) => {
      const item = submenu.find((item) => item instanceof MenuItemText && item.label === label)
      await act(async () => {
        ;(item as MenuItemText).click?.()
        await new Promise((resolve) => setTimeout(resolve))
      })
    }
    return { click, close: () => act(async () => root.unmount()) }
  }

  beforeAll(() => {
    vi.stubGlobal("React", React)
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    const feeds = ["a", "b", "c"].map((id): FeedModel => {
      const url = `https://example.com/${id}.xml`
      return { type: "feed", id, url, title: id } as FeedModel
    })
    useFeedStore.setState({ feeds: Object.fromEntries(feeds.map((feed) => [feed.id, feed])) })
    subscriptionActions.upsertManyInSession([
      follow("a", FeedViewType.Articles, "News"),
      follow("b", FeedViewType.Pictures, "Art"),
      follow("c", FeedViewType.Articles, "Tech"),
    ])
  })

  test("leaves it in its view, also in the list of all entries", async () => {
    const menu = await openMenu({ feedId: "a", view: FeedViewType.All, type: "entryList" })
    await menu.click("Tech")
    expect(batchUpdate).toHaveBeenLastCalledWith({ feedIds: ["a"], category: "Tech" })
    await menu.click("News")
    expect(batchUpdate).toHaveBeenLastCalledWith({ feedIds: ["a"], category: null })
    await menu.close()
  })

  test("leaves each of several feeds in its own", async () => {
    const menu = await openMenu({ feedId: "a", feedIds: ["a", "b"], view: FeedViewType.Articles })
    await menu.click("News")
    expect(batchUpdate).toHaveBeenLastCalledWith({ feedIds: ["a", "b"], category: "News" })
    await menu.close()
  })

  test("does so as well with a new category", async () => {
    const menu = await openMenu({ feedId: "a", view: FeedViewType.All, type: "entryList" })
    await menu.click(NEW)
    const { props } = present.mock.lastCall![0].content()
    await act(async () => props.onSubmit("Design"))
    expect(batchUpdate).toHaveBeenLastCalledWith({ feedIds: ["a"], category: "Design" })
    await menu.close()
  })
})
