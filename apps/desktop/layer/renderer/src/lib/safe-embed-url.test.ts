import { describe, expect, it } from "vitest"

import { toSafeEmbedUrl } from "./safe-embed-url"

describe("toSafeEmbedUrl", () => {
  it.each([
    "https://www.youtube.com/embed/abc",
    "https://player.bilibili.com/player.html?bvid=BV1&autoplay=0",
    "http://example.com/player",
  ])("keeps the web address %s", (src) => {
    expect(toSafeEmbedUrl(src)).toBe(src)
  })

  it("takes https when the address leaves the scheme out", () => {
    expect(toSafeEmbedUrl("//player.bilibili.com/player.html?bvid=BV1")).toBe(
      "https://player.bilibili.com/player.html?bvid=BV1",
    )
  })

  it.each([
    "app://folo.is/index.html",
    "file:///index.html",
    "folo://feed?id=1",
    "data:text/html,text",
    "blob:app://folo.is/1",
    "javascript:void 0",
    "about:blank",
  ])("has no address for %s", (src) => {
    expect(toSafeEmbedUrl(src)).toBeNull()
  })

  it.each(["/player.html", "player.html", "./player.html", "../player.html", "#", "", "  "])(
    "has no address for the relative %j",
    (src) => {
      expect(toSafeEmbedUrl(src)).toBeNull()
    },
  )

  it.each([null, undefined, 42, true])("has no address for %j", (src) => {
    expect(toSafeEmbedUrl(src)).toBeNull()
  })
})
