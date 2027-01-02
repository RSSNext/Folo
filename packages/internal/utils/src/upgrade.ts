/**
 * What the server said when it refused a request because of the user's plan: HTTP 402 with
 * `action: "upgrade"`, naming the limit (such as MAX_RSSHUB_SUBSCRIPTIONS) or the feature.
 */
export interface UpgradeRequirement {
  /** The limit's key, such as MAX_RSSHUB_SUBSCRIPTIONS, or a feature such as PAID_RSSHUB_ROUTE */
  feature?: string
  /** The server's error code, such as 2012 */
  code?: number
  /** The plan's limit; false for a feature the plan doesn't have */
  limitValue?: number | boolean
  attemptedValue?: number
  role?: string
}

type ErrorBody = Record<string, unknown>

const isRecord = (value: unknown): value is ErrorBody => typeof value === "object" && value !== null

const parseBody = (value: unknown): ErrorBody | undefined => {
  if (isRecord(value)) return value
  if (typeof value !== "string") return
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * The upgrade the server asked for, from the SDK's FollowAPIError or an ofetch FetchError, or null
 * for any other error. Older servers answer 402 without the upgrade action, which counts too.
 */
export const getUpgradeRequirement = (error: unknown): UpgradeRequirement | null => {
  if (!isRecord(error)) return null

  const status = Number(error.status ?? error.statusCode)
  const response = isRecord(error.response) ? error.response : undefined
  const body = parseBody(error.data) ?? parseBody(response?._data)
  if (status !== 402 && body?.action !== "upgrade") return null

  const code = Number(body?.code ?? error.serverCode ?? error.code)
  return {
    feature: typeof body?.feature === "string" ? body.feature : undefined,
    code: Number.isFinite(code) ? code : undefined,
    limitValue:
      typeof body?.limitValue === "number" || typeof body?.limitValue === "boolean"
        ? body.limitValue
        : undefined,
    attemptedValue: typeof body?.attemptedValue === "number" ? body.attemptedValue : undefined,
    role: typeof body?.role === "string" ? body.role : undefined,
  }
}

export const PLAN_IDS = ["basic", "plus", "pro"] as const
export type PlanId = (typeof PLAN_IDS)[number]
export type BillingInterval = "month" | "year"

/** A plan to show picked on the plan page, and what led there */
export interface PlanSelection {
  plan?: PlanId
  interval?: BillingInterval
  source?: string
}

/** Reads `plan` and `interval` (month or year) from a query string such as `?plan=plus` */
export const parsePlanSelection = (search: string | URLSearchParams): PlanSelection => {
  const params = typeof search === "string" ? new URLSearchParams(search) : search
  const plan = params.get("plan")?.toLowerCase()
  const interval = params.get("interval")?.toLowerCase()
  const source = params.get("source") ?? undefined
  return {
    plan: (PLAN_IDS as readonly string[]).includes(plan ?? "") ? (plan as PlanId) : undefined,
    interval: interval === "month" || interval === "year" ? interval : undefined,
    source,
  }
}

// Ways to the plan page that people take by themselves, with no pitch in between
const OWN_WAY_SOURCES = new Set(["plan_page", "profile_badge", "profile_menu"])

/**
 * The interval the plan page starts with, unless the link that led there picks one. Who comes by
 * themselves sees yearly first, the better value. Who was sent by a refused request, a notice or
 * an email, or has just left a yearly checkout, sees monthly first: a year at once is a lot to ask
 * of somebody who did not come to buy.
 */
export const getInitialInterval = (
  selection: PlanSelection | null | undefined,
  hasLeftYearlyCheckout = false,
): BillingInterval => {
  if (selection?.interval) return selection.interval
  if (hasLeftYearlyCheckout) return "month"
  return !selection?.source || OWN_WAY_SOURCES.has(selection.source) ? "year" : "month"
}

/** The last checkout an account opened on this device */
export interface LastCheckout {
  plan: string
  interval: BillingInterval
  source: string
  /** When it opened, in milliseconds */
  at: number
}

interface CheckoutStorage {
  get: (key: string) => string | null
  set: (key: string, value: string) => void
  remove: (key: string) => void
}

// A checkout older than this says nothing about a purchase made or a plan page opened today
const LAST_CHECKOUT_MAX_AGE = 14 * 24 * 60 * 60 * 1000

/**
 * Remembers the last checkout of each account on this device: a plan shows up only after the
 * store has told the server, by when nothing else says what led to it, and a yearly checkout that
 * was left is why the plan page starts with monthly the next time.
 */
export const createCheckoutMemory = (storage: CheckoutStorage) => {
  const keyOf = (userId: string) => `folo:last-checkout:${userId}`

  const last = (userId: string | null | undefined, now = Date.now()): LastCheckout | null => {
    if (!userId) return null
    try {
      const value = parseBody(storage.get(keyOf(userId)) ?? undefined)
      if (!value) return null
      const { plan, interval, source, at } = value
      if (typeof plan !== "string" || typeof source !== "string" || typeof at !== "number") {
        return null
      }
      if (interval !== "month" && interval !== "year") return null
      return now - at < LAST_CHECKOUT_MAX_AGE ? { plan, interval, source, at } : null
    } catch {
      return null
    }
  }

  return {
    last,
    /** Only for an account without a paid plan: with one, the yearly checkout was paid */
    hasLeftYearly: (userId: string | null | undefined, now = Date.now()) =>
      last(userId, now)?.interval === "year",
    remember: (
      userId: string | null | undefined,
      checkout: Omit<LastCheckout, "at">,
      now = Date.now(),
    ) => {
      if (!userId) return
      try {
        storage.set(keyOf(userId), JSON.stringify({ ...checkout, at: now }))
      } catch {
        // Without storage the next plan page starts as usual
      }
    },
    forget: (userId: string | null | undefined) => {
      if (!userId) return
      try {
        storage.remove(keyOf(userId))
      } catch {
        // Nothing kept
      }
    },
  }
}

// Hosts of the web app whose plan page the apps open as their own
const WEB_APP_HOSTS = new Set(["app.folo.is", "app.follow.is", "dev.folo.is"])

/**
 * The plan page a link points to: the web app's `/settings/plan` (as emails and the onboarding
 * entries link to it) or the app's own `folo://settings/plan`, with the plan it picks. Null for
 * any other link.
 */
export const parsePlanLink = (href: string): PlanSelection | null => {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }

  const isWebPlanPage =
    (url.protocol === "https:" || url.protocol === "http:") &&
    WEB_APP_HOSTS.has(url.hostname) &&
    url.pathname.replace(/\/+$/, "") === "/settings/plan"
  // folo://settings/plan parses with "settings" as the host
  const isAppPlanPage =
    url.protocol === "folo:" &&
    `${url.hostname}${url.pathname}`.replace(/\/+$/, "").replace(/^\/+/, "") === "settings/plan"

  return isWebPlanPage || isAppPlanPage ? parsePlanSelection(url.searchParams) : null
}

