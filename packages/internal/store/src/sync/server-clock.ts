/**
 * What time it is at the server.
 *
 * The clock of a device can be days off, and somebody may set it at any time. So a time of the
 * server is only compared with another one of the server, and each of its answers names one, to
 * the second. A browser shows it to the web app only if the server allows that. As long as no
 * answer has named any, the clock of the device has to do.
 */

interface Moment {
  /** Grows with each one, as neither of the other two tells for sure which was first */
  order: number
  /** By the clock of the device */
  time: number
  /** For how long the app runs. Nobody can set this, but it may stand still while a device sleeps */
  ticks: number
}

interface ServerClockClient {
  addResponseInterceptor: (interceptor: (ctx: { response: Response }) => Response) => unknown
}

let lastAnswer: (Moment & { serverTime: number }) | null = null
let moments = 0

const getMoment = (): Moment => ({
  order: moments++,
  time: Date.now(),
  ticks: performance.now(),
})

/** Note what time the answers to this client name. */
export const trackServerTime = (client: ServerClockClient) => {
  client.addResponseInterceptor(({ response }) => {
    const serverTime = Date.parse(response.headers.get("date") ?? "")
    if (!Number.isNaN(serverTime)) lastAnswer = { ...getMoment(), serverTime }
    return response
  })
}

/** Whichever says less was set back meanwhile, or stood still. */
const getTimeBetween = (from: Moment, to: Moment) =>
  Math.max(to.time - from.time, to.ticks - from.ticks)

const toServerTime = (moment: Moment) => {
  if (!lastAnswer) return moment.time
  return moment.order < lastAnswer.order
    ? lastAnswer.serverTime - getTimeBetween(moment, lastAnswer)
    : lastAnswer.serverTime + getTimeBetween(lastAnswer, moment)
}

export const getServerNow = () => toServerTime(getMoment())

/** What time it was at the server when the clock of the device said this, if nobody set it since. */
export const fromDeviceTime = (time: number) => getServerNow() - (Date.now() - time)

/** Whether that is the time of the server indeed, and not that of the device for want of it. */
export const isServerTimeKnown = () => lastAnswer !== null

/** What this returns says how long ago that was. */
export const startTimer = () => {
  const start = getMoment()
  return () => getTimeBetween(start, getMoment())
}

/**
 * Remember when something is asked for. Once the answer is there, what this returns says what
 * time it was at the server then. That is at most a second early, and as long as the answer took
 * to arrive, but never late.
 */
export const rememberMoment = () => {
  const moment = getMoment()
  return () => toServerTime(moment)
}
