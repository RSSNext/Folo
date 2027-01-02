import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { loadFiles } from "./files"

describe("loadFiles", () => {
  let folder: string
  let answer: ReturnType<typeof loadFiles>
  const ask = (path: string, init?: RequestInit) =>
    answer(new Request(`http://localhost${path}`, init))

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "files-"))
    writeFileSync(join(folder, "(main).abc.js"), "run()")
    writeFileSync(join(folder, "index.abc.css"), "a{}")
    answer = loadFiles(folder, "/dist-external/")
  })
  afterAll(() => rmSync(folder, { recursive: true }))

  it("answers as Cloudflare does for the files of a Worker", () => {
    const { status, headers, body } = ask("/dist-external/index.abc.css?x=1")!
    expect(status).toBe(200)
    expect(Object.fromEntries(headers)).toEqual({
      "cache-control": "public, max-age=0, must-revalidate",
      "content-length": "3",
      "content-type": "text/css",
      etag: expect.stringMatching(/^"[0-9a-f]{32}"$/),
    })
    expect(String(body)).toBe("a{}")
  })

  it("does not send a file again that the browser has", () => {
    const etag = new Headers(ask("/dist-external/(main).abc.js")!.headers).get("etag")!
    const withTag = (tag: string) =>
      ask("/dist-external/(main).abc.js", { headers: { "if-none-match": tag } })!.status

    expect(withTag(etag)).toBe(304)
    // As a proxy that compressed it asks
    expect(withTag(`"other", W/${etag}`)).toBe(304)
    expect(withTag('"other"')).toBe(200)
  })

  it("has one address for each file", () => {
    const { status, headers } = ask("/dist-external/%28main%29.abc.js?x=1")!
    expect(status).toBe(307)
    expect(headers).toEqual([["location", "/dist-external/(main).abc.js?x=1"]])
  })

  it("has a file in memory once, however many are reading it", () => {
    const [first, second] = [1, 2].map(() => ask("/dist-external/index.abc.css")!)
    expect(first!.body).toBe(second!.body)
    expect(first!.isShared).toBe(true)
  })

  it("only reads files", () => {
    expect(ask("/dist-external/index.abc.css", { method: "POST" })!.status).toBe(405)
    expect(ask("/dist-external/index.abc.css", { method: "HEAD" })!.body).toBeNull()
  })

  it.each([
    "/dist-external/",
    "/dist-external/nothing.js",
    "/dist-external/%2e%2e%2fpackage.json",
    "/dist-external/%",
    "/index.abc.css",
  ])("leaves %s to the pages", (path) => {
    expect(ask(path)).toBeNull()
  })
})