/** What the apps read from GET /billing/status */
export interface BillingStatus {
  /** A Stripe checkout starts with the free trial: the account never had one */
  trialEligible: boolean
  trialDays: number | null
  /**
   * A running Stripe trial that started without a payment method and still has none, so the plan
   * ends with it. Older servers leave it out.
   */
  trialWithoutPaymentMethod?: { plan: string; interval: BillingInterval; endsAt: string } | null
  /** A plan Stripe ended over an unpaid renewal, whose open invoice can still be paid once */
  unpaidRenewal: {
    plan: string
    endedAt: string
    url: string
    amount: number
    currency: string
  } | null
  /** When a free account's first days with the paid experience end */
  freeTierGraceEndsAt: string | null
  /** A running monthly Stripe plan, which can switch to yearly */
  yearlySwitch: { plan: string; periodEnd: string | null } | null
  /** Articles a day a free account may translate, which the server's experiment may give */
  freeTranslationAllowance?: number | null
}

/** How often a plan's feeds refresh, in hours */
export interface FeedRefreshHours {
  min: number
  max: number
}

/** What the free plan gives up besides the plan limits (FREE_TIER_POLICY in the server configs) */
export interface FreeTierPolicy {
  graceDays: number
  freeOnlyFeedRefreshIntervalHours: number
  freeTimelineRetentionDays: number
  paidTimelineRetentionDays: number
  paidRSSHubNamespaces: string[]
  /** How often each paid plan's feeds refresh, by role: Plus and Pro boost what they follow */
  paidFeedRefreshHours: Partial<Record<string, FeedRefreshHours>>
}

/** The AI chat refusal, which names no limit */
export const AI_NO_ACCESS_ERROR_CODE = 15001

/**
 * The feature an upgrade is about, for picking its copy: the limit's key, AI_CHAT for the chat's
 * refusal, or null when the server named nothing.
 */
export const getUpgradeFeature = (requirement: UpgradeRequirement | null | undefined) => {
  if (!requirement) return null
  if (requirement.feature) return requirement.feature
  return requirement.code === AI_NO_ACCESS_ERROR_CODE ? "AI_CHAT" : null
}

interface PlanLike {
  planID?: string
  tier: number
  isComingSoon?: boolean
  limit: object
}

// Features that are not a limit of the plan list, and the first plan that has them
const FEATURE_MINIMUM_PLAN: Record<string, PlanId> = {
  PAID_RSSHUB_ROUTE: "basic",
  AI_CHAT: "plus",
}

/**
 * The cheapest plan above the current one that lifts what the server refused: a higher limit, a
 * feature the plan has, or the plan a feature outside the limits needs. The cheapest paid plan
 * when nothing says more.
 */
