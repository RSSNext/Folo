import { useEffect } from "react"

import { setIntegrationIdentify } from "~/initialize/helper"
import { useSyncImageProxyAccess } from "~/lib/img-proxy"
import { useAuthSessionCookieRefresh, useSession } from "~/queries/auth"

export const UserProvider = () => {
  const { session } = useSession()
  useAuthSessionCookieRefresh(!!session?.user)
  useSyncImageProxyAccess()

  useEffect(() => {
    if (!session?.user) return

    setIntegrationIdentify(session.user)
  }, [session?.user])

  return null
}
