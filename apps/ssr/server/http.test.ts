import type { RequestListener } from "node:http"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import type { Answer } from "./http"
import { sendAnswer, toAnswer, toRequest } from "./http"

const servers: ReturnType<typeof createServer>[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

/** Sends a request exactly as given, which `fetch` would not do. */
const ask = async (
  listener: RequestListener,
  { path = "/", method = "GET", headers = {} as Record<string, string | string[]> } = {},
) => {
  const server = createServer(listener)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo

  return new Promise<{ status?: number; headers: NodeJS.Dict<string | string[]>; body: string }>(
    (resolve, reject) => {
      request({ host: "127.0.0.1", port, path, method, headers, agent: false }, async (res) => {
        const chunks: Buffer[] = []
        for await (const chunk of res) chunks.push(chunk)
        const body = Buffer.concat(chunks).toString()
        resolve({ status: res.statusCode, headers: res.headers, body })
      })
        .on("error", reject)
        .end()
    },
  )
}

describe("toRequest", () => {
  const read = async (options: Parameters<typeof ask>[1]) => {
    let seen: Request | undefined
    await ask((req, res) => {
      seen = toRequest(req)
      res.end()
    }, options)
    return seen!
  }

  it("keeps the address, the method and the headers", async () => {
    const { url, method, headers } = await read({
      path: "/share/feeds/1?view=1",
      method: "HEAD",
      headers: { host: "app.folo.is", cookie: "a=1; b=2" },
    })

    expect(url).toBe("http://localhost/share/feeds/1?view=1")
    expect(method).toBe("HEAD")
    expect(headers.get("host")).toBe("app.folo.is")
    expect(headers.get("cookie")).toBe("a=1; b=2")
  })

  it("does not take the first part of a path for a host", async () => {
    const { url } = await read({ path: "//evil.example/share" })
    expect(url).toBe("http://localhost//evil.example/share")
  })

  it.each([
    ["an address of another host", { path: "http://evil.example/" }],
    ["no path", { path: "*", method: "OPTIONS" }],
    ["a method that is not allowed", { method: "TRACE" }],
  ])("throws for %s", async (_, options) => {
    let failed = false
    await ask((req, res) => {
      try {
        toRequest(req)
      } catch {
        failed = true
      }
      res.end()
    }, options)
    expect(failed).toBe(true)
  })
})

describe("toAnswer and sendAnswer", () => {
  const send = async (response: Response, options?: Parameters<typeof ask>[1]) => {
    const answer = await toAnswer(response)
    return ask((_req, res) => sendAnswer(res, answer), options)
  }

  it("sends the status, the headers and the length of the body", async () => {
    const { status, headers, body } = await send(
      new Response("Nicht da: ü", { status: 404, headers: { "x-a": "1" } }),
    )
    expect(status).toBe(404)
    expect(headers["x-a"]).toBe("1")
    expect(headers["content-length"]).toBe("12")
    expect(body).toBe("Nicht da: ü")
  })

  it("keeps cookies apart", async () => {
    const response = new Response("")
    response.headers.append("set-cookie", "a=1; Path=/")
    response.headers.append("set-cookie", "b=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT")
    const { headers } = await send(response)
    expect(headers["set-cookie"]).toEqual([
      "a=1; Path=/",
      "b=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT",
    ])
  })

  it("sends a redirect without a body", async () => {
    const { status, headers, body } = await send(
      new Response(null, { status: 301, headers: { location: "/share/feeds/1" } }),
    )
    expect({ status, location: headers.location, body }).toEqual({
      status: 301,
      location: "/share/feeds/1",
      body: "",
    })
  })

  it("tells the size of a file that is only asked about", async () => {
    const answer: Answer = { status: 200, headers: [["content-length", "5"]], body: null }
    const { headers, body } = await ask((_req, res) => sendAnswer(res, answer), { method: "HEAD" })
    expect({ size: headers["content-length"], body }).toEqual({ size: "5", body: "" })
  })
})
