'use client'

import { useLocale, useTranslations } from 'next-intl'
import * as React from 'react'

import { Logo } from '~/components/brand/Logo'
import { Button } from '~/components/ui/button/Button'
import { siteInfo } from '~/constants/site'
import { useIsPhone } from '~/hooks/common/use-detected-os'
import { defaultLocale, Link } from '~/i18n/routing'
import { getLocaleOfLanguage, getOpenTarget } from '~/lib/open-in-app'

const subscribeToNothing = () => () => {}
const getSearch = () => window.location.search
const getOwnLocale = () => getLocaleOfLanguage(navigator.language)
// The file is the same for every link and every reader
const notKnown = () => null

/**
 * Opens what a link into the web app asked for: in the app on a phone, and in the web app on a
 * computer. An email does not know where it is read, so its links come here.
 */
export const OpenInApp: Component = () => {
  const t = useTranslations('open')
  const locale = useLocale()
  const isPhone = useIsPhone()
  const search = React.useSyncExternalStore<string | null>(
    subscribeToNothing,
    getSearch,
    notKnown,
  )
  const ownLocale = React.useSyncExternalStore<string | null>(
    subscribeToNothing,
    getOwnLocale,
    notKnown,
  )
  const target = search === null ? null : getOpenTarget(search)
  // Few links name a language, and then this is the page in the site's first one
  const nextUrl = !target
    ? null
    : !isPhone
      ? target.web
      : locale === defaultLocale && ownLocale && ownLocale !== locale
        ? `/${ownLocale}/open${search}`
        : null

  React.useEffect(() => {
    if (nextUrl) window.location.replace(nextUrl)
  }, [nextUrl])

  return (
    <section className="mx-auto flex min-h-[70vh] w-full max-w-sm flex-col items-center justify-center px-6 pt-24 text-center">
      <Logo className="size-16" />
      {target && isPhone && !nextUrl ? (
        <>
          <h1 className="mt-8 text-2xl font-semibold tracking-tight text-balance text-text">
            {t(target.isPlanPage ? 'planTitle' : 'title')}
          </h1>
          <p className="mt-3 text-base text-pretty text-text-secondary">
            {t(target.isPlanPage ? 'planBody' : 'body')}
          </p>
          <Button asChild size="lg" className="mt-8 w-full max-w-60">
            <a href={target.app}>{t('open')}</a>
          </Button>
          <p className="mt-6 text-sm text-text-secondary">
            {t.rich('install', {
              link: (chunks) => (
                <Link href="/download" className="text-accent">
                  {chunks}
                </Link>
              ),
            })}
          </p>
        </>
      ) : (
        <p className="mt-8 text-base text-text-secondary">
          {t.rich('opening', {
            link: (chunks) => (
              <a href={nextUrl ?? siteInfo.appUrl} className="text-accent">
                {chunks}
              </a>
            ),
          })}
        </p>
      )}
    </section>
  )
}
