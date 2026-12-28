import { expect, it } from "vitest"

import type { ListUnderWay } from "./lists-under-way"
import { noteReads, noteStars, withListUnderWay } from "./lists-under-way"

it("tells a list only what comes while it is under way, also if it fails", async () => {
  const lists: ListUnderWay[] = []
  noteReads(["before"], true)
  await withListUnderWay(async (list) => {
    lists.push(list)
    noteReads(["meanwhile"], true)
  })
  await expect(
    withListUnderWay(async (list) => {
      lists.push(list)
      noteStars(["meanwhile"])
      throw new Error("offline")
    }),
  ).rejects.toThrow("offline")
  noteReads(["after"], true)
  noteStars(["after"])

  expect(lists).toEqual([
    { reads: new Map([["meanwhile", true]]), stars: new Set() },
    { reads: new Map(), stars: new Set(["meanwhile"]) },
  ])
})
