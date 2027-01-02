import { once } from "node:events"
import type { Worker } from "node:worker_threads"

interface Options {
  /** Starts the thread, which answers each SVG with a PNG and ends with an error when it cannot. */
  start: () => Worker
  /** How long one picture may take, in milliseconds. */
  timeLimit: number
}

/**
 * Draws one picture after the other, in a thread. Meanwhile the process goes on with the images of the
 * next ones, which would otherwise run into their deadline. A picture that breaks the renderer, or keeps
 * it busy without end, takes only the thread along, and the next picture gets a new one.
 */
export const createDrawing = ({ start, timeLimit }: Options) => {
  let thread: Worker | undefined
  let last: Promise<unknown> = Promise.resolve()

  const startThread = () => {
    const started = start()
    // Listened to below while it draws. An error at any other time must not end the process.
    started.on("error", () => {})
    return started
  }

  const drawNow = async (svg: Uint8Array<ArrayBuffer>): Promise<Uint8Array> => {
    const current = (thread ??= startThread())
    try {
      const answer = once(current, "message", { signal: AbortSignal.timeout(timeLimit) })
      current.postMessage(svg, [svg.buffer])
      return (await answer)[0]
    } catch (error) {
      thread = undefined
      void current.terminate()
      throw error
    }
  }

  return (svg: Uint8Array<ArrayBuffer>) => {
    const drawing = last.then(() => drawNow(svg))
    last = drawing.catch(() => {})
    return drawing
  }
}
