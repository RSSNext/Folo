import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"

import type { Answer } from "./http"

const CONTENT_TYPES: Record<string, string> = {
  css: "text/css",
  js: "text/javascript",
  json: "application/json",
  png: "image/png",
  svg: "image/svg+xml",
  woff: "font/woff",
  woff2: "font/woff2",
}

interface File {
  body: Buffer
  etag: string
  contentType: string
}

/**
 * The bundles and fonts of the pages, answered as Cloudflare answers for the files of a Worker. They
 * are a few megabytes, so they stay in memory, and no address ever reaches the file system.
 */
export const loadFiles = (folder: string, prefix: string) => {
  const files = new Map<string, File>()

  for (const name of readdirSync(folder)) {
    const body = readFileSync(`${folder}/${name}`)
    files.set(prefix + name, {
      body,
      etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`,
      contentType: CONTENT_TYPES[name.split(".").pop()!] ?? "application/octet-stream",
    })
  }

  return ({ method, headers, url }: Request): Answer | null => {
    const { pathname, search } = new URL(url)
    let path: string
    try {
      path = decodeURIComponent(pathname)
    } catch {
      return null
    }

    const file = files.get(path)
    if (!file) return null
    if (method !== "GET" && method !== "HEAD") return { status: 405, headers: [], body: null }
    // One address for each file: `(main).js` also comes as `%28main%29.js`
    if (path !== pathname) {
      return { status: 307, headers: [["location", encodeURI(path) + search]], body: null }
    }

    const { body, etag, contentType } = file
    const common: Answer["headers"] = [
      ["cache-control", "public, max-age=0, must-revalidate"],
      ["etag", etag],
    ]
    const known = headers.get("if-none-match")?.split(/\s*,\s*/) ?? []
    if (known.some((tag) => tag.replace(/^W\//, "") === etag)) {
      return { status: 304, headers: common, body: null }
    }

    return {
      status: 200,
      headers: [
        ...common,
        ["content-type", contentType],
        ["content-length", String(body.byteLength)],
      ],
      body: method === "HEAD" ? null : body,
      isShared: true,
    }
  }
}
