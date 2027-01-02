import type { IncomingMessage, ServerResponse } from "node:http"

/** What a request is answered with. */
export interface Answer {
  status: number
  headers: [string, string][]
  body: Uint8Array | null
  /** The body is the same one for everybody, so it takes no memory of its own on its way. */
  isShared?: boolean
}

/**
 * The request as the Worker gets it from Cloudflare. It has no body, as no address here takes one.
 * Throws when it does not ask for a path, or in a way that `Request` does not allow.
 */
export const toRequest = ({ method = "GET", rawHeaders, url = "/" }: IncomingMessage) => {
  if (!url.startsWith("/")) throw new TypeError(`${url} is not a path`)

  const headers = new Headers()
  for (let i = 0; i < rawHeaders.length; i += 2) headers.append(rawHeaders[i]!, rawHeaders[i + 1]!)

  // Joined as text: a URL parser with a base takes the first part of `//share` for a host
  return new Request(`http://localhost${url}`, { method, headers })
}

export const toAnswer = async (response: Response): Promise<Answer> => ({
  status: response.status,
  headers: [...response.headers],
  body: response.body && new Uint8Array(await response.arrayBuffer()),
})

export const text = (status: number, body: string, headers: Answer["headers"] = []): Answer => ({
  status,
  headers: [["content-type", "text/plain; charset=UTF-8"], ...headers],
  body: Buffer.from(body),
})

export const sendAnswer = (res: ServerResponse, { status, headers, body }: Answer) => {
  for (const [name, value] of headers) {
    // The only header that may come more than once
    if (name === "set-cookie") res.appendHeader(name, value)
    else res.setHeader(name, value)
  }
  if (body) res.setHeader("content-length", body.byteLength)
  res.writeHead(status).end(body ?? undefined)
}
