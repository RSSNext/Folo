const STORAGE_KEY = "stale-module-reloads"

const MODULE_LOAD_ERRORS = [
  // Chromium
  "Failed to fetch dynamically imported module",
  // Firefox
  "error loading dynamically imported module",
  // Safari, which does not name the module
  "Importing a module script failed",
  // Safari, when the server answers a removed file with the HTML page
  "'text/html' is not a valid JavaScript MIME type",
]

const readReloads = (): string[] => {
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "[]")
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : []
  } catch {
    return []
  }
}

/**
 * A tab opened before a release fails to load the modules the release removed, and reloading it
 * fixes that. Returns true, and remembers the failure, when the page should reload for it.
 *
 * Every failure reloads the tab only once. All of them are kept, not just the last one, so modules
 * that fail in turn cannot reload the page forever. The build is part of the record because Safari
 * reports the same message for every module: a later release can still reload the tab.
 */
export const shouldReloadForStaleModule = (message: string): boolean => {
  if (!MODULE_LOAD_ERRORS.some((prefix) => message.startsWith(prefix))) return false

  const failure = `${GIT_COMMIT_SHA} ${message}`
  const reloads = readReloads()
  if (reloads.includes(failure)) return false

  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...reloads, failure]))
  } catch {
    // Without a record the next failure would reload again, so show the error page instead
    return false
  }
  return true
}
