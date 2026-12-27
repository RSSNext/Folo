import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:http"
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises"

// Runs the `fetch` of a Worker on Node's HTTP server. The Worker gets the platform's own Request, and
// its Response goes out as it comes: nothing is held back, a body that breaks off breaks off for the
// client as well, and a client that goes away stops what is still being made for it.

/** The third argument of a Worker. The service waits for the work it is given before it stops. */
export interface Context {
  waitUntil: (work: Promise<unknown>) => void
  passThroughOnException: () => void
}

export interface ServiceOptions {
  fetch: (request: Request, context: Context) => Response | Promise<Response>
  /** Answers `GET /health`, however much there is to do. Without it the Worker does. */
  health?: () => Response | Promise<Response>
  /** Says why nothing can be answered yet, as long as that is so. */
  whyNotReady?: () => string | undefined
  /** The answer to a request that is turned away. */
  refuse: (status: number, message: string) => Response
  /** The address the service is known by. Requests have it, whatever host they were sent to. */
  origin: string
  /** So many requests may be open at the same time. One more is turned away at once. */
  mostRequests: number
  mostBodyBytes: number
  /** The bodies of all open requests may be so large together. Small ones always have room. */
  mostOpenBodyBytes: number
  /** A request has to be here within this time, with its body. */
  receiveMs: number
  /** An open connection on which nothing moves for so long is closed. 0 never closes one. */
  idleMs: number
}

// Longer than any proxy in front keeps an idle connection (Caddy: 2 minutes unless told otherwise, 4 s
// here), so that it is always the proxy who closes one, and never sends a request on one that ends.
const KEEP_ALIVE_MS = 125_000
// What a client still sends of a body that nobody reads is taken for so long. A proxy that cannot get
// rid of a body may otherwise miss the answer and report an error of its own.
const LINGER_MS = 1000
const SMALL_BODY_BYTES = 256 * 1024

class ClientGone extends Error {
  override name = "AbortError"
  constructor() {
    super("The client has disconnected")
  }
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The body of a request, of which no more is read than asked for. `take` refuses what is too much. */
const readBody = (incoming: IncomingMessage, take: (bytes: number) => Refusal | undefined) => {
  // Ending the iterator must not close the connection: the answer is still to be sent.
  const chunks = incoming.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer>
  let refusal: Refusal | undefined

  return {
    stream: new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await chunks.next()
          if (done) {
            controller.close()
            return
          }
          refusal = take(value.byteLength)
          if (refusal) {
            throw refusal
          }
          controller.enqueue(
            new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength),
          )
        },
      },
      { highWaterMark: 0 },
    ),
    getRefusal: () => refusal,
    async discard() {
      const rest = (async () => {
        while (!(await chunks.next()).done) {
          // forgotten
        }
      })().catch(() => {})
      await Promise.race([rest, sleep(LINGER_MS, undefined, { ref: false })])
    },
  }
}

const readHeaders = (incoming: IncomingMessage) => {
  const headers = new Headers()
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    headers.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!)
  }
  return headers
}

/** The country a request comes from, which the Worker reads from the platform. */
const readCountry = (incoming: IncomingMessage) => {
  const value = incoming.headers["x-folo-client-country"] ?? incoming.headers["cf-ipcountry"]
  return typeof value === "string" && /^[a-z0-9]{2}$/i.test(value) ? value.toUpperCase() : undefined
}

const send = async (response: Response, incoming: IncomingMessage, outgoing: ServerResponse) => {
  outgoing.statusCode = response.status
  outgoing.setHeaders(response.headers as Headers & Map<string, string>)
  if (!incoming.complete) {
    // Nothing else can come on a connection that still has the rest of a body.
    outgoing.shouldKeepAlive = false
  }
  if (!response.body || incoming.method === "HEAD") {
    void response.body?.cancel().catch(() => {})
    outgoing.end()
    return
  }

  const reader = response.body.getReader()
  const closed = new Promise<void>((resolve) => outgoing.once("close", resolve))
  void closed.then(() => reader.cancel().catch(() => {}))

  // The length of a body that is all there is told in advance, as the platform of Workers does. Any
  // other is on its way as soon as there is something of it.
  const ready: Uint8Array[] = []
  let next = reader.read()
  let result = await Promise.race([next, nextTurn()])
  while (result && !result.done && ready.length < 2) {
    ready.push(result.value)
    next = reader.read()
    result = await Promise.race([next, nextTurn()])
  }
  if (result?.done && !outgoing.hasHeader("content-length")) {
    outgoing.setHeader(
      "content-length",
      ready.reduce((sum, { byteLength }) => sum + byteLength, 0),
    )
  }
  if (ready.length === 0) {
    outgoing.flushHeaders()
  }

  const write = async (chunk: Uint8Array) => {
    if (!outgoing.write(chunk)) {
      await Promise.race([new Promise((resolve) => outgoing.once("drain", resolve)), closed])
    }
  }
  for (const chunk of ready) {
    await write(chunk)
  }
  for (;;) {
    const { done, value } = await next
    if (done) {
      break
    }
    await write(value)
    next = reader.read()
  }
  outgoing.end()
}

