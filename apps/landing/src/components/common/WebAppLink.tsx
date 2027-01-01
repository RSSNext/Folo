'use client'

import type { ComponentPropsWithoutRef } from 'react'

import { siteInfo } from '~/constants/site'
import { useIsPhone } from '~/hooks/common/use-detected-os'
import { Link } from '~/i18n/routing'

interface WebAppLinkProps extends Omit<
  ComponentPropsWithoutRef<'a'>,
  'href' | 'target' | 'rel'
> {
  /** A path of the web app */
  path?: string
  /** Where a phone goes instead, as it is not shown the web app */
  onPhone?: string
}

/** A link into the web app */
export const WebAppLink = ({
  path = '',
  onPhone = '/download',
  ...props
}: WebAppLinkProps) => {
  const isPhone = useIsPhone()

  return isPhone ? (
    <Link href={onPhone} {...props} />
  ) : (
    <a
      href={`${siteInfo.appUrl}${path}`}
      target="_blank"
      rel="noreferrer noopener"
      {...props}
    />
  )
}
