import { FeedViewType } from "@follow/constants"
import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { queryClientContext } from "../../context"
import { refreshEntriesHead } from "./hooks"
import { entrySyncServices } from "./store"

vi.mock("@follow/database/services/entry", () => ({ EntryService: {} }))

const page = (...ids: string[]) =>
  ({ data: ids.map((id) => ({ entries: { id } })), requestedAt: 1 }) as unknown as Awaited<
    ReturnType<typeof entrySyncServices.fetchEntries>
  >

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
})
