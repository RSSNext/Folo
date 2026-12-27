import type { ServerResponse } from "node:http"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { boundFetch } from "./bound-fetch"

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
    vi.stubGlobal("fetch", globalThis.fetch)
    boundFetch({ timeLimit: 300, sizeLimit: 1000 })
  })
  afterAll(() => {
    vi.unstubAllGlobals()
    server.closeAllConnections()
    server.close()
  })

  it("changes nothing about an answer that is in time and not too large", async () => {
    const response = await fetch(`${origin}/feed`)
    expect([response.status, response.headers.get("x-a")]).toEqual([201, "1"])
    expect(await response.json()).toEqual({ code: 0 })

    expect((await fetch(`${origin}/nothing`)).status).toBe(204)
    expect((await (await fetch(`${origin}/just`)).arrayBuffer()).byteLength).toBe(1000)
  })

  it("reads no more than it is allowed to", async () => {
    const response = await fetch(`${origin}/large`)
    await expect(response.text()).rejects.toThrow("more than 1000 bytes")
  })

  it("gives up on an answer that does not come, or does not end", async () => {
    await expect(fetch(`${origin}/silent`)).rejects.toMatchObject({ name: "TimeoutError" })
    const response = await fetch(`${origin}/slow`)
    await expect(response.text()).rejects.toMatchObject({ name: "TimeoutError" })
  })

  it("still lets the one who asks give up earlier", async () => {
    const controller = new AbortController()
    const answer = fetch(`${origin}/silent`, { signal: controller.signal })
    controller.abort()
    await expect(answer).rejects.toMatchObject({ name: "AbortError" })
  })
})
