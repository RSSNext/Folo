import { FeedViewType } from "@follow/constants"
import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { queryClientContext } from "../../context"
import { refreshEntriesHead } from "./hooks"
import { entrySyncServices } from "./store"

vi.mock("@follow/database/services/entry", () => ({ EntryService: {} }))

const pageOf = (requestedAt: number, ...ids: string[]) =>
  ({ data: ids.map((id) => ({ entries: { id } })), requestedAt }) as unknown as Awaited<
    ReturnType<typeof entrySyncServices.fetchEntries>
  >
const page = (...ids: string[]) => pageOf(1, ...ids)

describe("refreshEntriesHead", () => {
  const client = new QueryClient()
  const fetchEntries = vi.spyOn(entrySyncServices, "fetchEntries")
  const getKey = (view: FeedViewType) => ["entries", undefined, undefined, undefined, view, 20]
  const getIds = (view: FeedViewType) =>
    client
      .getQueryData<{ pages: ReturnType<typeof page>[] }>(getKey(view))
      ?.pages.flatMap(({ data }) => data?.map(({ entries }) => entries.id))
  const { Articles, Pictures, Videos } = FeedViewType

  beforeEach(() => {
    client.clear()
    queryClientContext.provide(client)
    fetchEntries.mockReset().mockImplementation(async ({ view }) => page(`new-${view}`, `${view}`))
    for (const view of [Articles, Pictures, Videos]) {
      client.setQueryData(getKey(view), { pages: [page(`${view}`)], pageParams: [undefined] })
    }
    // Two of them are on the screen
    const stops = [Articles, Videos].map((view) =>
      new InfiniteQueryObserver(client, {
        queryKey: getKey(view),
        queryFn: () => page(),
        initialPageParam: undefined,
        getNextPageParam: () => {},
        staleTime: Number.POSITIVE_INFINITY,
      }).subscribe(() => {}),
    )
    return () => {
      for (const stop of stops) stop()
    }
  })

  it("fetches the lists on the screen that are of a view", async () => {
    await refreshEntriesHead({ views: [Pictures, Videos] })
    expect(getIds(Videos)).toEqual([`new-${Videos}`, `${Videos}`])
    expect(fetchEntries).toHaveBeenCalledTimes(1)
  })

  it("fetches all lists on the screen if it is not known where new entries came", async () => {
    await refreshEntriesHead({})
    expect(getIds(Articles)).toEqual([`new-${Articles}`, `${Articles}`])
    expect(getIds(Videos)).toEqual([`new-${Videos}`, `${Videos}`])
    expect(getIds(Pictures)).toEqual([`${Pictures}`])
    expect(fetchEntries).toHaveBeenCalledTimes(2)
  })

  describe("goes by when the server was asked for the edge of a list", () => {
    const MINUTE = 60_000
    const since = Date.parse("2026-12-27T10:00:00.000Z")

    it("and leaves one alone that has the new entries", async () => {
      client.setQueryData(getKey(Articles), {
        pages: [pageOf(since + 6 * MINUTE, `${Articles}`)],
        pageParams: [undefined],
      })
      await refreshEntriesHead({ views: [Articles], since })
      expect(fetchEntries).not.toHaveBeenCalled()
    })

    // The cache notes when a list has changed, by the clock of the device
    it.each([
      { name: "with a clock that is ahead", at: since + 60 * MINUTE },
      { name: "though one has scrolled down since", at: since + 6 * MINUTE, further: "older" },
    ])("and fetches one that does not have them, $name", async ({ at, further }) => {
      const pages = [pageOf(since - MINUTE, `${Articles}`)]
      if (further) pages.push(pageOf(at, further))
      client.setQueryData(
        getKey(Articles),
        { pages, pageParams: Array.from({ length: pages.length }) },
        { updatedAt: at },
      )
      await refreshEntriesHead({ views: [Articles], since })
      expect(getIds(Articles)?.slice(0, 2)).toEqual([`new-${Articles}`, `${Articles}`])
    })

    it("which is the end of a list with the oldest first", async () => {
      const queryKey = [...getKey(Articles), ...Array.from({ length: 5 }), "asc"]
      const queryFn = vi.fn(async () => page("new"))
      const load = (lastRequestedAt: number) =>
        client.setQueryData(queryKey, {
          pages: [pageOf(since - 60 * MINUTE, "old"), pageOf(lastRequestedAt)],
          pageParams: [undefined, "old"],
        })
      load(since + 6 * MINUTE)
      const stop = new InfiniteQueryObserver(client, {
        queryKey,
        queryFn,
        initialPageParam: undefined as string | undefined,
        getNextPageParam: () => "old",
        staleTime: Number.POSITIVE_INFINITY,
      }).subscribe(() => {})

      await refreshEntriesHead({ views: [Articles], since })
      expect(queryFn).not.toHaveBeenCalled()

      load(since - MINUTE)
      await refreshEntriesHead({ views: [Articles], since })
      expect(queryFn).toHaveBeenCalledTimes(1)
      stop()
    })
  })
})
