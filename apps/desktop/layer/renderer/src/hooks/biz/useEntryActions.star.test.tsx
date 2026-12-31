import { FeedViewType } from "@follow/constants"
import { useEntryStore } from "@follow/store/entry/store"
import type { EntryModel } from "@follow/store/entry/types"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, test, vi } from "vitest"

import { COMMAND_ID } from "~/modules/command/commands/id"

import { EntryActionMenuItem, useEntryActions } from "./useEntryActions"

// The auth client needs the API URL of a real build
vi.mock("~/lib/auth", () => ({}))
vi.mock("~/queries/billing", () => ({ useBillingStatus: () => ({}) }))
vi.mock("~/modules/command/hooks/use-command", () => ({
  getCommand: (id: string) => ({ id, label: { title: id }, run: () => {} }),
  useCommands: () => ({}),
  useRunCommandFn: () => () => () => {},
}))
vi.mock("~/modules/command/hooks/use-command-binding", () => ({ useCommandShortcuts: () => ({}) }))
vi.mock("~/modules/customize-toolbar/hooks", () => ({ useToolbarOrderMap: () => new Map() }))
vi.mock("./useRouteParams", () => ({ useRouteParams: () => ({}) }))

test("offers a star for an entry of a feed, but none for a mail, as the server takes none", async () => {
  vi.stubGlobal("React", React)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const date = new Date("2026-10-01T00:00:00.000Z")
  const entry = { guid: "guid", insertedAt: date, publishedAt: date, read: false } as EntryModel
  useEntryStore.setState({
    data: {
      entry: { ...entry, id: "entry", feedId: "feed-1" },
      mail: { ...entry, id: "mail", feedId: null, inboxHandle: "inbox-1" },
    },
  })

  const isHidden: Record<string, boolean | undefined> = {}
  const Probe = ({ id }: { id: string }) => {
    const items = useEntryActions({ entryId: id, view: FeedViewType.Articles })
    const star = items.find(
      (item): item is EntryActionMenuItem =>
        item instanceof EntryActionMenuItem && item.id === COMMAND_ID.entry.star,
    )
    isHidden[id] = !star || star.hide
    return null
  }
  const root = createRoot(document.createElement("div"))
  await act(async () =>
    root.render(
      <>
        <Probe id="entry" />
        <Probe id="mail" />
      </>,
    ),
  )
  expect(isHidden).toEqual({ entry: false, mail: true })
  await act(async () => root.unmount())
})
