import { WEB_BUILD } from "@follow/shared/constants"
import { useUserRole, useWhoami } from "@follow/store/user/hooks"
import type { ImageProxyAccess } from "@follow/utils/img-proxy"
import {
  getImageProxyUrl as getImageProxyUrlUtils,
  replaceImgUrlIfNeed as replaceImgUrlIfNeedUtils,
  resolveImageProxyAccess,
} from "@follow/utils/img-proxy"
import { getStorageNS } from "@follow/utils/ns"
import { atomWithStorage } from "jotai/utils"
import { useCallback, useEffect } from "react"

import { useServerConfigs } from "~/atoms/server-configs"
import { createAtomHooks } from "~/lib/jotai"

const [, , useLastImageProxyAccess, , , setLastImageProxyAccess] = createAtomHooks(
  atomWithStorage<ImageProxyAccess | null>(getStorageNS("image-proxy-access"), null, undefined, {
    getOnInit: true,
  }),
)

export const useCanUseImageProxy = () => {
  const userId = useWhoami()?.id
  const role = useUserRole()
  const serverConfig = useServerConfigs()
  const lastAccess = useLastImageProxyAccess()
  return resolveImageProxyAccess({
    userId,
    role,
    plans: serverConfig?.PAYMENT_PLAN_LIST,
    lastAccess,
  })
}

/** Keeps the image proxy access of the account once its role and plans are known, for the next launch. */
export const useSyncImageProxyAccess = () => {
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
}

export const useReplaceImgUrlIfNeed = () => {
  const canUseProxy = useCanUseImageProxy()

  return useCallback(
    (url?: string) => {
      return replaceImgUrlIfNeedUtils({
        url,
        inBrowser: WEB_BUILD,
        canUseProxy,
      })
    },
    [canUseProxy],
  )
}

export const useGetImageProxyUrl = () => {
  const canUseProxy = useCanUseImageProxy()

  return useCallback(
    (params: Omit<Parameters<typeof getImageProxyUrlUtils>[0], "canUseProxy">) => {
      return getImageProxyUrlUtils({
        canUseProxy,
        ...params,
      })
    },
    [canUseProxy],
  )
}
