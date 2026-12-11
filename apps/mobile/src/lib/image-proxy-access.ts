import { useUserRole, useWhoami } from "@follow/store/user/hooks"
import type { JotaiSyncStorage } from "@follow/utils"
import type { ImageProxyAccess } from "@follow/utils/img-proxy"
import { resolveImageProxyAccess } from "@follow/utils/img-proxy"
import { atomWithStorage } from "jotai/utils"
import { useEffect } from "react"

import { useServerConfigs } from "@/src/atoms/server-configs"

import { createAtomHooks, JotaiPersistSyncStorage } from "./jotai"

const [, , useLastImageProxyAccess, , , setLastImageProxyAccess] = createAtomHooks(
  atomWithStorage<ImageProxyAccess | null>(
    "follow-rn-image-proxy-access",
    null,
    JotaiPersistSyncStorage as JotaiSyncStorage<ImageProxyAccess | null>,
    { getOnInit: true },
  ),
)

/** Whether the image proxy resizes images for the signed-in user, as the plan allows. */
export const useCanUseImageProxy = () => {
  const userId = useWhoami()?.id
  const role = useUserRole()
  const plans = useServerConfigs()?.PAYMENT_PLAN_LIST
  const lastAccess = useLastImageProxyAccess()
  return resolveImageProxyAccess({ userId, role, plans, lastAccess })
}

/** Keeps the image proxy access of the account once its role and plans are known, for the next launch. */
export const ImageProxyAccessSync = () => {
  const userId = useWhoami()?.id
  const role = useUserRole()
  const plans = useServerConfigs()?.PAYMENT_PLAN_LIST

  useEffect(() => {
    if (!userId || !role || !plans) return
    const canUseProxy = resolveImageProxyAccess({ userId, role, plans })
    setLastImageProxyAccess((last) =>
      last?.userId === userId && last.canUseProxy === canUseProxy ? last : { userId, canUseProxy },
    )
  }, [userId, role, plans])

  return null
}
