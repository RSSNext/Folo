import { fork } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { createHelper } from "./helper"
import type { Answer } from "./http"

// Processes take a while to start on a busy machine
vi.setConfig({ testTimeout: 30_000 })

/** Does what the address says, and answers with its own process number. */
const PROCESS = `
const held = []
process.on("message", async ({ id, request }) => {
  const { pathname } = new URL(request.url)
  if (pathname === "/crash") process.exit(3)
  if (pathname === "/loop") for (;;);
  if (pathname === "/wait") await new Promise((resolve) => setTimeout(resolve, 300))
  if (pathname === "/hold") await new Promise((resolve) => held.push(resolve))
  if (pathname === "/release") held.shift()()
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
  /** How each process ended: its code and its signal */
  let ends: Promise<unknown[]>[] = []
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
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** From here on time only passes when a test says so, however long the processes take. */
  const holdTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })

  const prepare = ({
    patience = 30_000,
    idleAfter,
  }: { patience?: number; idleAfter?: number } = {}) => {
    started = 0
    ends = []
    helper = createHelper({
      name: "test",
      start: () => {
        started++
        const child = fork(join(folder, "process.cjs"), {
          serialization: "advanced",
          execArgv: [],
        })
        ends.push(once(child, "exit"))
        return child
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
    const paths = ["/hold", "/a", "/release"]
    const answers = await Promise.all(paths.map(ask))

    expect(answers.map((a) => (a as Answer).headers)).toEqual(
      paths.map((path) => [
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
    holdTime()
    prepare({ patience: 1000 })
    const [first, second] = ["/hold", "/hold"].map(ask)
    vi.advanceTimersByTime(900)
    await ask("/release")
    const process = processOf((await first)!)
    expect(process).toMatch(/^\d+$/)
    vi.advanceTimersByTime(100)
    expect(await second).toBeNull()

    // It answered since they asked, so it goes on until that is as long ago
    vi.advanceTimersByTime(899)
    expect(processOf(await ask("/a"))).toBe(process)
    expect(started).toBe(1)
  })

  it("ends a process that hangs", async () => {
    holdTime()
    prepare({ patience: 1000 })
    const process = processOf(await ask("/a"))
    const hanging = ask("/loop")
    vi.advanceTimersByTime(1000)
    expect(await hanging).toBeNull()
    expect(await ends[0]).toEqual([null, "SIGKILL"])

    const next = processOf(await ask("/a"))
    expect(next).toMatch(/^\d+$/)
    expect(next).not.toBe(process)
  })

  it("ends a process that nobody needs, if it is told when", async () => {
    holdTime()
    prepare({ idleAfter: 1500 })
    const process = processOf(await ask("/a"))
    for (let times = 0; times < 2; times++) {
      vi.advanceTimersByTime(1499)
      expect(processOf(await ask("/a"))).toBe(process)
    }

    vi.advanceTimersByTime(1500)
    expect(await ends[0]).toEqual([null, "SIGKILL"])
    expect(processOf(await ask("/a"))).not.toBe(process)
  })
})
