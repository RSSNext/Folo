import { whoami } from "@follow/store/user/getters"
import { fetchSessionUser } from "@follow/store/user/hooks"

import { oneTimeToken } from "~/lib/auth"
import { handleSessionChanges } from "~/queries/auth"

// The server knows whether the session is still good. Without an answer, go by who was signed in.
const isSignedIn = () =>
  fetchSessionUser().then(
    (session) => !!session?.user,
    () => !!whoami(),
  )

/**
 * Sign in with the token of a link that the browser opened. Somebody who is signed in already is
 * asked first, as the link may be for another account.
 */
export const applySignInLink = async (
  token: string,
  { confirmSwitch }: { confirmSwitch: () => Promise<boolean> },
) => {
  if ((await isSignedIn()) && !(await confirmSwitch())) return

  await oneTimeToken.apply({ token })
  handleSessionChanges()
}
