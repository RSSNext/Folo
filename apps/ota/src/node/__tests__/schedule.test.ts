import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { Schedule } from "../schedule"
import { startSchedule } from "../schedule"

const MINUTE = 60_000
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-27T08:02:00Z") })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const begin = (
  lastRun: string | null,
  work?: (run: number) => unknown,
  more?: Partial<Schedule>,
) => {
  let last = lastRun === null ? null : new Date(`2026-12-27T${lastRun}Z`)
  const runs: string[] = []
  const schedule = startSchedule({
    everyMs: 5 * MINUTE,
    readLastRun: async () => last,
    async run() {
      runs.push(new Date().toISOString().slice(5, 19))
      await work?.(runs.length)
      last = new Date()
    },
    retryMs: () => MINUTE,
    ...more,
  })
  return { runs, schedule, pass: (ms: number) => vi.advanceTimersByTimeAsync(ms) }
}

it("makes up for the times it missed, once, and goes on by the clock", async () => {
  const { runs, pass } = begin("07:41:00")
  await pass(9 * MINUTE)
  expect(runs).toEqual(["12-27T08:02:00", "12-27T08:05:00", "12-27T08:10:00"])
})

it("does nothing at the start if it has run since it was due", async () => {
  const { runs, pass } = begin("08:00:00")
  await pass(2 * MINUTE)
  expect(runs).toEqual([])
  await pass(MINUTE)
  expect(runs).toEqual(["12-27T08:05:00"])
})

it.each([null, "08:30:00", "not a time"])(
  "runs at the start if it last ran at %s",
  async (last) => {
    const { runs, pass } = begin(last)
    await pass(0)
    expect(runs).toEqual(["12-27T08:02:00"])
  },
)

it("tries again after an error, and then goes by the clock again", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  const { runs, pass } = begin(null, (run) => {
    if (run === 1 || run === 4) {
      throw new Error("It failed")
    }
  })
  await pass(14 * MINUTE)
  expect(runs).toEqual(
    ["08:02", "08:03", "08:05", "08:10", "08:11", "08:15"].map((time) => `12-27T${time}:00`),
  )
  expect(error).toHaveBeenCalledTimes(2)
})

it("tries again no later than it is due", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const fail = () => {
    throw new Error("It failed")
  }
  const { runs, pass } = begin(null, fail, { retryMs: () => 60 * MINUTE })
  await pass(9 * MINUTE)
  expect(runs).toEqual(["12-27T08:02:00", "12-27T08:05:00", "12-27T08:10:00"])
})

it("does not run twice at the same time", async () => {
  const { runs, pass } = begin(null, (run) => run === 1 && sleep(7 * MINUTE))
  await pass(9 * MINUTE)
  // What was due at 08:05 is done with the run that ended after it.
  expect(runs).toEqual(["12-27T08:02:00", "12-27T08:10:00"])
})

it("runs at a time of the day", async () => {
  const { runs, pass } = begin("03:17:02", undefined, {
    everyMs: 24 * 60 * MINUTE,
    offsetMs: (3 * 60 + 17) * MINUTE,
  })
  await pass(48 * 60 * MINUTE)
  expect(runs).toEqual(["12-28T03:17:00", "12-29T03:17:00"])
})

it("starts nothing any more when it is stopped between two runs", async () => {
  const { runs, schedule, pass } = begin("08:00:00")
  await pass(0)
  await schedule.stop()
  await pass(60 * MINUTE)
  expect(runs).toEqual([])
})

it("stops when what runs has ended, and starts nothing any more", async () => {
  const { runs, schedule, pass } = begin(null, () => sleep(MINUTE))
  const stopped = vi.fn()
  await pass(0)
  void schedule.stop().then(stopped)
  await pass(MINUTE - 1)
  expect(stopped).not.toHaveBeenCalled()
  await pass(1)
  expect(stopped).toHaveBeenCalledOnce()
  await pass(60 * MINUTE)
  expect(runs).toHaveLength(1)
})
