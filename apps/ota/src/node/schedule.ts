export interface Schedule {
  /** The job is due whenever the time since 1970 is a multiple of this, plus `offsetMs`. */
  everyMs: number
  offsetMs?: number
  /** When the job last ended well, as kept beyond the end of the process. */
  readLastRun: () => Promise<Date | null>
  /** Does the job, and keeps the time when it ended well. */
  run: () => Promise<void>
  /** A job that failed is tried again after this time, or when it is due again if that is sooner. */
  retryMs: () => number
}

/** The last time at or before `now` at which the job was due. */
export const lastDue = (
  now: number,
  { everyMs, offsetMs = 0 }: Pick<Schedule, "everyMs" | "offsetMs">,
) => Math.floor((now - offsetMs) / everyMs) * everyMs + offsetMs

/**
 * Runs a job by the clock: once for each time it is due, and never twice at the same time. If it was
 * due while the process did not run, it runs at the start, once, however often it was missed.
 */
export const startSchedule = (schedule: Schedule) => {
  let timer: NodeJS.Timeout | undefined
  let isStopped = false
  let running = Promise.resolve()

  const wait = (ms: number) => {
    if (!isStopped) {
      timer = setTimeout(
        () => {
          running = tick()
        },
        Math.max(0, ms),
      )
    }
  }

  const tick = async () => {
    const now = Date.now()
    const due = lastDue(now, schedule)
    const next = due + schedule.everyMs
    try {
      // A time that has not come yet, or none at all, is from a clock that was wrong.
      const lastRun = (await schedule.readLastRun())?.getTime() ?? Number.NaN
      if (!(lastRun >= due && lastRun <= now)) {
        await schedule.run()
      }
      wait(next - Date.now())
    } catch (error) {
      console.error("A job failed:", error)
      wait(Math.min(next - Date.now(), schedule.retryMs()))
    }
  }

  running = tick()

  return {
    /** Starts nothing any more, and ends when what runs has ended. */
    async stop() {
      isStopped = true
      clearTimeout(timer)
      await running
    },
  }
}
