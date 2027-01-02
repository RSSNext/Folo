import type { Root, RootContent } from "hast"
import { describe, expect, it } from "vitest"

import { parseHtml } from "./html"

const coverImageUrl = "https://example.com/images/cover.jpg?a=1&b=2"
const baseUrl = "https://example.com/posts/article"

describe("entry cover images", () => {
  it("prepends a missing cover before the body and its other images", () => {
    const result = parseHtml('<p>Article body</p><img src="https://example.com/other.jpg">', {
      coverImageUrl,
    })

    expect(result.hastTree.children[0]).toMatchObject({
      type: "element",
      tagName: "img",
      properties: { src: coverImageUrl },
    })
    expect(result.images).toEqual([coverImageUrl, "https://example.com/other.jpg"])
    expect(result.toText()).toBe("Article body")
  })

  it.each([
    "https://example.com/images/cover.jpg?a=1&amp;b=2",
    "/images/cover.jpg?a=1&amp;b=2",
    "../images/cover.jpg?a=1&amp;b=2",
    "//example.com/images/cover.jpg?a=1&amp;b=2",
    "https://example.com/images/cover.jpg?a=1&amp;b=2#image",
  ])("does not duplicate a cover already in a nested image: %s", (src) => {
    const result = parseHtml(`<p>Before</p><figure><a href="#"><img src="${src}"></a></figure>`, {
      coverImageUrl,
      baseUrl,
    })

    expect(result.images).toEqual([coverImageUrl])
    expect(result.hastTree.children[0]).toMatchObject({ tagName: "p" })
  })

  it("does not mistake a link to the cover for a displayed image", () => {
    const result = parseHtml(`<a href="${coverImageUrl}">View cover</a>`, { coverImageUrl })

    expect(result.images).toEqual([coverImageUrl])
  })

  it("keeps distinct images selected through query parameters", () => {
    const result = parseHtml('<img src="https://example.com/images/cover.jpg?a=2&amp;b=2">', {
      coverImageUrl,
    })

    expect(result.images).toHaveLength(2)
  })

  it("respects hidden media", () => {
    const result = parseHtml('<p>Article body</p><img src="https://example.com/other.jpg">', {
      coverImageUrl,
      noMedia: true,
    })

    expect(result.images).toEqual([])
    expect(result.toText()).toBe("Article body")
  })

  it("can render a cover without body text", () => {
    expect(parseHtml("", { coverImageUrl }).images).toEqual([coverImageUrl])
  })

  it("preserves ordinary HTML when no cover is supplied", () => {
    expect(parseHtml("<p>Article body</p>").images).toEqual([])
  })

  it("sanitizes the inserted cover URL", () => {
    expect(
      parseHtml("<p>Article body</p>", { coverImageUrl: "javascript:alert(1)" }).images,
    ).toEqual([])
  })
})

describe("links in plain text", () => {
  const linkOf = (html: string) => {
    const result = parseHtml(html)
    const links: Array<{ href: unknown; text: string }> = []
    const walk = (node: any) => {
      if (node.type === "element" && node.tagName === "a") {
        links.push({ href: node.properties.href, text: node.children[0]?.value })
      }
      node.children?.forEach(walk)
    }
    walk(result.hastTree)
    return { links, text: result.toText() }
  }

  it.each([
    ["<p>Read it at https://example.com/post.</p>", "https://example.com/post"],
    ["<p>Is it https://example.com/post?</p>", "https://example.com/post"],
    ["<p>Sources: https://example.com/a, https://example.com/b</p>", "https://example.com/a"],
    ["<p>The paper (https://example.com/paper) says so</p>", "https://example.com/paper"],
    ["<p>原文链接：https://example.com/post，欢迎阅读。</p>", "https://example.com/post"],
    ["<p>详见https://example.com/post。</p>", "https://example.com/post"],
  ])("leaves the punctuation after the URL out of the link: %s", (html, href) => {
    const { links, text } = linkOf(html)

    expect(links[0]).toEqual({ href, text: href })
    expect(text).toBe(html.replaceAll(/<\/?p>/g, ""))
  })

  it("keeps parentheses that belong to the URL", () => {
    const href = "https://en.wikipedia.org/wiki/Rust_(programming_language)"

    expect(linkOf(`<p>See ${href}.</p>`).links).toEqual([{ href, text: href }])
  })

  it.each([
    ["HTML style", `<style>.a { background: url(https://example.com/bg.png); }</style>`],
    ["HTML title", `<title>See https://example.com</title>`],
    ["SVG title", `<svg><title>See https://example.com</title></svg>`],
    ["textarea", `<textarea>Visit https://example.com</textarea>`],
    ["noscript", `<noscript>Open https://example.com</noscript>`],
  ])("does not wrap URLs inside %s", (_, html) => {
    expect(linkOf(html).links).toEqual([])
  })
})

describe("style elements in SVG and MathML", () => {
  const styleTextsOf = (html: string) => {
    const texts: string[][] = []
    const walk = (node: Root | RootContent) => {
      if (node.type === "element" && node.tagName === "style") {
        texts.push(node.children.map((child) => (child.type === "text" ? child.value : child.type)))
      }
      if ("children" in node) node.children.forEach(walk)
    }
    walk(parseHtml(html).hastTree)
    return texts
  }

  it("keeps an SVG style element that holds CSS text", () => {
    const css = ".a > .b { fill: red }"

    expect(
      styleTextsOf(`<svg><style>${css}</style><rect width="1" height="1"></rect></svg>`),
    ).toEqual([[css]])
  })

  it("keeps an SVG style element containing a URL", () => {
    const css = ".a { fill: url(https://example.com/pattern.svg#p) }"

    expect(
      styleTextsOf(`<svg><style>${css}</style><rect width="1" height="1"></rect></svg>`),
    ).toEqual([[css]])
  })

  it("keeps a MathML style element containing a URL", () => {
    const css = ".a { background: url(https://example.com/bg.png) }"

    expect(styleTextsOf(`<math><style>${css}</style></math>`)).toEqual([[css]])
  })

  it("keeps an HTML style element containing a URL", () => {
    const css = ".a { background: url(https://example.com/bg.png); }"

    expect(styleTextsOf(`<style>${css}</style><p>Text</p>`)).toEqual([[css]])
  })

  it.each([
    ["encoded markup", `<svg><style>&lt;img src="x"&gt;</style></svg>`],
    ["encoded markup in a nested element", `<svg><g><style>&lt;img src="x"&gt;</style></g></svg>`],
    [
      "markup moved up from foreignObject",
      `<svg><foreignObject><style><img src="x"></style></foreignObject></svg>`,
    ],
    ["markup moved up from a MathML element", `<math><mi><style><img src="x"></style></mi></math>`],
    ["an element", `<svg><style><a href="https://example.com/">a</a></style></svg>`],
  ])("drops a style element holding %s", (_, html) => {
    expect(styleTextsOf(`<p>Text</p>${html}`)).toEqual([])
  })

  it("leaves style elements outside SVG and MathML alone", () => {
    const css = `.a::after { content: "<" }`

    expect(styleTextsOf(`<style>${css}</style><p>Text</p>`)).toEqual([[css]])
  })
})
