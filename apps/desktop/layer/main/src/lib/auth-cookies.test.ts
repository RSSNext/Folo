import { BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME } from "@follow/shared/auth-cookie"
import type { Cookie, CookiesSetDetails, Session } from "electron"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  buildManagedAuthCookieHeader,
  buildManagedAuthCookieHeaderFromSetCookieHeader,
  dedupeManagedAuthCookies,
  getManagedAuthCookieNames,
  persistManagedAuthCookiesFromSetCookieHeader,
} from "./auth-cookies"

/** Keeps cookies as Electron does, and remembers which values it held after every step */
const createCookieJar = (initial: Pick<Cookie, "domain" | "hostOnly" | "value">[]) => {
  let cookies = initial.map((cookie) => ({
    ...cookie,
    name: BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME,
    path: "/",
    secure: true,
  }))
  const values = () => cookies.map((cookie) => cookie.value)
  const history = [values()]
  const isSentTo = (cookie: Pick<Cookie, "domain" | "hostOnly">, host: string) => {
    const domain = cookie.domain!.replace(/^\./, "")
    return host === domain || (!cookie.hostOnly && host.endsWith(`.${domain}`))
  }

  const session = {
    cookies: {
      get: async () => [...cookies],
      set: async (details: CookiesSetDetails) => {
        const hostOnly = !details.domain
        const domain = details.domain ?? new URL(details.url).hostname
        cookies = cookies.filter(
          (cookie) =>
            cookie.name !== details.name ||
            cookie.hostOnly !== hostOnly ||
            cookie.domain!.replace(/^\./, "") !== domain.replace(/^\./, ""),
        )
        cookies.push({
          name: details.name!,
          value: details.value!,
          domain: hostOnly ? domain : `.${domain.replace(/^\./, "")}`,
          hostOnly,
          path: "/",
          secure: true,
        })
        history.push(values())
      },
      remove: async (url: string, name: string) => {
        const { hostname } = new URL(url)
        cookies = cookies.filter((cookie) => cookie.name !== name || !isSentTo(cookie, hostname))
        history.push(values())
      },
    },
  } as unknown as Session

  return { history, session, values }
}

const setSessionCookie = (value: string, attributes = "") =>
  `${BETTER_AUTH_SECURE_SESSION_TOKEN_COOKIE_NAME}=${value}; Max-Age=2592000; Path=/;${attributes} HttpOnly; Secure; SameSite=None`

