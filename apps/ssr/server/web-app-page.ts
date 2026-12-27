const FRESH_FOR = 10_000
const TIMEOUT = 5_000

/**
 * The page of the web app, which answers the few addresses among those of this server that have no
 * page here, such as `/login/`. It names the bundles of its own build, and two builds of the same
 * code name them differently, so it is always the page that the web app serves right now, never a
 * copy that came with this server.
 */
export const createWebAppPage = (url: string) => {
  let kept: { html: string; at: number } | undefined
  let loading: Promise<string> | undefined

  const load = async () => {
    const response = await fetch(url, {
      // Not `text/html`: Cloudflare adds its scripts to a page for a browser, and would do so twice
      headers: { accept: "*/*" },
      signal: AbortSignal.timeout(TIMEOUT),
    })
    const html = await response.text()
    if (!response.ok || !html.includes("<head")) {
      throw new Error(`The web app answered ${response.status} instead of its page`)
    }

    kept = { html, at: Date.now() }
    return html
  }

  return async () => {
    if (kept && Date.now() - kept.at < FRESH_FOR) return kept.html

    loading ??= load().finally(() => {
      loading = undefined
    })
    try {
      return await loading
    } catch (error) {
      if (!kept) throw error
      console.error("The web app's page could not be renewed", error)
      return kept.html
    }
  }
}
