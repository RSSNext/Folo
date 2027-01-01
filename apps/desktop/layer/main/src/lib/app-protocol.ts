import { fileURLToPath } from "node:url"

import { normalize } from "pathe"

/** The app's pages load from app://folo.is, followed by the path of the file */
export const APP_PAGE_HOST = "folo.is"

/**
 * The file that an address of the app protocol stands for, or null when it is not one of the
 * app's own: those are the files in `directories`. Paths are compared as text, before anything
 * is read.
 */
export const resolveAppFile = (
  address: string,
  {
    directories,
    windows = process.platform === "win32",
  }: { directories: string[]; windows?: boolean },
): string | null => {
  let file: string
  try {
    const url = new URL(address)
    if (url.protocol !== "app:" || url.host !== APP_PAGE_HOST) return null
    // Throws when the path has an encoded separator, or no drive on Windows
    file = normalize(fileURLToPath(`file://${url.pathname}`, { windows }))
  } catch {
    return null
  }
  if (file.includes("\0")) return null

  // Windows does not tell upper and lower case apart
  const comparable = (path: string) => (windows ? path.toLowerCase() : path)
  const isOwn = directories.some((directory) => {
    const prefix = comparable(`${normalize(directory)}/`)
    return file.length > prefix.length && comparable(file).startsWith(prefix)
  })
  return isOwn ? file : null
}
