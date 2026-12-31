import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueue } from "./queue"

describe("createQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Each takes a tenth of a second. */
  const prepare = (atWork: number) => {
    const begun: string[] = []
    const add = createQueue<{ name: string; until: number }>(atWork, async ({ name }) => {
      begun.push(name)
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    return {
      begun,
      add: (name: string, within = 10_000) => add({ name, until: Date.now() + within }),
    }
  }

  it("works on so many at a time, in turn", async () => {
    const { begun, add } = prepare(2)
    for (const name of ["a", "b", "c", "d", "e"]) add(name)
    expect(begun).toEqual(["a", "b"])

    await vi.advanceTimersByTimeAsync(100)
    expect(begun).toEqual(["a", "b", "c", "d"])
    await vi.advanceTimersByTimeAsync(100)
    expect(begun).toEqual(["a", "b", "c", "d", "e"])
  })

  it("leaves out what nobody waits for any more", async () => {
    const { begun, add } = prepare(1)
    add("a")
    add("b", 50)
    add("c", 99)
    add("d", 150)

    await vi.advanceTimersByTimeAsync(100)
    expect(begun).toEqual(["a", "d"])
  })

  it("goes on after one that fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const begun: string[] = []
    const add = createQueue<{ name: string; until: number }>(1, async ({ name }) => {
      begun.push(name)
      if (name === "a") throw new Error("broken")
    })
    for (const name of ["a", "b"]) add({ name, until: Number.POSITIVE_INFINITY })

    await vi.advanceTimersByTimeAsync(0)
    expect(begun).toEqual(["a", "b"])
    expect(logged).toHaveBeenCalledOnce()
  })

  it("begins at once when there was nothing to do", async () => {
    const { begun, add } = prepare(1)
    add("a")
    await vi.advanceTimersByTimeAsync(1000)
    add("b")
    expect(begun).toEqual(["a", "b"])
  })
})