describe("auth cookies", () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  it("builds a cookie header from managed auth cookies only", () => {
    const header = buildManagedAuthCookieHeader([
      { name: "__Secure-better-auth.session_token", value: "session-token" },
      { name: "two_factor", value: "two-factor-token" },
      { name: "dont_remember", value: "true" },
      { name: "unrelated", value: "ignore-me" },
    ])

    expect(header).toBe(
      "__Secure-better-auth.session_token=session-token; two_factor=two-factor-token; dont_remember=true",
    )
  })

  it("deduplicates session token cookies when building a cookie header", () => {
    const header = buildManagedAuthCookieHeader([
      {
        name: "better-auth.session_token",
        value: "legacy-token",
        domain: ".api.folo.is",
        hostOnly: false,
        path: "/",
        secure: true,
      },
      {
        name: "__Secure-better-auth.session_token",
        value: "domain-token",
        domain: ".api.folo.is",
        hostOnly: false,
        path: "/",
        secure: true,
      },
      {
        name: "__Secure-better-auth.session_token",
        value: "host-token.signature",
        domain: "api.folo.is",
        hostOnly: true,
        path: "/",
        secure: true,
      },
      { name: "two_factor", value: "two-factor-token" },
    ])

    expect(header).toBe(
      "__Secure-better-auth.session_token=host-token.signature; two_factor=two-factor-token",
    )
  })

  it("includes the two-factor cookie in managed names", () => {
    expect(getManagedAuthCookieNames()).toContain("two_factor")
  })

  it("keeps prefixed two-factor cookies from a set-cookie header", () => {
    const header = buildManagedAuthCookieHeaderFromSetCookieHeader(
      [
        "__Secure-better-auth.two_factor=signed-two-factor; Path=/; HttpOnly; Secure; SameSite=Lax",
        "better-auth.last_used_login_method=email; Path=/; HttpOnly; Secure; SameSite=Lax",
      ].join(", "),
    )

    expect(header).toBe(
      "__Secure-better-auth.two_factor=signed-two-factor; better-auth.last_used_login_method=email",
    )
  })

  it("persists managed auth cookies and removes expired ones from a set-cookie header", async () => {
    const set = vi.fn().mockImplementation(async () => {})
    const remove = vi.fn().mockImplementation(async () => {})
    const get = vi.fn().mockResolvedValue([])

    await persistManagedAuthCookiesFromSetCookieHeader({
      apiURL: "https://api.folo.is",
      session: {
        cookies: { get, set, remove },
      } as unknown as Session,
      setCookieHeader: [
        "two_factor=two-factor-token; Path=/; HttpOnly; Secure; SameSite=None",
        "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None",
      ].join(", "),
    })

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://api.folo.is",
        name: "two_factor",
        value: "two-factor-token",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "no_restriction",
      }),
    )
    expect(remove).not.toHaveBeenCalled()
  })

  it("persists session token cookies across app restarts when the server sends Max-Age", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-12T00:00:00.000Z"))

    const set = vi.fn().mockImplementation(async () => {})
    const remove = vi.fn().mockImplementation(async () => {})
    const get = vi.fn().mockResolvedValue([])

    await persistManagedAuthCookiesFromSetCookieHeader({
      apiURL: "https://api.folo.is",
      session: {
        cookies: { get, set, remove },
      } as unknown as Session,
      setCookieHeader:
        "__Secure-better-auth.session_token=session-token; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=None",
    })

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "__Secure-better-auth.session_token",
        value: "session-token",
        expirationDate: 1_781_136_000,
      }),
    )
  })

  it("keeps rememberMe=false session token cookies session-scoped", async () => {
    const set = vi.fn().mockImplementation(async () => {})
    const remove = vi.fn().mockImplementation(async () => {})
    const get = vi.fn().mockResolvedValue([])

    await persistManagedAuthCookiesFromSetCookieHeader({
      apiURL: "https://api.folo.is",
      session: {
        cookies: { get, set, remove },
      } as unknown as Session,
      setCookieHeader:
        "__Secure-better-auth.session_token=session-token; Path=/; HttpOnly; Secure; SameSite=None",
    })

    expect(set).toHaveBeenCalledWith(
      expect.not.objectContaining({
        expirationDate: expect.any(Number),
      }),
    )
  })

  it("never leaves a moment without the session while its cookie is replaced", async () => {
    const jar = createCookieJar([{ value: "old", domain: "api.folo.is", hostOnly: true }])

    await persistManagedAuthCookiesFromSetCookieHeader({
      apiURL: "https://api.folo.is",
      session: jar.session,
      setCookieHeader: setSessionCookie("new"),
    })

    expect(jar.values()).toEqual(["new"])
    expect(jar.history).not.toContainEqual([])
  })

  it("takes away another cookie of the same name, and none that is needed meanwhile", async () => {
    const jar = createCookieJar([
      { value: "stale", domain: ".api.folo.is", hostOnly: false },
      { value: "old", domain: "api.folo.is", hostOnly: true },
    ])

    await persistManagedAuthCookiesFromSetCookieHeader({
      apiURL: "https://api.folo.is",
      session: jar.session,
      setCookieHeader: setSessionCookie("new"),
    })

    expect(jar.values()).toEqual(["new"])
    for (const values of jar.history) {
      expect(values.includes("old") || values.includes("new")).toBe(true)
    }
  })

  it("keeps the new cookie when the old one was for this host alone", async () => {
    const jar = createCookieJar([{ value: "stale", domain: "api.folo.is", hostOnly: true }])

    await persistManagedAuthCookiesFromSetCookieHeader({
      apiURL: "https://api.folo.is",
      session: jar.session,
      setCookieHeader: setSessionCookie("new", " Domain=api.folo.is;"),
    })

    expect(jar.values()).toEqual(["new"])
  })

  it("removes stale duplicate session token cookies while keeping the secure host-only cookie", async () => {
    const remove = vi.fn().mockImplementation(async () => {})
    const get = vi.fn().mockResolvedValue([
      {
        name: "better-auth.session_token",
        value: "legacy-token",
        domain: ".api.folo.is",
        hostOnly: false,
        path: "/",
        secure: true,
        sameSite: "no_restriction",
      },
      {
        name: "__Secure-better-auth.session_token",
        value: "domain-token",
        domain: ".api.folo.is",
        hostOnly: false,
        path: "/",
        secure: true,
        sameSite: "no_restriction",
      },
      {
        name: "__Secure-better-auth.session_token",
        value: "host-token.signature",
        domain: "api.folo.is",
        hostOnly: true,
        path: "/",
        secure: true,
        sameSite: "no_restriction",
      },
    ])

    await dedupeManagedAuthCookies({
      apiURL: "https://api.folo.is",
      session: {
        cookies: { get, remove },
      } as unknown as Session,
    })

    expect(remove).toHaveBeenCalledWith(
      "https://__folo_cookie_cleanup__.api.folo.is/",
      "better-auth.session_token",
    )
    expect(remove).toHaveBeenCalledWith(
      "https://__folo_cookie_cleanup__.api.folo.is/",
      "__Secure-better-auth.session_token",
    )
    expect(remove).toHaveBeenCalledTimes(2)
  })
})
