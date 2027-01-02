/**
 * Gets a picture from an address that somebody else chose, such as the icon of a feed. A Worker
 * reaches nothing but the internet. The build for a server takes server/fetch-image.ts instead.
 */
export const fetchImage = (
  url: string,
  init: { headers: Record<string, string>; timeout: number },
) => fetch(url, { headers: init.headers, signal: AbortSignal.timeout(init.timeout) })
