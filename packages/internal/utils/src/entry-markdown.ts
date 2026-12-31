/**
 * The Markdown that comes with an entry: that of the entries which welcome somebody new, and
 * summaries. It is only read up to a length and depth. Beyond that, or if it cannot be read, it is
 * shown as it is written.
 */

/** The longest that Folo has written has 2,252 characters. */
const LONGEST = 5000
/** More than eight quotes and lists within each other */
const TOO_DEEP = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])){9}/m
const BOX_FENCE = ":::"
const MOST_BOXES = 8

export const isWithinMarkdownLimits = (text: string) =>
  text.length <= LONGEST &&
  !TOO_DEEP.test(text) &&
  // Each box has a fence at its start and one at its end
  text.split(BOX_FENCE).length <= 2 * MOST_BOXES + 1

export const readEntryMarkdown = <Read, Written>(
  text: string,
  read: (text: string) => Read,
  asWritten: (text: string) => Written,
): Read | Written => {
  if (!isWithinMarkdownLimits(text)) return asWritten(text)
  try {
    return read(text)
  } catch {
    return asWritten(text)
  }
}

export const getParagraphsAsWritten = (text: string) => text.trim().split(/\n\s*\n/)

const ESCAPED: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" }

export const toHtmlAsWritten = (text: string) =>
  getParagraphsAsWritten(text)
    .map((paragraph) => {
      const escaped = paragraph.replaceAll(/[&<>]/g, (character) => ESCAPED[character]!)
      return `<p>${escaped.replaceAll("\n", "<br>")}</p>`
    })
    .join("")