export const createService = (options: ServiceOptions) => {
  // Everything that is to end before the service does
  const work = new Set<Promise<void>>()
  let open = 0
  let openBodyBytes = 0
  let isStopping = false

  const track = (task: Promise<void>) => {
    const tracked = task.finally(() => work.delete(tracked))
    work.add(tracked)
  }
  const context: Context = {
    waitUntil(task) {
      track(
        task.then(
          () => {},
          (error: unknown) => console.error("Work after an answer failed:", error),
        ),
      )
    },
    passThroughOnException() {},
  }

  const answer = async (
    incoming: IncomingMessage,
    signal: AbortSignal,
    reserve: (bytes: number) => void,
  ) => {
    const path = incoming.url ?? ""
    const length = Number(incoming.headers["content-length"] ?? 0)
    let size = 0
    const judge = (bodyBytes: number, allBytes: number) => {
      if (bodyBytes > options.mostBodyBytes) {
        return new Refusal(413, "The body of the request is too large")
      }
      if (bodyBytes > SMALL_BODY_BYTES && allBytes > options.mostOpenBodyBytes) {
        return new Refusal(503, "Too many large requests are open at the same time")
      }
    }
    const body = readBody(incoming, (bytes) => {
      // A length that was told has its room already.
      if (length === 0) {
        size += bytes
        reserve(bytes)
        return judge(size, openBodyBytes)
      }
    })
    const refuse = async (status: number, message: string) => {
      if (!incoming.complete) {
        await body.discard()
      }
      return options.refuse(status, message)
    }

    const isHealth = /^\/health(?:\?|$)/.test(path)
    if (isHealth && options.health) {
      return options.health()
    }
    if (!isHealth) {
      const whyNotReady = options.whyNotReady?.()
      if (whyNotReady) {
        return refuse(503, whyNotReady)
      }
      if (open > options.mostRequests) {
        return refuse(503, "Too many requests are open at the same time")
      }
    }
    const refusal = judge(length, openBodyBytes + length)
    if (refusal) {
      return refuse(refusal.status, refusal.message)
    }
    reserve(length)

    let request: Request
    try {
      if (!path.startsWith("/")) {
        throw new TypeError("not a path")
      }
      const hasBody =
        !["GET", "HEAD"].includes(incoming.method!) &&
        (incoming.headers["transfer-encoding"] !== undefined || length > 0)
      request = new Request(options.origin + path, {
        method: incoming.method,
        headers: readHeaders(incoming),
        signal,
        ...(hasBody && { body: body.stream, duplex: "half" }),
      } as RequestInit)
    } catch {
      return refuse(400, "The request cannot be understood")
    }
    Object.defineProperty(request, "cf", { value: { country: readCountry(incoming) } })

    let response: Response | undefined
    try {
      response = await options.fetch(request, context)
    } catch (error) {
      if (!body.getRefusal()) {
        throw error
      }
    }
    const lateRefusal = body.getRefusal()
    if (!response || lateRefusal) {
      void response?.body?.cancel().catch(() => {})
      return refuse(lateRefusal!.status, lateRefusal!.message)
    }
    if (!incoming.complete) {
      await body.discard()
    }
    return response
  }

  const server = createServer(
    {
      headersTimeout: Math.min(options.receiveMs, 60_000),
      requestTimeout: options.receiveMs,
      keepAliveTimeout: KEEP_ALIVE_MS,
      maxHeaderSize: 32 * 1024,
    },
    (incoming, outgoing) => {
      open += 1
      // Fewer or more bytes than the answer said are an error, and end the connection.
      outgoing.strictContentLength = true
      outgoing.on("error", () => {}) // The connection broke, which `close` tells as well.
      const gone = new AbortController()
      const closed = new Promise<void>((resolve) => {
        outgoing.once("close", () => {
          if (!outgoing.writableFinished) {
            gone.abort(new ClientGone())
          }
          if (isStopping) {
            setImmediate(() => server.closeIdleConnections())
          }
          resolve()
        })
      })

      let bodyBytes = 0
      const reserve = (bytes: number) => {
        bodyBytes += bytes
        openBodyBytes += bytes
      }
      const handled = (async () => {
        let response: Response
        try {
          response = await answer(incoming, gone.signal, reserve)
        } catch (error) {
          if (!gone.signal.aborted) {
            console.error("A request could not be answered:", error)
          }
          response = options.refuse(500, "Internal error")
        }
        if (!outgoing.destroyed) {
          await send(response, incoming, outgoing)
        } else {
          await response.body?.cancel()
        }
      })().catch((error: unknown) => {
        // The client must not take a part for the whole.
        if (!gone.signal.aborted) {
          console.error("An answer broke off:", error)
        }
        outgoing.destroy()
      })
      // Somebody who opens requests and goes away again must not leave more work behind than others may ask for.
      track(
        Promise.all([handled, closed]).then(() => {
          open -= 1
          openBodyBytes -= bodyBytes
        }),
      )
    },
  )
  server.timeout = options.idleMs

  return {
    server,
    /** How many requests are open. */
    openRequests: () => open,
    /**
     * Takes no more connections, and ends when the open requests are answered and the work they left
     * is done. What takes longer than `graceMs` is cut off.
     */
    async stop(graceMs: number) {
      isStopping = true
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
      const cut = setTimeout(() => server.closeAllConnections(), graceMs)
      await closed
      clearTimeout(cut)
      // What was cut off still has something to write down.
      const deadline = Date.now() + 1000
      while (work.size > 0 && Date.now() < deadline) {
        await Promise.race([
          Promise.all(work),
          sleep(deadline - Date.now(), undefined, { ref: false }),
        ])
      }
    },
  }
}
