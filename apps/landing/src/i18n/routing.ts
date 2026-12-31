import { createNavigation } from 'next-intl/navigation'
import { defineRouting } from 'next-intl/routing'

export const routing = defineRouting({
  locales: ['en', 'zh', 'jp'],
  defaultLocale: 'en',
  localePrefix: 'as-needed',
})

export const { locales, defaultLocale } = routing

/** `generateStaticParams` of every page: the site is exported as files, one per page and locale. */
export const generateLocaleParams = () => locales.map((locale) => ({ locale }))

export const { Link, redirect, usePathname, useRouter, getPathname } =
  createNavigation(routing)
