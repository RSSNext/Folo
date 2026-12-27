import { fork } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"

import { join } from "pathe"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { createHelper } from "./helper"
import type { Answer } from "./http"

/** Does what the address says, and answers with its own process number. */
const PROCESS = `
let turn = Promise.resolve()
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
process.on("message", async ({ id, request }) => {
  const { pathname } = new URL(request.url)
  if (pathname === "/crash") process.exit(3)
  if (pathname === "/loop") for (;;);
  if (pathname === "/wait") await wait(300)
  if (pathname === "/turn") await (turn = turn.then(() => wait(1000)))
  process.send({
    id,
    answer: { status: 200, headers: [["x-path", pathname], ...request.headers], body: Buffer.from(String(process.pid)) },
  })
})
process.on("disconnect", () => process.exit())
`

describe("createHelper", () => {
  let folder: string
  let started = 0
  let helper: ReturnType<typeof createHelper> | undefined

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "helper-"))
    writeFileSync(join(folder, "process.cjs"), PROCESS)
  })
  afterAll(() => rmSync(folder, { recursive: true }))
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true)
  })
  afterEach(() => {
    helper?.stop()
    vi.restoreAllMocks()
  })

  const prepare = ({
    patience = 30_000,
    idleAfter,
  }: { patience?: number; idleAfter?: number } = {}) => {
    started = 0
    helper = createHelper({
      name: "test",
      start: () => {
        started++
        return fork(join(folder, "process.cjs"), { serialization: "advanced", execArgv: [] })
      },
      limit: 3,
      patience,
      idleAfter,
    })
  }
  const ask = (path: string) =>
    helper!.ask(new Request(`http://localhost${path}`, { headers: { cookie: "a=1" } }))
  const processOf = (answer: Answer | "busy" | null) =>
    typeof answer === "object" && answer ? Buffer.from(answer.body!).toString() : answer

  it("answers each request with its own answer, all from one process", async () => {
    prepare()
    const answers = await Promise.all(["/wait", "/a", "/b"].map(ask))

    expect(answers.map((a) => (a as Answer).headers)).toEqual(
      ["/wait", "/a", "/b"].map((path) => [
        ["x-path", path],
        ["cookie", "a=1"],
      ]),
    )
    expect(new Set(answers.map(processOf)).size).toBe(1)
    expect(started).toBe(1)
  })

  it("refuses more than its limit at once, and only then", async () => {
    prepare()
    const waiting = ["/wait", "/wait", "/wait"].map(ask)
    expect(await ask("/a")).toBe("busy")

    await Promise.all(waiting)
    expect(processOf(await ask("/a"))).toMatch(/^\d+$/)
  })

  it("goes on after a request that ends the process, but not without a pause", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(5000)
    prepare()
    expect(await Promise.all([ask("/wait"), ask("/crash")])).toEqual([null, null])
    now.mockReturnValue(5999)
    expect(await ask("/a")).toBe("busy")

    now.mockReturnValue(6000)
    expect(processOf(await ask("/a"))).toMatch(/^\d+$/)
    expect(started).toBe(2)
  })

  it("lets nobody wait too long, but a slow process go on that gets something done", async () => {
    prepare({ patience: 2500 })
    // One after the other, each a second
    const [first, second, third] = await Promise.all(["/turn", "/turn", "/turn"].map(ask))
    expect(processOf(first!)).toMatch(/^\d+$/)
    expect(processOf(second!)).toBe(processOf(first!))
    expect(third).toBeNull()

    expect(processOf(await ask("/a"))).toBe(processOf(first!))
    expect(started).toBe(1)
  })

  it("ends a process that hangs", async () => {
    prepare({ patience: 2500 })
    expect(processOf(await ask("/a"))).toMatch(/^\d+$/)
    expect(await ask("/loop")).toBeNull()

    expect(processOf(await ask("/a"))).toMatch(/^\d+$/)
    expect(started).toBe(2)
  })

  it("ends a process that nobody needs, if it is told when", async () => {
    prepare({ idleAfter: 1500 })
    const first = processOf(await ask("/a"))
    await sleep(100)
    expect(processOf(await ask("/a"))).toBe(first)

    await vi.waitFor(() => expect(() => process.kill(Number(first), 0)).toThrow("ESRCH"), 10_000)
    expect(processOf(await ask("/a"))).not.toBe(first)
  })
})
