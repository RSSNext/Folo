import dayjs from "dayjs"
import localizedFormat from "dayjs/plugin/localizedFormat"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"

import { RelativeDay } from "./index"

const { t } = vi.hoisted(() => ({ t: (key: string) => key }))

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t }) }))
vi.mock("~/atoms/settings/general", () => ({ useGeneralSettingSelector: () => "en" }))
vi.mock("~/atoms/settings/ui", () => ({ useUISettingKey: () => "default" }))

dayjs.extend(localizedFormat)

const TODAY = "time.today"
const YESTERDAY = "time.yesterday"

// Group headings pass the end of the day
const endOfDay = (year: number, month: number, day: number) =>
  new Date(year, month - 1, day, 23, 59, 59, 999)

describe("RelativeDay", () => {
  let root: Root
  let container: HTMLElement

  beforeAll(() => {
    ;(globalThis as typeof globalThis & { React: typeof React }).React = React
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  const render = (...dates: Date[]) =>
    act(async () => {
      root.render(
        dates.map((date) => (
          <p key={date.getTime()}>
            <RelativeDay plain date={date} />
          </p>
        )),
      )
    })
  const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms))
  const labels = () => [...container.querySelectorAll("p")].map((node) => node.textContent)

  test.each([
    ["4 seconds", new Date(2027, 0, 2, 23, 59, 56)],
    ["half a second", new Date(2027, 0, 2, 23, 59, 59, 500)],
  ])("updates at midnight when mounted %s before it", async (_, now) => {
    vi.setSystemTime(now)
    await render(endOfDay(2027, 1, 2), endOfDay(2027, 1, 1))
    expect(labels()).toEqual([TODAY, YESTERDAY])

    const untilMidnight = new Date(2027, 0, 3).getTime() - now.getTime()
    await advance(untilMidnight - 1)
    expect(labels()).toEqual([TODAY, YESTERDAY])

    await advance(1)
    expect(labels()).toEqual([YESTERDAY, "Jan 1, 2027"])
  })

  test("keeps updating on the following days and then stops", async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 12))
    await render(endOfDay(2027, 1, 2))

    await advance(12 * 3600 * 1000)
    expect(labels()).toEqual([YESTERDAY])
    expect(vi.getTimerCount()).toBe(1)

    await advance(24 * 3600 * 1000)
    expect(labels()).toEqual(["Jan 2, 2027"])
    expect(vi.getTimerCount()).toBe(0)
  })

  test("shows yesterday across a daylight saving change", async () => {
    vi.stubEnv("TZ", "America/New_York")
    // March 14, 2027 has 23 hours
    vi.setSystemTime(new Date(2027, 2, 15, 12))
    expect(new Date(2027, 2, 15).getTime() - new Date(2027, 2, 14).getTime()).toBe(23 * 3600 * 1000)

    await render(endOfDay(2027, 3, 14))
    expect(labels()).toEqual([YESTERDAY])
  })

  test("schedules the rest of the wait when the timer fires early", async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 23, 59, 56))
    await render(endOfDay(2027, 1, 2))

    // Put the clock 5 ms behind the timer
    vi.setSystemTime(new Date(2027, 0, 2, 23, 59, 55, 995))
    await advance(4000)
    expect(labels()).toEqual([TODAY])

    await advance(5)
    expect(labels()).toEqual([YESTERDAY])
  })

  test("waits only until the next midnight for a far future date", async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 12))
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    await render(endOfDay(2028, 1, 2))

    const delays = setTimeoutSpy.mock.calls.map(([, delay]) => delay)
    expect(delays).toContain(12 * 3600 * 1000)
    expect(Math.max(...delays.map((delay) => delay ?? 0))).toBe(12 * 3600 * 1000)
    expect(labels()).toEqual(["Jan 2, 2028"])
  })

  test("keeps its timer when rendered again with an equal date and clears it on unmount", async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 12))
    await render(endOfDay(2027, 1, 2))
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")

    await render(endOfDay(2027, 1, 2))
    expect(clearTimeoutSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)

    await act(async () => root.render(null))
    expect(vi.getTimerCount()).toBe(0)
  })
})
