import type { ChildProcess } from "node:child_process"

import type { Answer } from "./http"
import { describeError, log } from "./log"

export interface ToHelper {
  id: number
  /** After this time nobody waits for the answer any more. */
  until: number
  request: { method: string; url: string; headers: [string, string][] }
}

export interface FromHelper {
  id: number
  answer: Answer
}

interface Options {
  /** What it does, for the log */
  name: string
  /** Starts the process. */
  start: () => ChildProcess
  /** How many requests it works on or has waiting at a time */
  limit: number
  /**
   * How long a request waits for its answer, in milliseconds. The process is ended when it has work and
   * gives no answer at all for that long.
   */
  patience: number
  /** After how long without work it is ended, in milliseconds. It stays if this is not given. */
  idleAfter?: number
}

interface Running {
  process: ChildProcess
  waiting: Map<number, (answer: Answer | null) => void>
  timer?: NodeJS.Timeout
}

/** A process that ends as soon as it starts is not started more often than this, in milliseconds. */
const RESTART_AFTER = 1000

/** Calls back later, without keeping the server alive for it. */
const later = (callback: () => void, delay: number) =>
  (setTimeout(callback, delay) as unknown as NodeJS.Timeout).unref()

/**
 * A process of its own for answers with something in them that anybody may have written, such as the
 * name, the icon or the entries of a feed. Such an answer can take a lot of time and memory. Whatever
 * it does to that process, everybody else can still sign in. The process starts when it is asked first.
 */
export const createHelper = ({ name, start, limit, patience, idleAfter }: Options) => {
  let running: Running | undefined
  let lastStart = Number.NEGATIVE_INFINITY
  let lastId = 0

  const startProcess = () => {
    lastStart = performance.now()
    const started: Running = { process: start(), waiting: new Map() }

    // What V8 has to say when it runs out of memory, for example, is not a line of JSON
    let said = ""
    started.process.stderr?.on("data", (text: Buffer) => {
      if (said.length < 2000) said += text
    })

    const end = (reason: string) => {
      if (running === started) running = undefined
      clearTimeout(started.timer)
      if (started.waiting.size > 0) {
        log("ERROR", "A process ended", { name, reason, lost: started.waiting.size, said })
      }
      for (const answer of started.waiting.values()) answer(null)
      started.waiting.clear()
    }

    started.process.on("message", ({ id, answer }: FromHelper) => {
      started.waiting.get(id)?.(answer)
      started.waiting.delete(id)
      if (running === started) watch(started)
    })
    started.process.on("close", (code, signal) => end(signal ?? `code ${code}`))
    started.process.on("error", (error) => {
      log("ERROR", "A process failed", { name, ...describeError(error) })
      started.process.kill("SIGKILL")
      end(error.message)
    })

    return started
  }

  const stop = (stopped: Running) => {
    if (running === stopped) running = undefined
    clearTimeout(stopped.timer)
    stopped.process.kill("SIGKILL")
  }

  /** To be called when the process gets its first work and after each answer. */
  const watch = (watched: Running) => {
    clearTimeout(watched.timer)
    const delay = watched.waiting.size > 0 ? patience : idleAfter
    if (delay !== undefined) watched.timer = later(() => stop(watched), delay)
  }

  return {
    /** The answer, null when there was none in time, or "busy". */
    ask: async ({ method, url, headers }: Request): Promise<Answer | "busy" | null> => {
      if (!running) {
        if (performance.now() - lastStart < RESTART_AFTER) return "busy"
        running = startProcess()
      }

      const current = running
      if (current.waiting.size >= limit) return "busy"

      const id = ++lastId
      const answer = new Promise<Answer | null>((resolve) => {
        current.waiting.set(id, resolve)
      })
      if (current.waiting.size === 1) watch(current)
      const until = Date.now() + patience
      const request = { method, url, headers: [...headers] }
      current.process.send({ id, until, request } satisfies ToHelper)

      const giveUp = later(() => {
        current.waiting.get(id)?.(null)
        current.waiting.delete(id)
      }, patience)
      try {
        return await answer
      } finally {
        clearTimeout(giveUp)
      }
    },
    stop: () => running && stop(running),
  }
}
