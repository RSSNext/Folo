import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"

import { basename, join } from "pathe"

const START_TIMEOUT = 90_000

interface DevToolsTarget {
  type: string
  url: string
  webSocketDebuggerUrl: string
}

const getFreePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const findWindow = async (port: number) => {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null)
  const targets = ((await response?.json()) ?? []) as DevToolsTarget[]
  return targets.find((target) => target.type === "page" && target.url.startsWith("app://"))
}

/** The value of an expression in the page, which may be a promise */
const evaluate = (target: DevToolsTarget, expression: string) =>
  new Promise<unknown>((resolve, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    socket.addEventListener("error", () => reject(new Error("Could not reach the page")))
    socket.addEventListener("open", () => {
      const params = { awaitPromise: true, expression, returnByValue: true }
      socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params }))
    })
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data))
      if (message.id !== 1) return
      socket.close()
      if (message.error || message.result.exceptionDetails) reject(new Error(String(data)))
      else resolve(message.result.result.value)
    })
  })

/** The executable of a packaged build, which is a .app bundle on macOS */
const getExecutable = (appPath: string) =>
  appPath.endsWith(".app") ? join(appPath, "Contents/MacOS", basename(appPath, ".app")) : appPath

/**
 * Starts a packaged build on a profile of its own and lists what goes wrong: the window must show
 * the app, and the app protocol must serve the pages that come with the app and those of an
 * update, but no other file. A wrong path would leave an empty window that no update reaches.
 */
export const checkStart = async ({ appPath }: { appPath: string }) => {
  // Characters that paths write differently from addresses
  const profile = await mkdtemp(join(tmpdir(), "folo start é #1 100%25 "))
  const port = await getFreePort()
  const args = [
    `--remote-debugging-port=${port}`,
    // The key of the cookie store is the installed app's, and macOS asks before it gives it away
    "--use-mock-keychain",
  ]
  // The sandbox needs rights that a build machine does not give
  if (process.platform === "linux") args.push("--no-sandbox", "--password-store=basic")
  const app = spawn(getExecutable(appPath), args, {
    env: { ...process.env, FOLO_E2E_USER_DATA_DIR: profile },
    stdio: "inherit",
  })
  let exited: string | undefined
  app.on("error", (error) => (exited = error.message))
  app.on("exit", (code, signal) => (exited = `exit code ${code}, signal ${signal}`))

  try {
    const deadline = Date.now() + START_TIMEOUT
    let page: DevToolsTarget | undefined
    let isShown = false
    while (!isShown) {
      if (exited) return [`The app ended: ${exited}`]
      if (Date.now() > deadline) {
        return [page ? `The window stayed empty: ${page.url}` : "The app opened no window"]
      }
      await sleep(500)
      page = await findWindow(port)
      if (!page) continue
      // Fails while the page is loading
      isShown = await evaluate(page, `document.querySelector("#root").childElementCount > 0`).then(
        Boolean,
        () => false,
      )
    }

    const updated = join(profile, "render/start-check/page.txt")
    const other = join(profile, "other.txt")
    await mkdir(join(updated, ".."), { recursive: true })
    await Promise.all([updated, other].map((file) => writeFile(file, "start check")))
    const getStatus = (file: string) => {
      const address = `app://folo.is${pathToFileURL(file).pathname}`
      return evaluate(page!, `fetch(${JSON.stringify(address)}).then(({ status }) => status)`)
    }

    const problems: string[] = []
    const updatedStatus = await getStatus(updated)
    if (updatedStatus !== 200) problems.push(`A page of an update got ${updatedStatus}, not 200`)
    const otherStatus = await getStatus(other)
    if (otherStatus !== 404) problems.push(`Another file got ${otherStatus}, not 404`)
    return problems
  } finally {
    app.kill()
    for (let waited = 0; !exited && waited < 10_000; waited += 200) await sleep(200)
    // Windows keeps files for a moment after the app has ended
    await rm(profile, { force: true, maxRetries: 10, recursive: true, retryDelay: 500 }).catch(
      () => {},
    )
  }
}
