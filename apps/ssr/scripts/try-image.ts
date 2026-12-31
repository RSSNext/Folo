import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

// Runs an image of the server as it runs in production, with no rights, nothing to write to and as much
// memory as it has there, and has it make one answer of each kind: tsx scripts/try-image.ts <image>
//
// A page that cannot be made is sent without its content, and an icon that cannot be drawn is left out. So
// it is not enough that there is an answer.

const image = process.argv[2]
if (!image) throw new Error("Which image?")

const TITLE = "A feed to try the image with"
const ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFhoAAAAASUVORK5CYII="

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim()

const check = (what: string, isRight: boolean) => {
  console.info(`${isRight ? "Right" : "WRONG"}: ${what}`)
  if (!isRight) throw new Error(`Wrong: ${what}`)
}

// Stands in for the API, so that this depends on nothing but the image
const api = createServer((_, res) => {
  const feed = {
    type: "feed",
    id: "1",
    url: "https://example.com/feed.xml",
    siteUrl: "https://example.com",
    title: TITLE,
    description: "",
    image: ICON,
  }
  const data = { feed, entries: [], subscriptionCount: 1, readCount: 1 }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data }))
})
await new Promise<void>((resolve) => api.listen(0, resolve))
const { port } = api.address() as AddressInfo

const container = docker(
  "run",
  "--detach",
  "--publish=127.0.0.1::3000",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--memory=512m",
  "--add-host=host.docker.internal:host-gateway",
  `--env=API_ORIGIN=http://host.docker.internal:${port}`,
  image,
)

try {
  const origin = `http://${docker("port", container, "3000").split("\n")[0]}`
  const ask = async (path: string) => {
    const response = await fetch(origin + path)
    const body = Buffer.from(await response.arrayBuffer())
    return { status: response.status, type: response.headers.get("content-type"), body }
  }
  const isUp = () =>
    ask("/health").then(
      ({ status }) => status === 200,
      () => false,
    )

  let tries = 0
  while (!(await isUp()) && ++tries < 100) await sleep(100)
  check("it starts", tries < 100)

  const signUp = String((await ask("/register")).body)
  const file = /\/dist-external\/[^"]+\.js/.exec(signUp)?.[0]
  check(
    "the page for signing up names a file that is there",
    !!file && (await ask(file)).status === 200,
  )

  const shared = String((await ask("/share/feeds/1")).body)
  check("the page of a feed has its title", shared.includes(`<title>${TITLE} | Folo</title>`))

  const { type, body } = await ask("/og/feed/1")
  check(
    "the feed has a preview picture",
    type === "image/png" && body.subarray(1, 4).toString() === "PNG" && body.length > 50_000,
  )

  check(
    "it had nothing to complain about",
    !/"level":"(?:WARN|ERROR)"/.test(docker("logs", container)),
  )
  docker("stop", "-t", "10", container)
  const exitCode = docker("inspect", "--format={{.State.ExitCode}}", container)
  check("it stops when it is told to", exitCode === "0")
} finally {
  console.info(docker("logs", container))
  docker("rm", "--force", "--volumes", container)
  api.close()
}
