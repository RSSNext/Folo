import { describe, expect, it } from "vitest"

import { readability } from "./index"

const paragraph = `<p>${"A sentence of the article, long enough to be scored. ".repeat(10)}</p>`

const read = (html: string) =>
  readability("https://example.com/post", {
    fetch: async () =>
      new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
  })

describe("readability", () => {
  it.each([
    ["a header", `<header><a href="/">Blog</a></header><main>${paragraph.repeat(3)}</main>`],
    ["the article", `<article>${paragraph.repeat(3)}</article>`],
    ["a skip link", `<a href="#main">Skip</a><div id="main">${paragraph.repeat(3)}</div>`],
  ])("extracts a page whose body starts with %s", async (_, body) => {
    const result = await read(
      `<!doctype html><html><head><title>Release notes</title></head><body>${body}</body></html>`,
    )

    expect(result).toMatchObject({
      title: "Release notes",
      content: expect.stringContaining("A sentence of the article"),
    })
  })
})
