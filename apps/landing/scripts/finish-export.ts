import { appendFile, copyFile, readFile, rm, writeFile } from 'node:fs/promises'

/** One line of the list that `vinext build` leaves in dist/server/vinext-prerender.json. */
type ExportedRoute = {
  route: string
  /** The address, where it differs from the route. */
  path?: string
  status: 'rendered' | 'skipped' | 'error'
  reason?: string
  error?: string
  headers?: { link?: string }
}

const DEFAULT_LOCALE = 'en'

const fileOf = (address: string) => (address === '/' ? '/index' : address)

/** `/en/download` answers as `/download` too, and `/en` as `/`. */
const withoutDefaultLocale = (address: string) => {
  const [, locale, ...rest] = address.split('/')
  return locale === DEFAULT_LOCALE ? `/${rest.join('/')}` : null
}

const rule = (address: string, headers: Record<string, string | undefined>) =>
  [
    address,
    ...Object.entries(headers)
      .filter(([, value]) => value)
      .map(([name, value]) => `  ${name}: ${value}`),
    '',
  ].join('\n')

/**
 * The export holds every page once per locale. What a server did for the rest of the site is made
 * here: the pages of the default locale at the addresses without a locale, and the headers that name
 * a page's style sheet and font before its first byte is parsed.
 */
export const finishExport = async (root: string) => {
  const site = `${root}/dist/client`
  const { routes } = JSON.parse(
    await readFile(`${root}/dist/server/vinext-prerender.json`, 'utf-8'),
  ) as { routes: ExportedRoute[] }

  // vinext leaves a page out without failing when it needs the request, for its headers for example
  const missing = routes.filter((route) => route.status !== 'rendered')
  if (missing.length > 0) {
    const reasons = missing.map(
      ({ route, reason, error }) => `  ${route}: ${error ?? reason}`,
    )
    throw new Error(
      `These routes were not exported as files:\n${reasons.join('\n')}`,
    )
  }

  const rules: string[] = []

  for (const { route, path = route, headers } of routes) {
    if (route === '/404') continue

    rules.push(rule(path, { Link: headers?.link }))

    const address = withoutDefaultLocale(path)
    if (!address) continue

    // The page says at which address it was rendered, for the router in the browser
    const html = await readFile(`${site}${path}.html`, 'utf-8')
    const parts = html.split(`nav:{"pathname":${JSON.stringify(path)}`)
    if (parts.length !== 2) {
      throw new Error(`${path}.html does not say once where it was rendered`)
    }
    await writeFile(
      `${site}${fileOf(address)}.html`,
      parts.join(`nav:{"pathname":${JSON.stringify(address)}`),
    )
    await copyFile(`${site}${path}.txt`, `${site}${fileOf(address)}.txt`)

    rules.push(
      rule(address, { Link: headers?.link }),
      // The router cannot tell the locale from an address that does not name it
      rule(`${fileOf(address)}.txt`, {
        'X-Vinext-Params': encodeURIComponent(
          JSON.stringify({ locale: DEFAULT_LOCALE }),
        ),
      }),
    )
  }

  await appendFile(`${site}/_headers`, rules.join(''))
  await rm(`${site}/.vite`, { recursive: true, force: true })
}

if (process.argv[1] === import.meta.filename) {
  await finishExport(`${import.meta.dirname}/..`)
}
