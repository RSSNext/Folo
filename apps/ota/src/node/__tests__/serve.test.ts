import { once } from "node:events"
import type { IncomingMessage, RequestOptions } from "node:http"
import { Agent, request as sendHttp } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { ServiceOptions } from "../serve"
import { createService } from "../serve"

type Service = ReturnType<typeof createService>

const running: Service[] = []
const ports = new WeakMap<Service, number>()
const bytes = (text: string) => new TextEncoder().encode(text)

const start = async (options: Partial<ServiceOptions>) => {
  const service = createService({
    fetch: () => new Response("ok"),
    refuse: (status, message) => Response.json({ error: message }, { status }),
    origin: "https://service.test",
    mostRequests: 3,
    mostBodyBytes: 1000,
    mostOpenBodyBytes: 2500,
    receiveMs: 5000,
    idleMs: 5000,
    ...options,
  })
  running.push(service)
  service.server.listen(0, "127.0.0.1")
  await once(service.server, "listening")
  ports.set(service, (service.server.address() as AddressInfo).port)
  return service
}

/** Sends a request. `all` has what came of the answer, also when it broke off. */
const send = (service: Service, options: RequestOptions & { body?: string | Uint8Array } = {}) => {
  const { body, ...rest } = options
  const sent = sendHttp({ port: ports.get(service), host: "127.0.0.1", agent: false, ...rest })
  const received = once(sent, "response").then(([response]) => response as IncomingMessage)
  received.catch(() => {})
  sent.on("error", () => {})
  sent.end(body)
  return {
    sent,
    received,
    async all() {
      const response = await received
      const chunks: Buffer[] = []
      let isWhole = true
      try {
        for await (const chunk of response) {
          chunks.push(chunk as Buffer)
        }
      } catch {
        isWhole = false
      }
      const { statusCode: status, headers } = response
      return { status, headers, text: Buffer.concat(chunks).toString(), isWhole }
    },
  }
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop(0)))
  vi.restoreAllMocks()
})

