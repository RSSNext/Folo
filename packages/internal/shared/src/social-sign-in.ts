import { useSyncExternalStore } from "react"

/** A server that has not answered after this long is not waited for any more */
const ANSWER_TIMEOUT_MS = 30_000
/** Nor is a provider's page that has not opened after this long, as another provider's may */
const OPENING_TIMEOUT_MS = 10_000
/** For how long the desktop app opens no second page in the browser */
const BROWSER_OPENING_MS = 1000

interface SocialSignIn {
  provider: string
  timer?: ReturnType<typeof setTimeout>
}

/** The one that is under way on this page */
let current: SocialSignIn | null = null
/** Whether one was not waited for any more, which may still go on */
let hasGivenUp = false
const listeners = new Set<() => void>()

const setCurrent = (signIn: SocialSignIn | null) => {
  current = signIn
  for (const listener of listeners) listener()
}

const end = (signIn: SocialSignIn) => {
  if (current !== signIn) return
  clearTimeout(signIn.timer)
  window.removeEventListener("pageshow", handlePageShow)
  setCurrent(null)
}

const giveUpAfter = (signIn: SocialSignIn, ms: number) => {
  clearTimeout(signIn.timer)
  signIn.timer = setTimeout(() => {
    hasGivenUp = true
    end(signIn)
  }, ms)
}

const handlePageShow = (event: PageTransitionEvent) => {
  if (event.persisted && current) end(current)
}

/**
 * Starts a sign-in with a provider, or the linking of one, unless another is under way. That is until
 * it has failed, until one comes back to the page, which a browser can show just as it was left, or
 * until the server or the provider has taken too long.
 *
 * The server knows a sign-in again by a cookie, which has the last one alone. Of two that are started
 * at once the browser can go on with the first, which then comes back with `state_mismatch`.
 */
export const startSocialSignIn = async (
  provider: string,
  open: () => Promise<{ error: unknown }>,
) => {
  if (current) return
  // The one before must not open its page now, when this one has the cookie
  if (hasGivenUp) window.stop()
  hasGivenUp = false

  const signIn: SocialSignIn = { provider }
  giveUpAfter(signIn, ANSWER_TIMEOUT_MS)
  window.addEventListener("pageshow", handlePageShow)
  setCurrent(signIn)

  try {
    const { error } = await open()
    if (error) end(signIn)
    else if (current === signIn) giveUpAfter(signIn, OPENING_TIMEOUT_MS)
  } catch (error) {
    console.error(`[auth] sign-in with ${provider} failed`, error)
    end(signIn)
  }
}

/** Opens the page that starts a sign-in in the browser, once for two clicks */
export const openSocialSignInPage = (provider: string, open: () => void) => {
  if (current) return
  const signIn: SocialSignIn = { provider }
  signIn.timer = setTimeout(() => end(signIn), BROWSER_OPENING_MS)
  setCurrent(signIn)
  open()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getProvider = () => current?.provider ?? null

/** The provider of the sign-in that is under way, during which no other one can be started */
export const useSocialSignInProvider = () =>
  useSyncExternalStore(subscribe, getProvider, getProvider)
