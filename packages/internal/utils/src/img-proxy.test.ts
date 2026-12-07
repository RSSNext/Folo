import { describe, expect, test } from "vitest"

import { getImageLoadUrls, IMAGE_PROXY_URL, resolveImageProxyAccess } from "./img-proxy"

const plans = [
  { role: "free", limit: { SECURE_IMAGE_PROXY: false } },
  { role: "basic", limit: { SECURE_IMAGE_PROXY: true } },
  { role: "plus", limit: { SECURE_IMAGE_PROXY: true } },
]

describe("resolveImageProxyAccess", () => {
  test("follows the plan of a known role", () => {
    expect(resolveImageProxyAccess({ userId: "u1", role: "plus", plans })).toBe(true)
    expect(resolveImageProxyAccess({ userId: "u1", role: "free", plans })).toBe(false)
  })

  test("denies a role without a plan", () => {
    expect(resolveImageProxyAccess({ userId: "u1", role: "trial", plans })).toBe(false)
  })

  test("denies signed-out users, whatever was seen before", () => {
    expect(
      resolveImageProxyAccess({
        userId: null,
        role: null,
        plans,
        lastAccess: { userId: "u1", canUseProxy: true },
      }),
    ).toBe(false)
  })

  test("uses the last access of the same account until the role and plans load", () => {
    const lastAccess = { userId: "u1", canUseProxy: true }
    expect(resolveImageProxyAccess({ userId: "u1", role: null, plans, lastAccess })).toBe(true)
    expect(resolveImageProxyAccess({ userId: "u1", role: "plus", plans: null, lastAccess })).toBe(
      true,
    )
    expect(resolveImageProxyAccess({ userId: "u2", role: null, plans, lastAccess })).toBe(false)
    expect(resolveImageProxyAccess({ userId: "u1", role: null, plans })).toBe(false)
  })

  test("prefers the known plan over the last access", () => {
    expect(
      resolveImageProxyAccess({
        userId: "u1",
        role: "free",
        plans,
        lastAccess: { userId: "u1", canUseProxy: true },
      }),
    ).toBe(false)
  })
})

describe("getImageLoadUrls", () => {
  const url = "https://example.com/a.jpg"
  const encoded = encodeURIComponent(url)

  test("loads the resized copy first with the image proxy", () => {
    expect(getImageLoadUrls({ url, width: 288, height: 288, canUseProxy: true })).toEqual([
      `${IMAGE_PROXY_URL}?url=${encoded}&width=288&height=288`,
      url,
    ])
  })

  test("loads the original first without the image proxy, then the proxy without a size", () => {
    expect(getImageLoadUrls({ url, width: 288, height: 288, canUseProxy: false })).toEqual([
      url,
      `${IMAGE_PROXY_URL}?url=${encoded}&width=&height=`,
    ])
  })
})
