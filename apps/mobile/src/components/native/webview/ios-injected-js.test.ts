import { readFileSync } from "node:fs"
import { runInNewContext, Script } from "node:vm"

import { describe, expect, it } from "vitest"

const sharedWebViewDir = new URL("../../../../native/ios/Modules/SharedWebView/", import.meta.url)

// The document start script of the iOS entry WebView, injected by FOWebView.swift
const atStart = readFileSync(new URL("Injected/at_start.js", sharedWebViewDir), "utf8")

type FakeElement = {
  tagName: string
  getAttribute: (name: string) => string | null
  setAttribute: (name: string, value: string) => void
}

const createElement = (tagName: string, src?: string): FakeElement => {
  const attributes = new Map<string, string>()
  if (src !== undefined) attributes.set("src", src)
  return {
    tagName,
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => {
      attributes.set(name, value)
    },
  }
}

const installAtStart = () => {
  const listeners: { listener: (event: { target: unknown }) => void; capture: unknown }[] = []
  runInNewContext(atStart, {
    window: {
      addEventListener: (
        type: string,
        listener: (event: { target: unknown }) => void,
        capture?: unknown,
      ) => {
        if (type === "error") listeners.push({ listener, capture })
      },
    },
    document: {
      addEventListener: () => {},
    },
  })

  expect(listeners).toHaveLength(1)
  const [{ listener, capture }] = listeners as [(typeof listeners)[number]]
  return {
    capture,
    fail: (element: FakeElement) => {
      listener({ target: element })
      return element.getAttribute("src")
    },
  }
}

describe("iOS at_start.js image fallback", () => {
  it("is a valid script", () => {
    expect(() => new Script(atStart)).not.toThrow()
  })

  it("uses the scheme FollowImageURLSchemeHandler handles", () => {
    const handler = readFileSync(
      new URL("FollowImageURLSchemeHandler.swift", sharedWebViewDir),
      "utf8",
    )
    expect(handler).toContain('static let rewriteScheme = "follow-image"')
  })

  it("listens in the capture phase because resource errors do not bubble", () => {
    expect(installAtStart().capture).toBe(true)
  })

  it("retries a failed image through the follow-image scheme", () => {
    const { fail } = installAtStart()

    expect(
      fail(createElement("IMG", "https://img2.doubanio.com/view/photo/l/public/p2913554676.webp")),
    ).toBe("follow-image://img2.doubanio.com/view/photo/l/public/p2913554676.webp")
    expect(fail(createElement("IMG", "https://example.com/a.png?w=1120&q=90#hash"))).toBe(
      "follow-image://example.com/a.png?w=1120&q=90#hash",
    )
  })

  it("normalizes http and protocol-relative sources", () => {
    const { fail } = installAtStart()

    expect(fail(createElement("IMG", "http://example.com/a.png"))).toBe(
      "follow-image://example.com/a.png",
    )
    expect(fail(createElement("IMG", "HTTPS://example.com/a.png"))).toBe(
      "follow-image://example.com/a.png",
    )
    expect(fail(createElement("IMG", " //example.com/a.png "))).toBe(
      "follow-image://example.com/a.png",
    )
  })

  it("does not retry a failed follow-image request", () => {
    const { fail } = installAtStart()
    const image = createElement("IMG", "https://example.com/a.png")

    const retried = fail(image)
    expect(retried).toBe("follow-image://example.com/a.png")
    expect(fail(image)).toBe(retried)
  })

  it("retries again when the element is reused for another image", () => {
    const { fail } = installAtStart()
    const image = createElement("IMG", "https://example.com/a.png")

    fail(image)
    fail(image)
    image.setAttribute("src", "https://example.com/b.png")

    expect(fail(image)).toBe("follow-image://example.com/b.png")
  })

  it("ignores non-image targets and sources the handler cannot fetch", () => {
    const { fail } = installAtStart()

    expect(fail(createElement("SCRIPT", "https://example.com/a.js"))).toBe(
      "https://example.com/a.js",
    )
    expect(fail(createElement("IMG"))).toBeNull()
    expect(fail(createElement("IMG", "data:image/png;base64,AAAA"))).toBe(
      "data:image/png;base64,AAAA",
    )
    expect(fail(createElement("IMG", "/relative/a.png"))).toBe("/relative/a.png")
    expect(fail(createElement("IMG", "file:///private/var/a.png"))).toBe(
      "file:///private/var/a.png",
    )
  })
})
