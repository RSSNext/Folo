import { describe, expect, it } from "vitest"

import { buildZoteroItems, getZoteroSaveStatus } from "./zotero"

const entry = {
  title: "An article",
  author: "A. Writer",
  description: "Short abstract",
  url: "https://example.com/news/post",
  insertedAt: new Date("2026-01-02T03:04:05.123Z"),
  publishedAt: new Date("2026-01-01T00:00:00Z"),
  language: "en",
}

describe("Zotero export", () => {
  it("preserves the metadata-only request by default", () => {
    const items = buildZoteroItems(entry)
    expect(items).toHaveLength(1)
    expect(items[0]).not.toHaveProperty("key")
    expect(items[0]).toMatchObject({
      itemType: "webpage",
      abstractNote: entry.description,
      accessDate: "2026-01-02T03:04:05Z",
      url: entry.url,
    })
  })

  it("links the complete article to the webpage without overwriting its abstract", () => {
    const items = buildZoteroItems(
      entry,
      '<p>Full <em>text</em> &amp; <a href="more">more</a></p><img src="/photo.jpg" alt="Photo">',
    )
    expect(items).toHaveLength(2)
    const parent = items[0]!
    expect(parent).toMatchObject({ abstractNote: entry.description, version: 0 })
    if (!("key" in parent)) throw new Error("Missing parent key")
    expect(parent.key).toMatch(/^[2-9A-NP-Z]{8}$/)
    const child = items[1]!
    expect(child).toMatchObject({ itemType: "note", parentItem: parent.key })
    if (!("note" in child) || !child.note) throw new Error("Missing note")
    const doc = new DOMParser().parseFromString(child.note, "text/html")
    expect(doc.querySelector("p")?.textContent).toBe("Full text & more")
    expect(doc.querySelector("em")?.textContent).toBe("text")
    expect(doc.querySelector("a")?.href).toBe("https://example.com/news/more")
    expect(doc.querySelector("img")?.src).toBe("https://example.com/photo.jpg")
  })

  it("retains an image-only entry and strips active content", () => {
    const items = buildZoteroItems(
      entry,
      '<style>body{color:red}</style><script>ignored</script><img onload="ignored" src="/photo.jpg">',
    )
    expect(items[1]).toHaveProperty("note", '<img src="https://example.com/photo.jpg">')
  })

  it.each(["", "   ", "<p><br></p>", "<script>ignored</script>"])(
    "does not create an empty note for %j",
    (content) => {
      expect(buildZoteroItems(entry, content)).toEqual(buildZoteroItems(entry))
    },
  )
})

describe("Zotero write results", () => {
  it("handles both indexed success formats", () => {
    expect(getZoteroSaveStatus({ success: { 0: "key" } }, false)).toBe("saved")
    expect(getZoteroSaveStatus({ successful: { 0: {}, 1: {} } }, true)).toBe("saved")
  })

  it("distinguishes an unavailable or rejected note from a failed webpage", () => {
    const savedPage = { successful: { 0: {} } }
    expect(getZoteroSaveStatus(savedPage, true)).toBe("missing-note")
    expect(
      getZoteroSaveStatus({ ...savedPage, failed: { 1: { message: "Too long" } } }, true),
    ).toBe("missing-note")
    expect(getZoteroSaveStatus({ failed: { 0: { message: "Invalid field" } } }, true)).toBe(
      "failed",
    )
  })
})
