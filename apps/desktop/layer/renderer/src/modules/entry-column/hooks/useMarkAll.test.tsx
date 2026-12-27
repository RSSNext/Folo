import { FeedViewType } from "@follow/constants"
import { jotaiStore } from "@follow/utils"
import { Provider } from "jotai"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { beforeEach, describe, expect, test, vi } from "vitest"

import { useSnapEntryList } from "./useEntryIdListSnap"
import { markSeenByRoute } from "./useMarkAll"

const { markSeenAsRead } = vi.hoisted(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  return { markSeenAsRead: vi.fn() }
})

vi.mock("@follow/store/unread/store", () => ({ unreadSyncService: { markSeenAsRead } }))
vi.mock("@follow/store/subscription/getter", () => ({
  getCategoryFeedIds: (category: string) => (category === "folder-daily" ? ["news", "tech"] : []),
}))
vi.mock("~/atoms/settings/general", () => ({
  getGeneralSettings: () => ({ hidePrivateSubscriptionsInTimeline: true }),
}))

const Column = ({ entryIds, fetchedTime }: { entryIds: string[]; fetchedTime?: number }) => {
  useSnapEntryList(entryIds, fetchedTime)
  return null
}

describe("markSeenByRoute", () => {
  const show = async (entryIds: string[], fetchedTime?: number) => {
    const root = createRoot(document.createElement("div"))
    await act(async () => {
      root.render(
        <Provider store={jotaiStore}>
          <Column entryIds={entryIds} fetchedTime={fetchedTime} />
        </Provider>,
      )
    })
  }

  beforeEach(() => {
    markSeenAsRead.mockReset()
  })

  test.each([
    ["a view", { feedId: "all", isAllFeeds: true }, undefined],
    ["a feed", { feedId: "news" }, { feedIdList: ["news"] }],
    ["a folder", { feedId: "folder-daily" }, { feedIdList: ["news", "tech"] }],
    ["a list", { feedId: "list-1", listId: "1" }, { listId: "1" }],
    ["an inbox", { feedId: "inbox-1", inboxId: "1" }, { inboxId: "1" }],
  ])("marks %s by the list on the screen and its time", async (_, route, filter) => {
    await show(["entry-1", "entry-2"], 1000)
    await markSeenByRoute({ view: FeedViewType.Articles, ...route })

    expect(markSeenAsRead.mock.calls).toEqual([
      [
        {
          view: FeedViewType.Articles,
          excludePrivate: true,
          ...(filter && { filter }),
          entryIds: ["entry-1", "entry-2"],
          fetchedTime: 1000,
        },
      ],
    ])
  })

  test("marks only what is above an entry of the list", async () => {
    await show(["entry-1", "entry-2"], 1000)
    const side = { entryId: "entry-2", position: "above", sortOrder: "desc" } as const
    await markSeenByRoute({ view: FeedViewType.Articles, feedId: "news" }, side)

    expect(markSeenAsRead.mock.calls[0]![0]).toMatchObject({
      entryIds: ["entry-1", "entry-2"],
      fetchedTime: 1000,
      side,
    })
  })
})
