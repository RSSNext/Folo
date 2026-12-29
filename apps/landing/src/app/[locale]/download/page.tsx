import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'

import { DownloadHero } from '~/components/widgets/download/DownloadHero'
import { PlatformDownloads } from '~/components/widgets/download/PlatformDownloads'
import { defaultLocale, generateLocaleParams, locales } from '~/i18n/routing'
import { getLocaleAlternates } from '~/lib/seo'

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
  const t = await getTranslations({ locale, namespace: 'download.metadata' })

  return {
    title: t('title'),
    description: t('description'),
    alternates: getLocaleAlternates(locale, '/download'),
  }
}

export default function DownloadPage() {
  return (
    <>
      <DownloadHero />
      <PlatformDownloads />
    </>
  )
}
