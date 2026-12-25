import { FeedViewType } from "@follow/constants"
import { useFeedStore } from "@follow/store/feed/store"
import type { FeedModel } from "@follow/store/feed/types"
import { useFeedsGroupedData } from "@follow/store/subscription/hooks"
import { useSubscriptionStore } from "@follow/store/subscription/store"
import type { SubscriptionModel } from "@follow/store/subscription/types"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest"

const view = FeedViewType.Articles

const follow = (feeds: { id: string; siteUrl?: string; category?: string }[]) => {
  useFeedStore.setState({
    feeds: Object.fromEntries(
      feeds.map(({ id, siteUrl }) => [
        id,
        { type: "feed", id, url: `https://example.com/${id}.xml`, siteUrl } as FeedModel,
      ]),
    ),
  })
  useSubscriptionStore.setState((state) => ({
    data: Object.fromEntries(
      feeds.map(({ id, category }) => [
        id,
        { type: "feed", feedId: id, view, category: category ?? null } as SubscriptionModel,
      ]),
    ),
    feedIdByView: { ...state.feedIdByView, [view]: new Set(feeds.map(({ id }) => id)) },
  }))
}

describe("what the column shows", () => {
  let root: Root | null = null

  const render = async <T,>(useValue: () => T) => {
    const values: T[] = []
    const Probe = () => {
      values.push(useValue())
      return null
    }
    root = createRoot(document.createElement("div"))
    await act(async () => root?.render(<Probe />))
    return { last: () => values.at(-1) }
  }

  beforeAll(() => {
    ;(globalThis as typeof globalThis & { React: typeof React }).React = React
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    useFeedStore.setState(useFeedStore.getInitialState())
    useSubscriptionStore.setState(useSubscriptionStore.getInitialState())
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = null
  })

  test("groups feeds by their site, and has those whose site is not known on their own", async () => {
    follow([
      { id: "a", siteUrl: "https://www.example.com/a" },
      { id: "b", siteUrl: "https://blog.example.com" },
      { id: "filed", category: "Tech" },
      { id: "imported" },
      { id: "imported-too" },
    ])

    expect((await render(() => useFeedsGroupedData(view, true))).last()).toEqual({
      "Example.com": ["a", "b"],
      Tech: ["filed"],
      imported: ["imported"],
      "imported-too": ["imported-too"],
    })
  })
})