describe("a request", () => {
  it("gets to the Worker as it was sent", async () => {
    let seen: unknown
    const service = await start({
      async fetch(request) {
        const { url, method, headers, cf } = request
        seen = { url, method, one: headers.get("x-one"), host: headers.get("host"), cf }
        return new Response(await request.text(), { status: 201 })
      },
    })
    const { status, text } = await send(service, {
      method: "POST",
      path: "/a%20b?c=d&c=e",
      headers: { "x-one": ["1", "2"], host: "elsewhere.test", "cf-ipcountry": "jp" },
      body: "漢字",
    }).all()

    expect({ status, text }).toEqual({ status: 201, text: "漢字" })
    expect(seen).toEqual({
      url: "https://service.test/a%20b?c=d&c=e",
      method: "POST",
      one: "1, 2",
      host: "elsewhere.test",
      cf: { country: "JP" },
    })
  })

  it("has the country that the proxy tells before that of the last hop, if it is one", async () => {
    const service = await start({
      fetch: ({ cf }) => new Response(String((cf as { country?: string }).country)),
    })
    const countryOf = async (headers: Record<string, string>) =>
      (await send(service, { headers }).all()).text

    expect(await countryOf({ "x-folo-client-country": "CN", "cf-ipcountry": "US" })).toBe("CN")
    expect(await countryOf({ "x-folo-client-country": "nowhere" })).toBe("undefined")
    expect(await countryOf({})).toBe("undefined")
  })

  it.each([{ method: "TRACE" }, { path: "http://other.test/" }, { method: "OPTIONS", path: "*" }])(
    "is refused if there can be no such one: %o",
    async (options) => {
      const fetch = vi.fn(() => new Response("ok"))
      const service = await start({ fetch })

      expect((await send(service, options).all()).status).toBe(400)
      expect(fetch).not.toHaveBeenCalled()
      expect((await send(service).all()).text).toBe("ok")
    },
  )

  it.each([{ "content-length": 1001 }, { "transfer-encoding": "chunked" }])(
    "is refused if its body is too large: %o",
    async (headers) => {
      const service = await start({ fetch: async (request) => new Response(await request.text()) })
      const upload = (size: number) =>
        send(service, { method: "POST", headers, body: "x".repeat(size) }).all()

      expect((await upload(1001)).status).toBe(413)
      if ("transfer-encoding" in headers) {
        expect((await upload(1000)).text).toHaveLength(1000)
      }
    },
  )

  it.each(["with its length", "in chunks"])(
    "is turned away when there is no room for its body beside the others, sent %s",
    async (way) => {
      const held: (() => void)[] = []
      const service = await start({
        async fetch(request) {
          const { length } = await request.text()
          await new Promise<void>((resolve) => {
            held.push(resolve)
          })
          return new Response(String(length))
        },
        mostRequests: 10,
        mostBodyBytes: 1_000_000,
        mostOpenBodyBytes: 2_500_000,
      })
      const upload = async (size: number) => {
        const headers = way === "in chunks" ? { "transfer-encoding": "chunked" } : {}
        const body = "x".repeat(size)
        const { status, text } = await send(service, { method: "POST", headers, body }).all()
        return status === 200 ? Number(text) : status
      }
      const first = [upload(1_000_000), upload(1_000_000)]
      await vi.waitFor(() => expect(held).toHaveLength(2))

      expect(await upload(1_000_000)).toBe(503)
      const small = [upload(200_000), upload(200_000), upload(200_000), upload(200_000)]
      await vi.waitFor(() => expect(held).toHaveLength(6))
      held.splice(0).forEach((finish) => finish())
      expect(await Promise.all(first)).toEqual([1_000_000, 1_000_000])
      expect(await Promise.all(small)).toEqual([200_000, 200_000, 200_000, 200_000])

      const next = upload(1_000_000)
      await vi.waitFor(() => expect(held).toHaveLength(1))
      held[0]!()
      expect(await next).toBe(1_000_000)
    },
  )

  it("takes its room before it is there, and gives it back when the client leaves", async () => {
    const service = await start({
      fetch: async (request) => new Response(String((await request.text()).length)),
      mostBodyBytes: 1_000_000,
      mostOpenBodyBytes: 1_500_000,
    })
    const body = "x".repeat(1_000_000)
    const slow = sendHttp({
      port: ports.get(service),
      host: "127.0.0.1",
      agent: false,
      method: "POST",
      headers: { "content-length": body.length },
    })
    slow.on("error", () => {})
    slow.write("x")
    await vi.waitFor(() => expect(service.openRequests()).toBe(1))
    expect((await send(service, { method: "POST", body }).all()).status).toBe(503)

    slow.destroy()
    await vi.waitFor(() => expect(service.openRequests()).toBe(0))
    expect((await send(service, { method: "POST", body }).all()).text).toBe("1000000")
  })

  it("may have a body that the Worker does not look at", async () => {
    const service = await start({
      fetch: () => new Response("no", { status: 401 }),
      mostBodyBytes: 50_000_000,
      mostOpenBodyBytes: 50_000_000,
    })
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const upload = (size: number) =>
      send(service, { agent, method: "POST", body: new Uint8Array(size) }).all()

    for (const size of [10, 20_000_000, 10]) {
      expect(await upload(size)).toMatchObject({ status: 401, text: "no", isWhole: true })
    }
    agent.destroy()
  })

  it("ends its connection if the rest of its body does not come", async () => {
    const service = await start({ fetch: () => new Response("no", { status: 401 }) })
    const agent = new Agent({ keepAlive: true })
    const connectionAfter = async (body: string, length: number) => {
      const sent = sendHttp({
        port: ports.get(service),
        host: "127.0.0.1",
        agent,
        method: "POST",
        headers: { "content-length": length },
      })
      sent.on("error", () => {})
      sent.write(body)
      const [response] = (await once(sent, "response")) as [IncomingMessage]
      response.resume()
      return [response.statusCode, response.headers.connection]
    }

    expect(await connectionAfter("all", 3)).toEqual([401, "keep-alive"])
    expect(await connectionAfter("a part", 100)).toEqual([401, "close"])
    agent.destroy()
  })

  it("is turned away at once when too many are open, unless it asks for the health", async () => {
    const held: (() => void)[] = []
    const service = await start({
      fetch: ({ url }) =>
        url.endsWith("/held")
          ? new Promise((resolve) => {
              held.push(() => resolve(new Response("later")))
            })
          : new Response("now"),
      health: () => new Response("well"),
    })
    const statusNow = async () => (await send(service, { path: "/now" }).all()).status
    const requests = [1, 2, 3].map(() => send(service, { path: "/held" }))
    await vi.waitFor(() => expect(held).toHaveLength(3))

    expect(await statusNow()).toBe(503)
    expect((await send(service, { path: "/health?x" }).all()).text).toBe("well")

    // The client has gone, and what it asked for is still being worked on.
    requests[0]!.sent.destroy()
    await sleep(30)
    expect(await statusNow()).toBe(503)
    held[0]!()
    await vi.waitFor(async () => expect(await statusNow()).toBe(200))

    held.forEach((finish) => finish())
    expect((await requests[1]!.all()).text).toBe("later")
  })

  it("is turned away until the service is ready", async () => {
    let whyNotReady: string | undefined = "Not yet"
    const service = await start({ whyNotReady: () => whyNotReady })

    expect(await send(service).all()).toMatchObject({ status: 503, text: '{"error":"Not yet"}' })
    whyNotReady = undefined
    expect((await send(service).all()).status).toBe(200)
  })
})

