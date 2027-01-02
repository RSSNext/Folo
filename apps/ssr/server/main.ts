import { fork } from "node:child_process"
import type { IncomingMessage } from "node:http"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"

import { env } from "@follow/shared/env.ssr"

import { API_LIMITS, boundFetch } from "./bound-fetch"
import { loadFiles } from "./files"
import { createHelper } from "./helper"
import type { HelperKind } from "./helper-process"
import type { Answer } from "./http"
import { sendAnswer, text, toAnswer, toRequest } from "./http"
import { describeError, log, logUncaughtErrors, sendConsoleToLog } from "./log"
import { createRoutes } from "./routes"
import { createWebAppPage } from "./web-app-page"
import { createWorker } from "./worker"

/** Pages that are made or wait at a time, as many here as in the process for the shared ones. */
const MAX_PAGES = 100
/** Preview pictures that are made or wait at a time. */
const MAX_PICTURES = 24
/** Bytes of answers that are made and that their readers have not taken yet. A page can have several MB. */
const MAX_UNSENT = 32 * 1024 * 1024
/** How long requests may still take once the server is told to stop; it then has ten seconds. */
const STOP_WITHIN = 8_000

sendConsoleToLog()
logUncaughtErrors()
boundFetch(API_LIMITS)
// A forgotten promise in one request is no reason to end all others
process.on("unhandledRejection", (reason) => {
  log("ERROR", "A promise was rejected and nobody listened", describeError(reason))
})

const answerAsWorker = createWorker({
  getWebAppPage: createWebAppPage(new URL("/", env.VITE_WEB_URL).href),
  fontFile: new URL("kose-font.ttf", import.meta.url),
})

let pages = 0
let unsent = 0
let stopping = false

const makePage = async (request: Request): Promise<Answer | "busy"> => {
  if (pages >= MAX_PAGES) return "busy"
  pages++
  try {
    return await toAnswer(await answerAsWorker(request))
  } finally {
    pages--
  }
}

const startHelper = (kind: HelperKind, execArgv: string[]) => () =>
  fork(fileURLToPath(new URL("index.mjs", import.meta.url)), [kind], {
    serialization: "advanced",
    stdio: ["ignore", "inherit", "pipe", "ipc"],
    execArgv,
  })
const sharedPages = createHelper({
  name: "shared pages",
  start: startHelper("pages", ["--max-old-space-size=160"]),
  limit: MAX_PAGES,
  // Two seconds longer than the API may take
  patience: API_LIMITS.timeLimit + 2_000,
})
const pictures = createHelper({
  name: "pictures",
  // 128 MB for the renderer, which is what a Worker has for everything
  start: startHelper("pictures", ["--max-old-space-size=192", "--wasm-max-mem-pages=2048"]),
  limit: MAX_PICTURES,
  patience: 30_000,
  idleAfter: 5 * 60_000,
})

// The page for signing up asks the API nothing. Who asked for it is only known when it is sent.
const { headers, ...emptyPage } = await toAnswer(
  await answerAsWorker(new Request("http://localhost/register")),
)
const answerRequest = createRoutes({
  answerFile: loadFiles(
    fileURLToPath(new URL("dist-external", import.meta.url)),
    "/dist-external/",
  ),
  makePage,
  askForSharedPage: async (request) => (unsent > MAX_UNSENT ? "busy" : sharedPages.ask(request)),
  askForPicture: pictures.ask,
  emptyPage: {
    ...emptyPage,
    headers: headers.filter(([name]) => name !== "x-handled-host"),
    isShared: true,
  },
})
// So that the first reader does not wait for the process to start
void sharedPages.ask(new Request("http://localhost/share/"))

const answer = async (incoming: IncomingMessage): Promise<Answer> => {
  if (incoming.url === "/health") return text(200, "OK")

  let request: Request
  try {
    request = toRequest(incoming)
  } catch {
    return text(400, "Bad request")
  }
  return answerRequest(request)
}

const server = createServer({ maxHeaderSize: 64 * 1024 }, async (req, res) => {
  try {
    const { isShared, ...answered } = await answer(req)
    // Somebody who has left does not close the connection once more
    if (!isShared && !res.destroyed) {
      const size = answered.body?.byteLength ?? 0
      unsent += size
      res.once("close", () => {
        unsent -= size
      })
    }
    // The proxy keeps its connections, and the server would wait for them to end
    if (stopping) res.setHeader("connection", "close")
    sendAnswer(res, answered)
  } catch (error) {
    log("ERROR", "A request failed", describeError(error))
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})

const port = Number(process.env.PORT) || 3000
server.listen(port, () => {
  log("INFO", "Listening", { port, api: process.env.API_ORIGIN ?? env.VITE_API_URL })
})

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    stopping = true
    log("INFO", "Stopping", { signal, pages, unsent })
    const stop = () => {
      sharedPages.stop()
      pictures.stop()
      process.exit()
    }
    server.close(stop)
    server.closeIdleConnections()
    setTimeout(stop, STOP_WITHIN)
  })
}
