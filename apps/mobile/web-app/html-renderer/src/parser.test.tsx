import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest"

import { extractCodeFromHtml, parseHtml } from "./parser"

describe("extractCodeFromHtml", () => {
  test("parses the markup outside the page document", () => {
    const setInnerHTML = vi.spyOn(Element.prototype, "innerHTML", "set")

    try {
      expect(extractCodeFromHtml(`<span>const a = 1</span><img src="x">`)).toBe("const a = 1")
      expect(setInnerHTML).toHaveBeenCalled()
      for (const element of setInnerHTML.mock.contexts) {
        expect((element as Element).ownerDocument).not.toBe(document)
      }
    } finally {
      setInnerHTML.mockRestore()
    }
  })
})

describe("style elements", () => {
  const svgNamespace = "http://www.w3.org/2000/svg"
  let root: Root | null = null
  let container: HTMLElement | null = null

  beforeAll(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(async () => {
    await act(async () => {
      root?.unmount()
    })
    container?.remove()
    root = null
    container = null
  })

  const renderEntry = async (html: string) => {
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(parseHtml(html).toContent())
    })
    return container
  }

  test("renders SVG style CSS as text", async () => {
    const css = ".a > .b { fill: red }"
    const entry = await renderEntry(
      `<svg><style>${css}</style><rect width="1" height="1"></rect></svg>`,
    )
    const style = entry.querySelector("svg style")

    expect(style?.namespaceURI).toBe(svgNamespace)
    expect(style?.textContent).toBe(css)
    expect(style?.childElementCount).toBe(0)
  })

  test.each([
    ["encoded markup", `<svg><style>&lt;img src="x" onerror="void 0"&gt;</style></svg>`],
    [
      "markup moved up from foreignObject",
      `<svg><foreignObject><style><img src="x" onerror="void 0"></style></foreignObject></svg>`,
    ],
  ])("creates no element from %s in SVG style text", async (_, html) => {
    const entry = await renderEntry(`<p>Text</p>${html}`)

    expect(entry.querySelector("p")?.textContent).toBe("Text")
    expect(entry.querySelector("img")).toBeNull()
    expect(entry.querySelector("[onerror]")).toBeNull()
  })
})
