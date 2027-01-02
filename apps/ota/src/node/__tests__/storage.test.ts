import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { openStorage } from "../storage"

let directory: string
beforeEach(() => {
  directory = mkdtempSync(`${tmpdir()}/folo-ota-`)
})
afterEach(() => {
  rmSync(directory, { recursive: true })
})

const filesIn = (name: string) => readdirSync(`${directory}/${name}`)
const png = { httpMetadata: { contentType: "image/png", cacheControl: "public" } }

describe("values", () => {
  it("are there again after a restart, under any key", async () => {
    const { OTA_KV: before } = await openStorage(directory)
    const keys = ["policy:desktop:stable", "a/../b", "漢字 %2F?*", "UPPER", "upper-"]
    for (const [index, key] of keys.entries()) {
      await before.put(key, "an older value")
      await before.put(key, JSON.stringify({ index }))
    }
    const { OTA_KV: after } = await openStorage(directory)

    for (const [index, key] of keys.entries()) {
      expect(await after.get(key)).toBe(`{"index":${index}}`)
      expect(await after.get(key, "json")).toEqual({ index })
    }
    expect(filesIn("kv")).toHaveLength(keys.length)
  })

  it("are not there when nothing was stored, or no longer", async () => {
    const { OTA_KV: kv } = await openStorage(directory)
    await kv.put("a", "1")
    await kv.delete("a")
    await kv.delete("never")

    for (const key of ["a", "never", "x".repeat(5000)]) {
      expect(await kv.get(key)).toBeNull()
      expect(await kv.get(key, "json")).toBeNull()
    }
  })
})

describe("objects", () => {
  it("are there again after a restart, with their headers", async () => {
    const { OTA_BUCKET: before } = await openStorage(directory)
    const large = new Uint8Array(200_000).map((_, index) => index % 251)
    await before.put("mobile/a.png", large, png)
    await before.put("mobile/b", new Uint8Array(0))
    const { OTA_BUCKET: after } = await openStorage(directory)

    const object = (await after.get("mobile/a.png"))!
    const headers = new Headers()
    object.writeHttpMetadata(headers)
    expect(Object.fromEntries(headers)).toEqual({
      "cache-control": "public",
      "content-length": "200000",
      "content-type": "image/png",
    })
    // `toEqual` looks at one byte after the other, which takes seconds on a busy machine
    expect(Buffer.compare(await new Response(object.body).bytes(), large)).toBe(0)
    expect(await new Response((await after.get("mobile/b"))!.body).text()).toBe("")
    expect(await after.get("mobile")).toBeNull()
  })

  it("with the same content take the room of one, and a new content replaces the old one", async () => {
    const { OTA_BUCKET: bucket } = await openStorage(directory)
    const read = async (key: string) => new Response((await bucket.get(key))!.body).text()
    await bucket.put("macos", new TextEncoder().encode("same"))
    await bucket.put("linux", new TextEncoder().encode("same"))
    expect(filesIn("blobs")).toHaveLength(1)

    await bucket.put("linux", new TextEncoder().encode("other"))
    expect([await read("macos"), await read("linux")]).toEqual(["same", "other"])
  })

  it("can be left unread, or in the middle", async () => {
    const { OTA_BUCKET: bucket } = await openStorage(directory)
    await bucket.put("a", new Uint8Array(200_000))

    await (await bucket.get("a"))!.body.cancel()
    const reader = (await bucket.get("a"))!.body.getReader()
    const reading = reader.read()
    await reader.cancel()
    expect(await reading).toEqual({ done: true, value: undefined })
    const other = (await bucket.get("a"))!.body.getReader()
    expect((await other.read()).value).toHaveLength(64 * 1024)
    await other.cancel()
  })
})

it("forgets what was not finished", async () => {
  await openStorage(directory)
  for (const name of ["kv", "objects", "blobs"]) {
    writeFileSync(`${directory}/${name}/.unfinished-1`, "hal")
  }
  await openStorage(directory)
  expect(["kv", "objects", "blobs"].flatMap(filesIn)).toEqual([])
})
