import "./load-env"

import { requestContext } from "@fastify/request-context"
import { env } from "@follow/shared/env.ssr"
import { createSSRAPIHeaders } from "@follow/utils/headers"
import { FollowClient } from "@follow-app/client-sdk"
import { ofetch } from "ofetch"

import PKG from "../../../desktop/package.json"

/** Where a server finds the API in its own network. The browser still asks VITE_API_URL. */
const API_ORIGIN = process.env.API_ORIGIN

/**
 * The API limits how often a visitor may ask, and knows them by this header, which Cloudflare sets on
 * the way to VITE_API_URL. A server that does not go that way has to say itself for whom it asks. All
 * visitors would share one limit otherwise.
 */
const getVisitorHeaders = (): Record<string, string> => {
  const address = API_ORIGIN && requestContext.get("req")?.headers["x-folo-client-address"]
  return address ? { "CF-Connecting-IP": String(address) } : {}
}

const getBaseURL = () => {
  if (API_ORIGIN) return API_ORIGIN

  const req = requestContext.get("req")!
  const { host } = req.headers
  let baseURL = env.VITE_API_URL

  if (env.VITE_API_URL.startsWith("/")) {
    baseURL = `http://${host}${env.VITE_API_URL}`
  }
  return baseURL
}

export const createApiFetch = () => {
  const baseURL = getBaseURL()

  return ofetch.create({
    credentials: "include",
    retry: false,
    cache: "no-store",
    onRequest(context) {
      if (__DEV__) console.info(`request: ${context.request}`)

      const header = new Headers(context.options.headers)

      const headers = { ...createSSRAPIHeaders({ version: PKG.version }), ...getVisitorHeaders() }

      Object.entries(headers).forEach(([key, value]) => {
        header.set(key, value)
      })

      context.options.headers = header
    },
    onRequestError(context) {
      if (context.error.name === "AbortError") {
        return
      }
    },
    baseURL,
  })
}

export const createFollowClient = () => {
  const authSessionToken = getTokenFromCookie(requestContext.get("req")?.headers.cookie || "")

  const baseURL = getBaseURL()

  const client = new FollowClient({
    credentials: "include",
    timeout: 60_000,
    baseURL,
    fetch: async (input: any, options = {}) => fetch(input.toString(), options),
  })

  client.addRequestInterceptor(async (ctx) => {
    const { options } = ctx
    const header = new Headers(options.headers)

    const headers = { ...createSSRAPIHeaders({ version: PKG.version }), ...getVisitorHeaders() }

    Object.entries(headers).forEach(([key, value]) => {
      header.set(key, value)
    })

    if (authSessionToken) {
      header.set("Cookie", `__Secure-better-auth.session_token=${authSessionToken}`)
    }

    options.headers = Object.fromEntries(header.entries())
    return ctx
  })

  return client
}

export const getTokenFromCookie = (cookie: string) => {
  const parsedCookieMap = cookie
    .split(";")
    .map((item) => item.trim())
    .reduce(
      (acc, item) => {
        const [key, value] = item.split("=")
        acc[key!] = value!
        return acc
      },
      {} as Record<string, string>,
    )
  return parsedCookieMap["__Secure-better-auth.session_token"]
}