describe("an answer", () => {
  it("goes out with its headers, and with its length if that is known", async () => {
    const service = await start({
      fetch() {
        const headers = new Headers({ "x-one": "1" })
        headers.append("set-cookie", "a=1")
        headers.append("set-cookie", "b=2")
        return new Response("漢字", { status: 418, headers })
      },
    })
    const answer = await send(service).all()

    expect(answer).toMatchObject({ status: 418, text: "漢字" })
    expect(answer.headers).toMatchObject({
      "x-one": "1",
      "set-cookie": ["a=1", "b=2"],
      "content-length": "6",
    })
    expect(await send(service, { method: "HEAD" }).all()).toMatchObject({ status: 418, text: "" })
  })

  it("goes out part by part, each as soon as it is there", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const service = await start({
      fetch: () =>
        new Response(
          new ReadableStream({
            start(given) {
              controller = given
            },
          }),
        ),
    })
    const response = await send(service).received
    const parts = response[Symbol.asyncIterator]()

    for (const text of ["one", "two", "three"]) {
      controller.enqueue(bytes(text))
      expect(String((await parts.next()).value)).toBe(text)
    }
    controller.close()
    expect((await parts.next()).done).toBe(true)
  })

  it("is made no faster than the client takes it", async () => {
    let parts = 0
    const service = await start({
      fetch: () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              parts += 1
              controller.enqueue(new Uint8Array(100_000))
            },
          }),
        ),
    })
    const response = await send(service).received
    response.pause()
    let before = -1
    for (let look = 0; look < 40 && before !== parts; look += 1) {
      before = parts
      await sleep(50)
    }

    expect(parts).toBe(before)
    expect(parts).toBeLessThan(500)
  })

  it("is no longer made when the client has gone", async () => {
    const cancel = vi.fn()
    let signal!: AbortSignal
    const service = await start({
      fetch(request) {
        ;({ signal } = request)
        return new Response(
          new ReadableStream({ start: (controller) => controller.enqueue(bytes("one")), cancel }),
        )
      },
    })
    const { sent, received } = send(service)
    await received
    expect(signal.aborted).toBe(false)
    sent.destroy()

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    expect(signal.aborted).toBe(true)
    await vi.waitFor(() => expect(service.openRequests()).toBe(0))
  })

  it("is let go when the client has gone before it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const cancel = vi.fn()
    const signals: AbortSignal[] = []
    const service = await start({
      fetch: ({ url, signal }) =>
        new Promise((resolve, reject) => {
          signals.push(signal)
          signal.addEventListener("abort", () => {
            if (url.endsWith("/late")) {
              resolve(new Response(new ReadableStream({ cancel })))
            } else {
              reject(signal.reason as Error)
            }
          })
        }),
    })
    const requests = ["/late", "/never"].map((path) => send(service, { path }))
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    requests.forEach(({ sent }) => sent.destroy())

    await vi.waitFor(() => expect(service.openRequests()).toBe(0))
    expect(cancel).toHaveBeenCalledOnce()
    expect(error).not.toHaveBeenCalled()
  })

  it("breaks off for the client when it breaks off", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    let parts = 0
    const service = await start({
      fetch: ({ url }) =>
        url.endsWith("/short")
          ? new Response("four", { headers: { "content-length": "10" } })
          : new Response(
              new ReadableStream({
                async pull(controller) {
                  await sleep(5)
                  parts += 1
                  if (parts > 2) {
                    throw new Error("It broke")
                  }
                  controller.enqueue(bytes("part"))
                },
              }),
            ),
    })

    expect(await send(service).all()).toMatchObject({ text: "partpart", isWhole: false })
    await expect(send(service, { path: "/short" }).all()).rejects.toThrow("socket hang up")
    expect(error).toHaveBeenCalledTimes(2)
  })

  it("is an error when the Worker fails, and the next one is not", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const service = await start({
      fetch({ url }) {
        if (url.endsWith("/bad")) {
          throw new Error("It failed")
        }
        return new Response("ok")
      },
    })

    expect(await send(service, { path: "/bad" }).all()).toMatchObject({
      status: 500,
      text: '{"error":"Internal error"}',
    })
    expect(error).toHaveBeenCalledOnce()
    expect((await send(service).all()).text).toBe("ok")
  })
})

describe("stop", () => {
  it("waits for the open requests and for the work they left", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const done: string[] = []
    const hasBegun = vi.fn()
    const service = await start({
      async fetch(_request, context) {
        hasBegun()
        context.waitUntil(Promise.reject(new Error("This work failed")))
        context.waitUntil(sleep(400).then(() => done.push("the work after it")))
        await sleep(200)
        done.push("the answer")
        return new Response("ok")
      },
    })
    const agent = new Agent({ keepAlive: true })
    const answer = send(service, { agent }).all()
    await vi.waitFor(() => expect(hasBegun).toHaveBeenCalled(), { interval: 5 })
    const startedAt = Date.now()
    await service.stop(5000)

    expect(done).toEqual(["the answer", "the work after it"])
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect((await answer).text).toBe("ok")
    await expect(send(service).received).rejects.toThrow("ECONNREFUSED")
    agent.destroy()
  })

  it("cuts off what takes too long", async () => {
    const service = await start({
      fetch: () =>
        new Response(
          new ReadableStream({ start: (controller) => controller.enqueue(bytes("one")) }),
        ),
    })
    const request = send(service)
    const answer = request.all()
    await request.received
    const startedAt = Date.now()
    await service.stop(50)

    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect((await answer).isWhole).toBe(false)
  })
})
