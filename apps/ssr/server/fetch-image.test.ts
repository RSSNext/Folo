import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { gzipSync } from "node:zlib"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { fetchImage } from "./fetch-image"

// The server of these tests is on this machine, which is otherwise refused
vi.mock("./public-address", async (importOriginal) => {
  const original = await importOriginal<typeof import("./public-address")>()
  return {
    ...original,
    isPublicAddress: (address: string) =>
      address === "127.0.0.1" || original.isPublicAddress(address),
  }
})

// Not about how fast it is: a busy machine can take seconds for a few megabytes
vi.setConfig({ testTimeout: 30_000 })

const MB = 1024 * 1024
const BOMB = gzipSync(Buffer.alloc(6 * MB))

describe("fetchImage", () => {
  let origin: string
  let asked: IncomingMessage[] = []
  const routes: Record<string, (res: ServerResponse) => void> = {
    "/icon.png": (res) => res.writeHead(200, { "content-type": "image/png" }).end("icon"),
    "/missing": (res) => res.writeHead(404, { "content-type": "text/html" }).end("no"),
    "/gzip": (res) =>
      res
        .writeHead(200, { "content-type": "image/svg+xml", "content-encoding": "gzip" })
        .end(gzipSync("<svg/>")),
    "/moved": (res) => res.writeHead(302, { location: "/icon.png" }).end("moved"),
    "/around": (res) => res.writeHead(302, { location: "/around" }).end(),
    "/inside": (res) => res.writeHead(302, { location: "http://10.0.0.1/icon.png" }).end(),
    "/inside-by-name": (res) => res.writeHead(302, { location: "http://localhost/" }).end(),
    "/file": (res) => res.writeHead(302, { location: "file:///etc/hosts" }).end(),
    "/large": (res) => res.writeHead(200).end(Buffer.alloc(6 * MB)),
    "/bomb": (res) => res.writeHead(200, { "content-encoding": "gzip" }).end(BOMB),
    "/slow": (res) => res.writeHead(200).write("a"),
    "/cut": (res) => {
      res.writeHead(200, { "content-length": "100" }).write("a")
      setTimeout(() => res.destroy(), 20)
    },
  }
  const server = createServer((req, res) => {
    asked.push(req)
    routes[req.url!]!(res)
  })

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  const get = (url: string, timeout = 20_000) => {
    asked = []
    return fetchImage(url.startsWith("/") ? origin + url : url, {
      headers: { Referer: "https://example.com" },
      timeout,
    })
  }

  it("gets a picture, also a compressed one and one that has moved", async () => {
    const icon = await get("/icon.png")
    expect([icon.status, icon.headers.get("content-type"), await icon.text()]).toEqual([
      200,
      "image/png",
      "icon",
    ])
    expect(asked[0]!.headers.referer).toBe("https://example.com")

    expect(await (await get("/gzip")).text()).toBe("<svg/>")
    expect(await (await get("/moved")).text()).toBe("icon")
  })

  it("reads one that is in the address itself", async () => {
    const icon = await get("data:image/png;base64,aWNvbg==")
    expect([icon.headers.get("content-type"), await icon.text()]).toEqual(["image/png", "icon"])
  })

  it("tells when there is none", async () => {
    expect((await get("/missing")).status).toBe(404)
  })

  it.each([
    "http://10.0.0.1/icon.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://2130706434/",
    "http://0x7f.1.2/",
    "http://localhost/",
    "/inside",
    "/inside-by-name",
    "file:///etc/hosts",
    "/file",
  ])("does not go to %s", async (url) => {
    await expect(get(url)).rejects.toMatchObject({ name: "NotPublicError" })
  })

  it("gives up on one that is too large, before and after it is unpacked", async () => {
    await expect(get("/large")).rejects.toThrow("too large")
    await expect(get("/bomb")).rejects.toThrow("too large")
  })

  it("gives up on one that never ends, moves in circles or is cut off", async () => {
    await expect(get("/slow", 100)).rejects.toThrow()
    await expect(get("/around")).rejects.toThrow("Too many redirects")
    expect(asked.filter(({ url }) => url === "/around")).toHaveLength(11)
    await expect(get("/cut")).rejects.toThrow()
  })
})
