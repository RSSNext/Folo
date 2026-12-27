import http from "node:http"
import https from "node:https"
import { isIP } from "node:net"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib from "node:zlib"

import type { fetchImage as fetchImageInWorker } from "../src/lib/og/fetch-image"
import { isPublicAddress, lookupPublic, NotPublicError } from "./public-address"

const MAX_REDIRECTS = 10
/** Several times the largest icon among some hundred popular feeds and shared lists */
const MAX_BYTES = 5 * 1024 * 1024

const decoders: Record<string, () => NodeJS.ReadWriteStream> = {
  gzip: () => zlib.createGunzip(),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
}

const request = (url: URL, headers: Record<string, string>, signal: AbortSignal) => {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new NotPublicError(`${url.protocol} is not fetched`)
  }
  // An address in place of a name is connected to without a lookup
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
  if (isIP(host) && !isPublicAddress(host)) {
    throw new NotPublicError(`${host} is not on the internet`)
  }

  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const { get } = url.protocol === "https:" ? https : http
    get(url, { agent: false, headers, lookup: lookupPublic, signal }, resolve).on("error", reject)
  })
}

/** Reads a body, decompressed, and gives up when it is larger than any icon. */
const readBody = async (response: http.IncomingMessage) => {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase()
  const decoder = encoding ? decoders[encoding]?.() : undefined
  const chunks: Buffer[] = []
  let size = 0

  await pipeline([
    response,
    ...(decoder ? [decoder] : []),
    async (source: Readable) => {
      for await (const chunk of source) {
        size += chunk.length
        if (size > MAX_BYTES) throw new Error("The picture is too large")
        chunks.push(chunk)
      }
    },
  ])

  return Buffer.concat(chunks)
}

/**
 * The same as in the Worker, for a server that also reaches its own network: only addresses on the
 * internet are connected to, at each redirect again, and a body has a limit.
 */
export const fetchImage: typeof fetchImageInWorker = async (address, { headers, timeout }) => {
  const signal = AbortSignal.timeout(timeout)
  let url = new URL(address)
  // The picture is in the address itself, as that of some lists is
  if (url.protocol === "data:") return fetch(url)

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await request(
      url,
      { accept: "*/*", "accept-encoding": "gzip, deflate, br", ...headers },
      signal,
    )
    const { statusCode = 0 } = response
    const { location } = response.headers

    if (statusCode >= 300 && statusCode < 400 && location) {
      response.destroy()
      url = new URL(location, url)
      continue
    }

    return new Response(new Uint8Array(await readBody(response)), {
      status: statusCode,
      headers: { "content-type": response.headers["content-type"] ?? "" },
    })
  }

  throw new Error("Too many redirects")
}
