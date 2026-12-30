import { useSyncExternalStore } from "react"

/** After this long a page has not opened, and another provider's may */
const OPENING_TIMEOUT_MS = 10_000

interface SocialSignIn {
  provider: string
  timer?: ReturnType<typeof setTimeout>
}

/** The one that is under way on this page */
let current: SocialSignIn | null = null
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

const handlePageShow = (event: PageTransitionEvent) => {
  if (event.persisted && current) end(current)
}

/**
 * Starts a sign-in with a provider, unless another one is under way. That is until it has failed,
 * until one comes back to the page, which a browser can show just as it was left, or until the
 * provider's page has not opened.
 *
 * The server knows a sign-in again by a cookie, which has the last one alone. Of two that are started
 * at once the browser can go on with the first, which then comes back with `state_mismatch`.
 */
export const startSocialSignIn = async (
  provider: string,
  open: () => Promise<{ error: unknown }>,
  timeoutMs = OPENING_TIMEOUT_MS,
) => {
  if (current) return
  const signIn: SocialSignIn = { provider }
  signIn.timer = setTimeout(() => end(signIn), timeoutMs)
  window.addEventListener("pageshow", handlePageShow)
  setCurrent(signIn)

  try {
    const { error } = await open()
    if (error) end(signIn)
  } catch (error) {
    console.error(`[auth] sign-in with ${provider} failed`, error)
    end(signIn)
  }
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
