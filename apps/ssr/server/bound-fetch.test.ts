import type { ServerResponse } from "node:http"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { boundFetch } from "./bound-fetch"

// Not about how fast it is: a busy machine can take seconds for the first answer
vi.setConfig({ testTimeout: 30_000 })

describe("boundFetch", () => {
  const routes: Record<string, (res: ServerResponse) => void> = {
    "/feed": (res) =>
      res.writeHead(201, { "content-type": "application/json", "x-a": "1" }).end('{"code":0}'),
    "/nothing": (res) => res.writeHead(204).end(),
    "/just": (res) => res.end(Buffer.alloc(1000)),
    "/large": (res) => {
      res.write(Buffer.alloc(600))
      res.end(Buffer.alloc(401))
    },
    "/silent": () => {},
    "/slow": (res) => res.write("a"),
  }
  const server = createServer((req, res) => routes[req.url!]!(res))
  let origin: string

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(() => vi.unstubAllGlobals())
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  const prepare = (timeLimit = 20_000) => {
    vi.stubGlobal("fetch", globalThis.fetch)
    boundFetch({ timeLimit, sizeLimit: 1000 })
  }

  it("changes nothing about an answer that is in time and not too large", async () => {
    prepare()
    const response = await fetch(`${origin}/feed`)
    expect([response.status, response.headers.get("x-a")]).toEqual([201, "1"])
    expect(await response.json()).toEqual({ code: 0 })

    expect((await fetch(`${origin}/nothing`)).status).toBe(204)
    expect((await (await fetch(`${origin}/just`)).arrayBuffer()).byteLength).toBe(1000)
  })

  it("reads no more than it is allowed to", async () => {
    prepare()
    const response = await fetch(`${origin}/large`)
    await expect(response.text()).rejects.toThrow("more than 1000 bytes")
  })

  it("gives up on an answer that does not come, or does not end", async () => {
    prepare(500)
    const read = async (path: string) => (await fetch(`${origin}${path}`)).text()
    await expect(read("/silent")).rejects.toMatchObject({ name: "TimeoutError" })
    await expect(read("/slow")).rejects.toMatchObject({ name: "TimeoutError" })
  })

  it("still lets the one who asks give up earlier", async () => {
    prepare()
    const controller = new AbortController()
    const answer = fetch(`${origin}/silent`, { signal: controller.signal })
    controller.abort()
    await expect(answer).rejects.toMatchObject({ name: "AbortError" })
  })
})
