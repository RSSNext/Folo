// @vitest-environment happy-dom

import { FeedViewType } from "@follow/constants"
import { apiContext, queryClientContext } from "@follow/store/context"
import type { UseEntriesReturn } from "@follow/store/entry/types"
import { useUnreadStore } from "@follow/store/unread/store"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useEntries } from "./atoms"

vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
})

vi.mock("react-native", () => import("@/src/test/react-native"))
vi.mock("react-native-reanimated", () => ({}))
vi.mock("@follow/database/services/collection", () => ({
  CollectionService: { deleteMany: async () => {}, upsertMany: async () => {} },
}))
vi.mock("@follow/database/services/entry", () => ({
  EntryService: { getEntryMany: async () => [], upsertMany: async () => {} },
}))
vi.mock("@follow/database/services/feed", () => ({
  FEED_EXTRA_DATA_KEYS: [],
  FeedService: { upsertMany: async () => {} },
}))
vi.mock("@/src/atoms/settings/general", () => ({
  useFetchEntriesSettings: () => ({ unreadOnly: false, sortOrder: "desc" }),
}))
vi.mock("@/src/constants/views", () => ({ views: [] }))
vi.mock("@/src/lib/error-parser", () => ({ toastFetchError: () => {} }))

const FIRST_LOAD = Date.parse("2026-12-27T00:00:00.000Z")
const MINUTE = 60_000

const item = (id: string) => ({
  read: false,
  view: FeedViewType.Articles,
  from: ["feed"],
  feeds: { type: "feed", id: "news", url: "https://news.example.com/feed.xml", title: "News" },
  entries: {
    id,
    guid: id,
    title: id,
    url: `https://news.example.com/${id}`,
    insertedAt: "2026-12-26T00:00:00.000Z",
    publishedAt: "2026-12-26T00:00:00.000Z",
  },
})

describe("useEntries", () => {
  const listEntries = vi.fn()
  let queryClient: QueryClient
  let root: Root
  let entries: UseEntriesReturn

  const List = () => {
    entries = useEntries({ viewId: FeedViewType.Articles })
    return null
  }
  const mount = () => {
    root = createRoot(document.createElement("div"))
    return act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <List />
        </QueryClientProvider>,
      )
      await vi.advanceTimersByTimeAsync(0)
    })
  }
  const pass = (milliseconds: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds)
    })

  beforeEach(() => {
    vi.useFakeTimers({ now: FIRST_LOAD })
    // The list agrees with the count, so it does not ask for the counts
    useUnreadStore.setState({ data: { news: 1 } })
    // An answer takes three seconds
    listEntries.mockReset().mockImplementation(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 3000)
      })
      return { code: 0, data: [item("entry-1")] }
    })
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    queryClientContext.provide(queryClient)
    apiContext.provide({ entries: { list: listEntries } } as never)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.useRealTimers()
  })

  it("knows when the list was asked for, also when it is shown again later", async () => {
    await mount()
    expect(entries.fetchedTime).toBeUndefined()

    await pass(4000)
    expect(entries.entriesIds).toEqual(["entry-1"])
    expect(entries.fetchedTime).toBe(FIRST_LOAD)

    // Changing tabs takes the list off the screen on Android. It is not loaded again then
    await act(async () => root.unmount())
    await pass(5 * MINUTE)
    await mount()
    expect(listEntries).toHaveBeenCalledTimes(1)
    expect(entries.fetchedTime).toBe(FIRST_LOAD)
  })

  it("starts over with a new time when the list is pulled down", async () => {
    await mount()
    await pass(MINUTE)
    const pulledAt = Date.now()
    await act(async () => void entries.refetch())
    expect(entries.fetchedTime).toBe(FIRST_LOAD)
    await pass(4000)
    expect(entries.fetchedTime).toBe(pulledAt)
  })
})
