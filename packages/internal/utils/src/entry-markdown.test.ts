import { describe, expect, it, vi } from "vitest"

import { isWithinMarkdownLimits, readEntryMarkdown, toHtmlAsWritten } from "./entry-markdown"

const guide = `Welcome to **Folo**.

### Your Subscriptions

- One feed
- Another feed
  1. With a note

> A quote

:::note
A box
:::`

describe("the limits of the Markdown of an entry", () => {
  it("let through what somebody writes", () => {
    expect(isWithinMarkdownLimits(guide)).toBe(true)
    expect(isWithinMarkdownLimits(guide.repeat(6))).toBe(true)
    expect(isWithinMarkdownLimits(`${"> ".repeat(8)}Eight quotes`)).toBe(true)
    expect(isWithinMarkdownLimits(":::note\nA box\n:::\n".repeat(8))).toBe(true)
  })

  it.each([
    { name: "a long text", text: "One line\n".repeat(600) },
    { name: "quotes", text: `Before\n${"> ".repeat(9)}Nine` },
    { name: "lists", text: `Before\n  ${"- ".repeat(9)}Nine` },
    { name: "lists with numbers", text: `${"1. ".repeat(9)}Nine` },
    { name: "both", text: `${"> * 1) ".repeat(3)}Nine` },
    { name: "boxes", text: ":::note\nA box\n:::\n".repeat(9) },
  ])("stop $name", ({ text }) => {
    expect(isWithinMarkdownLimits(text)).toBe(false)
  })
})

describe("reading the Markdown of an entry", () => {
  const asWritten = (text: string) => `as written: ${text}`

  it("gives what was read", () => {
    expect(readEntryMarkdown("text", (text) => text.length, asWritten)).toBe(4)
  })

  it("gives the text as it is written if it is beyond the limits, without reading it", () => {
    const read = vi.fn()
    const text = "a".repeat(5001)
    expect(readEntryMarkdown(text, read, asWritten)).toBe(`as written: ${text}`)
    expect(read).not.toHaveBeenCalled()
  })

  it("gives the text as it is written if it cannot be read", () => {
    const read = () => {
      throw new RangeError("Too deep")
    }
    expect(readEntryMarkdown("text", read, asWritten)).toBe("as written: text")
  })
})

it("writes a text as HTML with its lines and paragraphs, and nothing in it is HTML", () => {
  expect(toHtmlAsWritten("One <b>&\ntwo\n\n \n### Three\n")).toBe(
    "<p>One &lt;b&gt;&amp;<br>two</p><p>### Three</p>",
  )
})
