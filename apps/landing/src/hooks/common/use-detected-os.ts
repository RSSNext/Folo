import * as React from 'react'

import type { OS } from '~/constants/download'
import { detectPlatform } from '~/lib/platform'

const subscribeToNothing = () => () => {}
const detectOwnOS = () => detectPlatform(navigator.userAgent.toLowerCase())
const noOS = () => null

/**
 * What the browser runs on. The pages are one file for everybody, so this is null in the file, and
 * the browser fills it in before it first draws the page.
 */
export const useDetectedOS = () =>
  React.useSyncExternalStore<OS | null>(subscribeToNothing, detectOwnOS, noOS)

/**
 * Whether this is a phone or a tablet. Those are not shown the web app: every address of it answers
 * them with this site's home page.
 */
export const useIsPhone = () => {
  const os = useDetectedOS()
  return os === 'iOS' || os === 'Android'
}
