/**
 * The absolute web address to show in a frame or a webview, or null when there is none. Feeds
 * write these addresses, and a page of the desktop app is not a web page: `//host/player` takes
 * https instead of the page's own scheme, and a relative address has nothing to be relative to.
 */
export const toSafeEmbedUrl = (src: unknown): string | null => {
  if (typeof src !== "string") return null
  const trimmed = src.trim()
  const address = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed

  if (!URL.canParse(address)) return null
  const url = new URL(address)
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null
}
