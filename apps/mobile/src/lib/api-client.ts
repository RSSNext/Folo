import { trackServerTime } from "@follow/store/sync/server-clock"
import { whoami } from "@follow/store/user/getters"
import { userActions, userSyncService } from "@follow/store/user/store"
import { trackApiConnection } from "@follow/utils/api-connection"
import { createMobileAPIHeaders } from "@follow/utils/headers"
import { createUnauthorizedSessionCheck } from "@follow/utils/session-check"
import { FollowClient } from "@follow-app/client-sdk"
import { fetch } from "expo/fetch"
import { nativeApplicationVersion } from "expo-application"
import { Platform } from "react-native"
import DeviceInfo from "react-native-device-info"

import { setApiUnreachable } from "@/src/atoms/api-connection"

import { getAuthStateRevision, getCookie, getLastAuthStateChangeAt } from "./auth"
import { getClientId, getSessionId } from "./client-session"
import { getUserAgent } from "./native/user-agent"
import { destination } from "./navigation/biz/Destination"
import { trackFetch } from "./network-activity"
import { proxyEnv } from "./proxy-env"

// Tracked so a runtime reload can wait for the requests to settle first (see `reload-app.ts`).
const trackedFetch = trackFetch(fetch)

export const followClient = new FollowClient({
  credentials: "omit",
  timeout: 60_000,
  baseURL: proxyEnv.API_URL,
  fetch: async (input, options = {}) => trackedFetch(input.toString(), options as any) as any,
})

export const followApi = followClient.api

trackServerTime(followClient)

followClient.addRequestInterceptor(async (ctx) => {
  const { url } = ctx

  try {
    const urlObj = new URL(url)
    urlObj.searchParams.set("t", Date.now().toString())
    ctx.url = urlObj.toString()
  } catch {
    /* empty */
  }

  return ctx
})
followClient.addRequestInterceptor(async (ctx) => {
  const { options } = ctx
  ;(options as typeof options & { __followAuthRevision?: number }).__followAuthRevision =
    getAuthStateRevision()

  const header = options.headers || {}
  header["X-Client-Id"] = getClientId()
  header["X-Session-Id"] = getSessionId()
  header["User-Agent"] = await getUserAgent()
  header["cookie"] = await getCookie()

  const apiHeader = createMobileAPIHeaders({
    version: nativeApplicationVersion || "",
    rnPlatform: {
      OS: Platform.OS,
      isPad: Platform.OS === "ios" && Platform.isPad,
    },
    installerPackageName: await DeviceInfo.getInstallerPackageName(),
  })

  options.headers = {
    ...header,
    ...apiHeader,
  }
  return ctx
})

const getRequestCookie = (headers: HeadersInit | undefined) => {
  if (!headers) {
    return
  }

  if (headers instanceof Headers) {
    return headers.get("cookie") ?? undefined
  }

  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === "cookie")?.[1]
  }

  return Object.entries(headers).find(([key]) => key.toLowerCase() === "cookie")?.[1]
}

const getRequestAuthRevision = (options: Record<string, unknown>) => {
  const revision = options.__followAuthRevision
  return typeof revision === "number" ? revision : undefined
}

const signOutLocally = async () => {
  await userActions.removeCurrentUser()
  destination.Login()
}

// A revoked session keeps its cookie, so the cookie alone does not say the user is signed in.
const checkSessionAfterUnauthorized = createUnauthorizedSessionCheck({
  isSignedIn: () => !!whoami(),
  fetchSession: () => userSyncService.whoami(),
  getAuthRevision: getAuthStateRevision,
  onSessionGone: signOutLocally,
})

followClient.addResponseInterceptor(async (ctx) => {
  const { options, response } = ctx
  if (response.status === 401) {
    let currentCookie: string
    try {
      currentCookie = await getCookie()
    } catch {
      // The stored session can't be read right now (a locked device), so it isn't known to be gone
      return ctx.response
    }
    const requestCookie = getRequestCookie(options.headers)
    const requestAuthRevision = getRequestAuthRevision(options as Record<string, unknown>)
    const currentAuthRevision = getAuthStateRevision()

    if (typeof requestAuthRevision === "number" && requestAuthRevision < currentAuthRevision) {
      return ctx.response
    }

    if (currentCookie && requestCookie !== currentCookie) {
      return ctx.response
    }

    if (Date.now() - getLastAuthStateChangeAt() < 10_000) {
      return ctx.response
    }

    if (currentCookie) {
      void checkSessionAfterUnauthorized()
      return ctx.response
    }

    void signOutLocally()
  } else if (response.status >= 400) {
    // try {
    //   const isJSON = response.headers.get("content-type")?.includes("application/json")
    //   const json = isJSON ? await response.json() : null
    //   if (isJSON && json?.code?.toString().startsWith("11")) {
    //   }
    // } catch (error) {
    //   console.error(`Request failed with status ${response.status}`, error)
    // }
  }

  return ctx.response
})

/** Whether the API answers at all. Any HTTP status counts; the endpoint needs no session. */
const probeApiReachability = async () => {
  await trackedFetch(`${proxyEnv.API_URL}/status/configs`, {
    signal: AbortSignal.timeout(10_000),
  })
  return true
}

const apiRecoveredListeners = new Set<() => void>()

/** Called when the API answers again after it could not be reached. */
export const onApiRecovered = (listener: () => void) => {
  apiRecoveredListeners.add(listener)
  return () => {
    apiRecoveredListeners.delete(listener)
  }
}

trackApiConnection(followClient, {
  probe: probeApiReachability,
  onUnreachable: () => setApiUnreachable(true),
  onRecovered: () => {
    setApiUnreachable(false)
    for (const listener of apiRecoveredListeners) {
      try {
        listener()
      } catch (error) {
        console.error("[api-connection] recovery listener threw", error)
      }
    }
  },
})
