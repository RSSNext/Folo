import type { IncomingHttpHeaders } from "node:http"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { __DEV__: false, ELECTRON: false }))
vi.mock("@fastify/request-context", () => ({
  requestContext: {
    get: () => ({ headers: { host: "app.example", "x-folo-client-address": "203.0.113.9" } }),
  },
}))

describe("whom the API is asked for", () => {
  let asked: { url?: string; headers: IncomingHttpHeaders }[] = []
  const server = createServer(({ url, headers }, res) => {
    asked.push({ url, headers })
    res.writeHead(200, { "content-type": "application/json" }).end('{"code":0,"data":{}}')
  })
  let origin: string

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })
  afterEach(() => {
    asked = []
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  const askBoth = async () => {
    const { createApiFetch, createFollowClient } = await import("./api-client")
    await createApiFetch()("/better-auth/get-providers")
    await createFollowClient().api.feeds.get({ id: "1" })
    expect(asked.map(({ url }) => url)).toEqual(["/better-auth/get-providers", "/feeds?id=1"])
    return asked.map(({ headers }) => headers["cf-connecting-ip"])
  }

  it("names the visitor to the API in the server's own network", async () => {
    vi.stubEnv("API_ORIGIN", origin)
    vi.stubEnv("VITE_API_URL", "https://api.example")
    expect(await askBoth()).toEqual(["203.0.113.9", "203.0.113.9"])
  })

  // Cloudflare says it on the way there, and turns away who says it to Cloudflare
  it("does not to the public one", async () => {
    vi.stubEnv("VITE_API_URL", origin)
    expect(await askBoth()).toEqual([undefined, undefined])
  })
})
