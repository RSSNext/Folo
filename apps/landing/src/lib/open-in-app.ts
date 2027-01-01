import { siteInfo } from '~/constants/site'

const PLAN_PAGE = '/settings/plan'

/** A path of the web app, which is its first page for anything else, such as another site */
const toWebAppPath = (to: string | null) => {
  try {
    const url = new URL(to ?? '/', siteInfo.appUrl)
    return url.origin === siteInfo.appUrl ? url.pathname : '/'
  } catch {
    return '/'
  }
}

/** The same page in the app, which has addresses of its own for a few, and else just opens */
const toAppUrl = (path: string, params: URLSearchParams) => {
  if (path === PLAN_PAGE) {
    const query = params.toString()
    return `folo:/${PLAN_PAGE}${query && `?${query}`}`
  }
  const shared = /^\/share\/(feed|list)s\/([\w-]+)\/?$/.exec(path)
  if (shared) return `folo://${shared[1]}?id=${shared[2]}`
  const followed = path === '/' && params.get('follow')
  if (followed) {
    const type = params.get('follow_type') === 'list' ? 'list' : 'feed'
    return `folo://add?${new URLSearchParams({ id: followed, type })}`
  }
  return 'folo://'
}

/**
 * Where `/open?to=<path>&…` leads: on a computer to that path of the web app, and on a phone, which
 * is not shown the web app, into the app.
 */
export const getOpenTarget = (search: string) => {
  const params = new URLSearchParams(search)
  const path = toWebAppPath(params.get('to'))
  params.delete('to')
  const query = params.toString()

  return {
    web: `${siteInfo.appUrl}${path}${query && `?${query}`}`,
    app: toAppUrl(path, params),
    isPlanPage: path === PLAN_PAGE,
  }
}

/** The address of that page for the web app's plan page with a plan picked */
export const getOpenPlanHref = (params: Record<string, string>) =>
  `/open?${new URLSearchParams({ to: PLAN_PAGE, ...params })}`

/** The site's locale for a language of the browser, such as `zh-TW` */
export const getLocaleOfLanguage = (language: string) => {
  const [code] = language.toLowerCase().split('-')
  return code === 'zh' ? 'zh' : code === 'ja' ? 'jp' : 'en'
}
