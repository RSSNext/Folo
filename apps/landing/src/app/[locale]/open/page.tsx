import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'

import { OpenInApp } from '~/components/widgets/open/OpenInApp'
import { defaultLocale, generateLocaleParams, locales } from '~/i18n/routing'

type LocaleParams = { locale?: string }

const localeSet = new Set(locales)

export const generateStaticParams = generateLocaleParams

export async function generateMetadata({
  params,
}: {
  params: Promise<LocaleParams> | LocaleParams | undefined
}): Promise<Metadata> {
  const localeFromParams = params ? (await params).locale : undefined
  const locale =
    localeFromParams &&
    localeSet.has(localeFromParams as (typeof locales)[number])
      ? localeFromParams
      : defaultLocale
  const t = await getTranslations({ locale, namespace: 'open' })

  return {
    title: t('title'),
    // A step on the way from a link, with nothing to find by itself
    robots: { index: false, follow: false },
  }
}

export default function OpenPage() {
  return <OpenInApp />
}
