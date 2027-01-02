import { writeFileSync } from "node:fs"

import { API_LIMITS, boundFetch } from "./bound-fetch"
import type { FromHelper, ToHelper } from "./helper"
import { toAnswer } from "./http"
import { logUncaughtErrors, sendConsoleToLog } from "./log"
import { createQueue } from "./queue"
import { createWorker } from "./worker"

/**
 * `atWork` is how many requests it works on at a time, the others wait. When the memory of the container
 * runs out, the kernel ends the process with the highest score first, so the server itself last.
 */
const KINDS = {
  // Most of its time a page waits for the API
  pages: { atWork: 8, oomScore: 500 },
  // Pictures are drawn one by one anyway, and each holds its icon several times over: three of the
  // largest that are taken add about 100 MB to the 240 MB that the process needs
  pictures: { atWork: 3, oomScore: 900 },
}
export type HelperKind = keyof typeof KINDS

/** The process at the other end of helper.ts. */
export const runHelper = (kind: HelperKind) => {
  const { atWork, oomScore } = KINDS[kind]

  sendConsoleToLog()
  logUncaughtErrors()
  boundFetch(API_LIMITS)
  try {
    writeFileSync("/proc/self/oom_score_adj", String(oomScore))
  } catch {
    // Not on Linux
  }

  const answer = createWorker({
    getWebAppPage: () => Promise.reject(new Error("The server itself answers with that page")),
    fontFile: new URL("kose-font.ttf", import.meta.url),
  })

  const add = createQueue<ToHelper>(atWork, async ({ id, request }) => {
    const message: FromHelper = {
      id,
      answer: await toAnswer(await answer(new Request(request.url, request))),
    }
    // Until it has left: a large answer needs many turns of the event loop for that, which the next
    // page would not let it have
    await new Promise((resolve) => process.send!(message, undefined, undefined, resolve))
  })
  process.on("message", add)
  // The server is gone
  process.on("disconnect", () => process.exit())
}
