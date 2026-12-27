import { Worker } from "node:worker_threads"

import { describe, expect, it, vi } from "vitest"

import { createDrawing } from "./drawing"

/** Does what the "SVG" says, and answers with it and the number of the thread. */
const THREAD = `
const { parentPort, threadId } = require("node:worker_threads")
parentPort.on("message", async (svg) => {
  const text = Buffer.from(svg).toString()
  if (text === "broken") throw new Error("unreachable")
  if (text === "endless") for (;;);
  if (text === "slow") await new Promise((resolve) => setTimeout(resolve, 100))
  parentPort.postMessage(Buffer.from(text + " " + threadId))
})
`

describe("createDrawing", () => {
  const prepare = () => {
    const start = vi.fn(() => new Worker(THREAD, { eval: true }))
    const draw = createDrawing({ start, timeLimit: 2500 })
    return {
      start,
      draw: async (svg: string) => {
        const [text, thread] = Buffer.from(await draw(new TextEncoder().encode(svg)))
          .toString()
          .split(" ")
        return { text, thread }
      },
    }
  }

  it("draws one after the other in one thread, which starts with the first", async () => {
    const { start, draw } = prepare()
    expect(start).not.toHaveBeenCalled()

    const done: string[] = []
    const pictures = await Promise.all(
      ["slow", "a", "b"].map(async (svg) => {
        const picture = await draw(svg)
        done.push(svg)
        return picture
      }),
    )
    expect(pictures.map(({ text }) => text)).toEqual(["slow", "a", "b"])
    expect(done).toEqual(["slow", "a", "b"])
    expect(start).toHaveBeenCalledOnce()
  })

  it.each([
    ["breaks the renderer", "broken", "unreachable"],
    ["never ends", "endless", "aborted"],
  ])("loses only the picture that %s", async (_, svg, message) => {
    const { start, draw } = prepare()
    const first = await draw("a")

    const [bad, next] = await Promise.allSettled([draw(svg), draw("b")])
    expect(bad).toMatchObject({ status: "rejected" })
    expect(String((bad as PromiseRejectedResult).reason)).toContain(message)
    expect(next).toMatchObject({ status: "fulfilled", value: { text: "b" } })
    expect((next as PromiseFulfilledResult<typeof first>).value.thread).not.toBe(first.thread)
    expect(start).toHaveBeenCalledTimes(2)
  })
})