export const recommendPlanForUpgrade = <P extends PlanLike>(
  plans: readonly P[],
  requirement: UpgradeRequirement | null | undefined,
  currentTier = 0,
): P | undefined => {
  const candidates = plans
    .filter((plan) => !!plan.planID && plan.tier > currentTier && !plan.isComingSoon)
    .sort((a, b) => a.tier - b.tier)
  const feature = getUpgradeFeature(requirement)
  if (!feature) return candidates[0]

  const minimum = FEATURE_MINIMUM_PLAN[feature]
  if (minimum) return candidates.find((plan) => plan.planID === minimum) ?? candidates[0]

  const current = requirement?.limitValue
  return (
    candidates.find((plan) => {
      const value = (plan.limit as Record<string, unknown>)[feature]
      if (typeof value === "boolean") return value
      if (typeof value === "number")
        return typeof current === "number" ? value > current : value > 0
      return false
    }) ?? candidates[0]
  )
}

const UNLIMITED = Number.MAX_SAFE_INTEGER

const DAILY_LIMITS = new Set([
  "MAX_AI_ENTRY_SUMMARY_PER_DAY",
  "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
  "MAX_AI_TEXT_TO_SPEECH_PER_DAY",
])
const TITLED_FEATURES = new Set([
  "MAX_SUBSCRIPTIONS",
  "MAX_RSSHUB_SUBSCRIPTIONS",
  "MAX_LISTS",
  "MAX_INBOXES",
  "MAX_ACTIONS",
  "MAX_AI_ENTRY_SUMMARY_PER_DAY",
  "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
  "MAX_AI_TEXT_TO_SPEECH_PER_DAY",
  "PRIVATE_SUBSCRIPTION",
  "PAID_RSSHUB_ROUTE",
  "MAX_AI_TASKS",
  "AI_CHAT",
])
/** Limits a user can make room under by removing something, rather than only by paying */
export const REDUCIBLE_UPGRADE_FEATURES = new Set(["MAX_SUBSCRIPTIONS", "MAX_RSSHUB_SUBSCRIPTIONS"])

type Translate = (key: string, options?: Record<string, unknown>) => string

/**
 * The title and explanation of a refused request, worded for its limit or feature with the
 * settings namespace's `upgrade.*` keys. `plan` is the plan to offer.
 */
export const describeUpgrade = (
  requirement: UpgradeRequirement | null | undefined,
  plan: { name: string; limit: object } | undefined,
  t: Translate,
) => {
  const feature = getUpgradeFeature(requirement)
  const limit = requirement?.limitValue
  const planName = plan?.name ?? "Plus"
  const next = feature && plan ? (plan.limit as Record<string, unknown>)[feature] : undefined
  const formatLimit = (value: unknown) => {
    if (typeof value !== "number") return ""
    if (value >= UNLIMITED) return t("rsshub.table.unlimited")
    return new Intl.NumberFormat().format(value)
  }

  const title = (() => {
    if (!feature || !TITLED_FEATURES.has(feature)) return t("upgrade.title.default")
    if (feature === "MAX_AI_ENTRY_TRANSLATION_PER_DAY" && !limit) {
      return t("upgrade.title.translation_unavailable")
    }
    return t(`upgrade.title.${feature}`, { limit: formatLimit(limit) })
  })()

  const description = (() => {
    // The free plan's translation experiment counts articles, and the plans count translations,
    // so their numbers don't compare
    if (
      feature === "MAX_AI_ENTRY_TRANSLATION_PER_DAY" &&
      typeof limit === "number" &&
      limit > 0 &&
      (requirement?.role === "free" || requirement?.role === "trial")
    ) {
      return t("upgrade.description.translation_trial", {
        articles: formatLimit(limit),
        plan: planName,
      })
    }
    if (feature === "PAID_RSSHUB_ROUTE")
      return t("upgrade.description.paid_route", { plan: planName })
    if (feature === "AI_CHAT" || feature === "MAX_AI_TASKS") {
      return t("upgrade.description.ai", { plan: planName })
    }
    if (feature && DAILY_LIMITS.has(feature) && typeof next === "number") {
      return next >= UNLIMITED
        ? t("upgrade.description.daily_unlimited", { plan: planName })
        : t("upgrade.description.daily", { plan: planName, next: formatLimit(next) })
    }
    if (typeof limit === "number" && typeof next === "number") {
      return t("upgrade.description.limit", {
        plan: planName,
        limit: formatLimit(limit),
        next: formatLimit(next),
      })
    }
    return t("upgrade.description.feature", { plan: planName })
  })()

  return { feature, title, description }
}

/**
 * Whether a feed address is on an RSSHub route only paid plans may follow, such as Twitter
 * (FREE_TIER_POLICY.paidRSSHubNamespaces). The server checks the spellings strictly; this only
 * decides what to show.
 */
export const isPaidRSSHubRoute = (
  url: string | null | undefined,
  namespaces: readonly string[] = ["twitter"],
) => {
  const match = /^rsshub:\/*([^/?#]+)/i.exec(url?.trim() ?? "")
  return !!match && namespaces.includes(match[1]!.toLowerCase())
}
