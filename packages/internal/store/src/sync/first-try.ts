import { getServerNow, isServerTimeKnown, rememberMoment, startTimer } from "./server-clock"
import type { SyncAction } from "./types"

/**
 * What is written down before a change is sent for the first time.
 *
 * Without an answer nobody knows whether it arrived. If it did, another device may have changed the
 * same thing since, and to send it again would undo that. So when the first try was a while ago, the
 * change log is asked what became of it.
 */
export interface FirstTry {
  /** The highest sync id that was known. What was logged later has a higher one */
  after: number
  /** When that was, by the clock of the server. Not known in a browser that is not shown it */
  at?: number
  /** What the kind of change has to add: things that it was about then */
  ids?: string[]
  /** … or when it was made, by the clock of the server */
  madeAt?: number
}

/** Another device can hardly have changed the same thing sooner than this. */
const ASK_CHANGE_LOG_AFTER_MS = 60_000
/** The database of the server, which dates the change log, has a clock of its own. */
const SERVER_CLOCKS_TOLERANCE_MS = 5000

/** More about the first tries that were made since the start of the app. */
const timers = new WeakMap<
  FirstTry,
  {
    getTimeSince: () => number
    /** When it was, reckoned back from the last answer */
    getTime: () => number
  }
>()

export const startFirstTry = (
  after: number,
  details?: Pick<FirstTry, "ids" | "madeAt">,
): FirstTry => {
  const firstTry = { after, ...(isServerTimeKnown() && { at: getServerNow() }), ...details }
  timers.set(firstTry, { getTimeSince: startTimer(), getTime: rememberMoment() })
  return firstTry
}

/** It was before the last start of the app, or so long ago that the answer has to be looked for. */
export const isLongAgo = (firstTry: FirstTry) => {
  const timer = timers.get(firstTry)
  return !timer || timer.getTimeSince() > ASK_CHANGE_LOG_AFTER_MS
}

/** The rows of the change log that may be of the change. Older ones are of somebody else. */
export const getActionsSince = <T extends Pick<SyncAction, "id" | "createdAt">>(
  firstTry: FirstTry,
  actions: T[],
) => {
  // What was noted is too late if the clock of the device was set forward right before
  const times = [firstTry.at, isServerTimeKnown() ? timers.get(firstTry)?.getTime() : undefined]
  const time = Math.min(...times.filter((time) => time !== undefined))
  // Without any of them the ids have to do
  const earliest = Number.isFinite(time) ? time - SERVER_CLOCKS_TOLERANCE_MS : 0
  return actions.filter(
    ({ id, createdAt }) => id > firstTry.after && Date.parse(createdAt) >= earliest,
  )
}
