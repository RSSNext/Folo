export const IMAGE_PROXY_URL = "https://img.folo.is"

export const imageRefererMatches = [
  {
    url: /^https:\/\/\w+\.sinaimg\.cn/,
    referer: "https://weibo.com",
  },
  {
    url: /^https:\/\/i\.pximg\.net/,
    referer: "https://www.pixiv.net",
  },
  {
    url: /^https:\/\/cdnfile\.sspai\.com/,
    referer: "https://sspai.com",
  },
  {
    url: /^https:\/\/(?:\w|-)+\.cdninstagram\.com/,
    referer: "https://www.instagram.com",
  },
  {
    url: /^https:\/\/sp1\.piokok\.com/,
    referer: "https://www.piokok.com",
    force: true,
  },
  {
    url: /^https?:\/\/[\w-]+\.xhscdn\.com/,
    referer: "https://www.xiaohongshu.com",
  },
]

const webpCloudPublicServicesMatches = [
  // https://docs.webp.se/public-services/github-avatar/
  {
    url: /^https:\/\/avatars\.githubusercontent\.com\/u\//,
    target: "https://avatars-githubusercontent-webp.webp.se/u/",
  },
]

export const getImageProxyUrl = ({
  url,
  width,
  height,
  canUseProxy,
}: {
  url: string
  width?: number
  height?: number
  canUseProxy?: boolean
}) => {
  if (!canUseProxy) {
    return url
  }
  return `${IMAGE_PROXY_URL}?url=${encodeURIComponent(url)}&width=${width ? Math.round(width) : ""}&height=${height ? Math.round(height) : ""}`
}

/**
 * The URLs to load an image from, best first. With the image proxy, the resized copy comes first
 * and the original is the fallback. Without it, the original comes first and the fallback is the
 * proxy without a size: that passes the original through untransformed, for hosts the client
 * cannot reach or that refuse its requests.
 */
export const getImageLoadUrls = ({
  url,
  width,
  height,
  canUseProxy,
}: {
  url: string
  width?: number
  height?: number
  canUseProxy: boolean
}): [primary: string, fallback: string] => {
  if (canUseProxy) {
    return [getImageProxyUrl({ url, width, height, canUseProxy }), url]
  }
  return [url, getImageProxyUrl({ url, canUseProxy: true })]
}

export type ImageSource = { url: string; type: "proxy" | "origin" }

/**
 * The sources the desktop and web media component tries, best first. A caller that wants no proxy
 * gets the original alone. With the image proxy, the resized copy and the original come in the
 * order the caller prefers. Without it, as getImageLoadUrls does on mobile, the original comes
 * first and the proxy without a size, which passes it through untransformed, is the fallback.
 */
export const getImageSources = ({
  url,
  width,
  height,
  canUseProxy,
  useProxy,
  preferOrigin,
}: {
  url: string
  width?: number
  height?: number
  canUseProxy: boolean
  /** Whether the caller wants the proxy at all */
  useProxy: boolean
  preferOrigin?: boolean
}): ImageSource[] => {
  const origin: ImageSource = { url, type: "origin" }
  if (!useProxy) return [origin]
  if (!canUseProxy) {
    const [, passThrough] = getImageLoadUrls({ url, canUseProxy })
    return [origin, { url: passThrough, type: "proxy" }]
  }

  const resized: ImageSource = {
    url: getImageProxyUrl({ url, width, height, canUseProxy }),
    type: "proxy",
  }
  return preferOrigin ? [origin, resized] : [resized, origin]
}

type ImageProxyPlan = {
  role: string
  limit: { SECURE_IMAGE_PROXY?: boolean }
}

/** The image proxy access last seen for an account, kept across launches. */
export type ImageProxyAccess = {
  userId: string
  canUseProxy: boolean
}

/**
 * Whether the image proxy resizes images for the signed-in user: only a plan with
 * `SECURE_IMAGE_PROXY` gets it, and signed-out users load the originals. The role and the plans
 * load after launch. Until both are known, the access last seen for the same account stands in,
 * so a paying user does not load the originals first and swap them for the resized copies.
 */
export const resolveImageProxyAccess = ({
  userId,
  role,
  plans,
  lastAccess,
}: {
  userId?: string | null
  role?: string | null
  plans?: readonly ImageProxyPlan[] | null
  lastAccess?: ImageProxyAccess | null
}): boolean => {
  if (!userId) return false
  if (role && plans) {
    return plans.some((plan) => plan.role === role && plan.limit.SECURE_IMAGE_PROXY === true)
  }
  return lastAccess?.userId === userId && lastAccess.canUseProxy
}

export const replaceImgUrlIfNeed = ({
  url,
  inBrowser,
  canUseProxy,
}: {
  url?: string
  inBrowser?: boolean
  canUseProxy?: boolean
}) => {
  if (!url) return url

  for (const rule of webpCloudPublicServicesMatches) {
    if (rule.url.test(url)) {
      return url.replace(rule.url, rule.target)
    }
  }

  for (const rule of imageRefererMatches) {
    if ((inBrowser || rule.force) && rule.url.test(url)) {
      return getImageProxyUrl({ url, width: 0, height: 0, canUseProxy })
    }
  }
  return url
}
