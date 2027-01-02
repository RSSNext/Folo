import { beforeEach, describe, expect, it, vi } from "vitest"

const NOW = Date.parse("2026-12-27T10:00:00.000Z")
const HOUR = 60 * 60_000

describe("the clock of the server", () => {
  let clock: typeof import("./server-clock")
  let answer: (date?: string) => void

  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW + HOUR })
    vi.resetModules()
    clock = await import("./server-clock")
    clock.trackServerTime({
      addResponseInterceptor: (interceptor) => {
        answer = (date) => {
          const response = new Response(null, { headers: date === undefined ? {} : { date } })
          expect(interceptor({ response })).toBe(response)
        }
      },
    })
    return () => {
      vi.useRealTimers()
    }
  })

  /** The one of the device is an hour ahead, and so many milliseconds have passed. */
  const answerAfter = (passed: number) => answer(new Date(NOW + passed).toUTCString())

  it("is that of the device until an answer names another one", () => {
    const getAskedAt = clock.rememberMoment()
    vi.advanceTimersByTime(500)
    expect(clock.getServerNow()).toBe(NOW + HOUR + 500)

    answer()
    answer("soon")
    expect(clock.getServerNow()).toBe(NOW + HOUR + 500)
    expect(getAskedAt()).toBe(NOW + HOUR)
  })

  it("goes on from the last answer", () => {
    answerAfter(0)
    vi.advanceTimersByTime(90_000)
    expect(clock.getServerNow()).toBe(NOW + 90_000)

    // It names the time to the second
    vi.advanceTimersByTime(700)
    answerAfter(90_700)
    expect(clock.getServerNow()).toBe(NOW + 90_000)
  })

  it("does not care whether somebody sets that of the device", () => {
    answerAfter(0)
    vi.advanceTimersByTime(60_000)
    vi.setSystemTime(Date.now() - 24 * HOUR)
    vi.advanceTimersByTime(60_000)
    expect(clock.getServerNow()).toBe(NOW + 120_000)
  })

  it("goes on while the device sleeps", () => {
    answerAfter(0)
    // The time that the app runs stands still then
    vi.setSystemTime(Date.now() + 8 * HOUR)
    expect(clock.getServerNow()).toBe(NOW + 8 * HOUR)
  })

  describe("says when something was asked for", () => {
    it("by the answer to it, and not later than it was", () => {
      vi.advanceTimersByTime(10_300)
      const getAskedAt = clock.rememberMoment()
      vi.advanceTimersByTime(1200)
      answerAfter(11_500)
      expect(getAskedAt()).toBe(NOW + 11_000 - 1200)

      // Those to other requests change nothing about it
      vi.advanceTimersByTime(5000)
      answerAfter(16_500)
      expect(getAskedAt()).toBe(NOW + 16_000 - 6200)
    })

    it("also if somebody sets the clock of the device meanwhile", () => {
      const getAskedAt = clock.rememberMoment()
      vi.setSystemTime(Date.now() - 24 * HOUR)
      vi.advanceTimersByTime(2000)
      answerAfter(2000)
      expect(getAskedAt()).toBe(NOW)
    })

    it("also if the device sleeps before the answer is there", () => {
      const getAskedAt = clock.rememberMoment()
      vi.setSystemTime(Date.now() + 8 * HOUR)
      answerAfter(8 * HOUR)
      expect(getAskedAt()).toBe(NOW)
    })
  })
})
