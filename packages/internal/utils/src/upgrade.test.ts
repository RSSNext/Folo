import { FollowClient } from "@follow-app/client-sdk"
import { beforeEach, describe, expect, it } from "vitest"

import {
  createCheckoutMemory,
  describeUpgrade,
  getInitialInterval,
  getUpgradeRequirement,
  isPaidRSSHubRoute,
  parsePlanLink,
  parsePlanSelection,
  recommendPlanForUpgrade,
} from "./upgrade"

class FakeApiError extends Error {
  constructor(
    public status: number,
    public data: unknown,
    public serverCode?: number,
  ) {
    super("refused")
  }
}

describe("getUpgradeRequirement", () => {
  it("reads the limit from the SDK's error", () => {
    const error = new FakeApiError(402, {
      code: 2012,
      message: "RSSHub feed limit exceeded",
      action: "upgrade",
      feature: "MAX_RSSHUB_SUBSCRIPTIONS",
      limitValue: 30,
      attemptedValue: 31,
      role: "free",
    })

    expect(getUpgradeRequirement(error)).toEqual({
      feature: "MAX_RSSHUB_SUBSCRIPTIONS",
      code: 2012,
      limitValue: 30,
      attemptedValue: 31,
      role: "free",
    })
  })

  it("reads the limit from an error the SDK built from the server's refusal", async () => {
    const refusal = {
      code: 2012,
      message: "RSSHub feed limit exceeded",
      action: "upgrade",
      feature: "MAX_RSSHUB_SUBSCRIPTIONS",
      limitValue: 30,
      attemptedValue: 31,
      role: "free",
    }
    const fetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify(refusal), {
        status: 402,
        headers: { "content-type": "application/json" },
      })
    const client = new FollowClient({ baseURL: "https://api.folo.is", fetch })

    const error = await client.api.subscriptions
      .create({ url: "rsshub://github/issue/DIYgod/RSSHub", view: 0 })
      .catch((error: unknown) => error)

    expect(getUpgradeRequirement(error)).toEqual({
      feature: "MAX_RSSHUB_SUBSCRIPTIONS",
      code: 2012,
      limitValue: 30,
      attemptedValue: 31,
      role: "free",
    })
  })

  it("reads an ofetch error whose body is still text", () => {
    const error = Object.assign(new Error("refused"), {
      statusCode: 402,
      response: {
        _data: JSON.stringify({
          code: 13004,
          action: "upgrade",
          feature: "PRIVATE_SUBSCRIPTION",
          limitValue: false,
        }),
      },
    })

    expect(getUpgradeRequirement(error)).toMatchObject({
      feature: "PRIVATE_SUBSCRIPTION",
      code: 13004,
      limitValue: false,
    })
  })

  it("takes a bare 402 from an older server", () => {
    expect(getUpgradeRequirement(new FakeApiError(402, undefined, 1004))).toEqual({
      feature: undefined,
      code: 1004,
      limitValue: undefined,
      attemptedValue: undefined,
      role: undefined,
    })
  })

  it("ignores other errors", () => {
    expect(getUpgradeRequirement(new FakeApiError(400, { code: 1 }))).toBeNull()
    expect(getUpgradeRequirement(new Error("boom"))).toBeNull()
    expect(getUpgradeRequirement(null)).toBeNull()
  })
})

describe("plan links", () => {
  it("open the plan page of the web app or the app, with the plan picked", () => {
    expect(parsePlanLink("https://app.folo.is/settings/plan?plan=plus")).toEqual({
      plan: "plus",
      interval: undefined,
      source: undefined,
    })
    expect(
      parsePlanLink("https://app.folo.is/settings/plan/?plan=BASIC&interval=month&source=email"),
    ).toEqual({
      plan: "basic",
      interval: "month",
      source: "email",
    })
    expect(parsePlanLink("folo://settings/plan?plan=pro&interval=year")).toEqual({
      plan: "pro",
      interval: "year",
      source: undefined,
    })
    expect(parsePlanLink("https://app.folo.is/settings/plan")).toEqual({
      plan: undefined,
      interval: undefined,
      source: undefined,
    })
  })

  it("leave every other link alone", () => {
    expect(parsePlanLink("https://app.folo.is/settings/general")).toBeNull()
    expect(parsePlanLink("https://example.com/settings/plan")).toBeNull()
    expect(parsePlanLink("not a url")).toBeNull()
  })

  it("drop unknown plans and intervals", () => {
    expect(parsePlanSelection("?plan=enterprise&interval=week")).toEqual({
      plan: undefined,
      interval: undefined,
      source: undefined,
    })
  })
})

describe("recommendPlanForUpgrade", () => {
  const plans = [
    {
      name: "Free",
      tier: 0,
      limit: { MAX_RSSHUB_SUBSCRIPTIONS: 30, PRIVATE_SUBSCRIPTION: false, MAX_AI_TASKS: 0 },
    },
    {
      name: "Basic",
      planID: "basic",
      tier: 0.5,
      limit: { MAX_RSSHUB_SUBSCRIPTIONS: 200, PRIVATE_SUBSCRIPTION: true, MAX_AI_TASKS: 0 },
    },
    {
      name: "Plus",
      planID: "plus",
      tier: 1,
      limit: { MAX_RSSHUB_SUBSCRIPTIONS: 500, PRIVATE_SUBSCRIPTION: true, MAX_AI_TASKS: 100 },
    },
    {
      name: "Pro",
      planID: "pro",
      tier: 2,
      limit: { MAX_RSSHUB_SUBSCRIPTIONS: 5000, PRIVATE_SUBSCRIPTION: true, MAX_AI_TASKS: 1000 },
    },
  ]
  const name = (requirement: Parameters<typeof recommendPlanForUpgrade>[1], tier = 0) =>
    recommendPlanForUpgrade(plans, requirement, tier)?.name

  it("picks the cheapest plan that lifts the limit", () => {
    expect(name({ feature: "MAX_RSSHUB_SUBSCRIPTIONS", limitValue: 30 })).toBe("Basic")
    expect(name({ feature: "MAX_RSSHUB_SUBSCRIPTIONS", limitValue: 200 }, 0.5)).toBe("Plus")
    expect(name({ feature: "PRIVATE_SUBSCRIPTION", limitValue: false })).toBe("Basic")
    expect(name({ feature: "MAX_AI_TASKS", limitValue: 0 })).toBe("Plus")
  })

  it("knows the plans of features outside the limits", () => {
    expect(name({ feature: "PAID_RSSHUB_ROUTE" })).toBe("Basic")
    expect(name({ code: 15001 })).toBe("Plus")
  })

  it("falls back to the cheapest plan above the current one", () => {
    expect(name({ code: 1004 })).toBe("Basic")
    expect(name(null, 1)).toBe("Pro")
  })
})

describe("describeUpgrade", () => {
  // Echoes the key and its options, so the test reads which copy was picked
  const t = (key: string, options?: Record<string, unknown>) =>
    options ? `${key} ${JSON.stringify(options)}` : key
  const plan = (name: string, limit: Record<string, unknown>) => ({ name, limit })

  it("names the limit and what the next plan allows", () => {
    const { title, description } = describeUpgrade(
      { feature: "MAX_RSSHUB_SUBSCRIPTIONS", limitValue: 30 },
      plan("Basic", { MAX_RSSHUB_SUBSCRIPTIONS: 200 }),
      t,
    )

    expect(title).toBe('upgrade.title.MAX_RSSHUB_SUBSCRIPTIONS {"limit":"30"}')
    expect(description).toBe('upgrade.description.limit {"plan":"Basic","limit":"30","next":"200"}')
  })

  it("words the free plan's translation articles apart from the plans' translations", () => {
    const { title, description } = describeUpgrade(
      { feature: "MAX_AI_ENTRY_TRANSLATION_PER_DAY", limitValue: 2, role: "free" },
      plan("Basic", { MAX_AI_ENTRY_TRANSLATION_PER_DAY: 300 }),
      t,
    )

    expect(title).toBe('upgrade.title.MAX_AI_ENTRY_TRANSLATION_PER_DAY {"limit":"2"}')
    expect(description).toBe(
      'upgrade.description.translation_trial {"articles":"2","plan":"Basic"}',
    )

    expect(
      describeUpgrade(
        { feature: "MAX_AI_ENTRY_TRANSLATION_PER_DAY", limitValue: 300, role: "basic" },
        plan("Plus", { MAX_AI_ENTRY_TRANSLATION_PER_DAY: Number.MAX_SAFE_INTEGER }),
        t,
      ).description,
    ).toBe('upgrade.description.daily_unlimited {"plan":"Plus"}')
  })

  it("says a daily allowance is unlimited on the next plan", () => {
    const { description } = describeUpgrade(
      { feature: "MAX_AI_ENTRY_SUMMARY_PER_DAY", limitValue: 30 },
      plan("Plus", { MAX_AI_ENTRY_SUMMARY_PER_DAY: Number.MAX_SAFE_INTEGER }),
      t,
    )

    expect(description).toBe('upgrade.description.daily_unlimited {"plan":"Plus"}')
  })

  it("words a feature the plan doesn't have as such", () => {
    expect(
      describeUpgrade(
        { feature: "MAX_AI_ENTRY_TRANSLATION_PER_DAY", limitValue: 0 },
        plan("Basic", {}),
        t,
      ).title,
    ).toBe("upgrade.title.translation_unavailable")
    expect(describeUpgrade({ code: 15001 }, plan("Plus", {}), t)).toMatchObject({
      feature: "AI_CHAT",
      description: 'upgrade.description.ai {"plan":"Plus"}',
    })
    expect(
      describeUpgrade({ feature: "PAID_RSSHUB_ROUTE" }, plan("Basic", {}), t).description,
    ).toBe('upgrade.description.paid_route {"plan":"Basic"}')
  })

  it("falls back to the plain copy for what it doesn't know", () => {
    expect(describeUpgrade({ code: 1004 }, plan("Basic", {}), t).title).toBe(
      "upgrade.title.default",
    )
  })
})

describe("isPaidRSSHubRoute", () => {
  it("knows the routes only paid plans follow", () => {
    expect(isPaidRSSHubRoute("rsshub://twitter/user/DIYgod")).toBe(true)
    expect(isPaidRSSHubRoute("rsshub://Twitter/user/DIYgod")).toBe(true)
    expect(isPaidRSSHubRoute("rsshub://github/issue/DIYgod/RSSHub")).toBe(false)
    expect(isPaidRSSHubRoute("https://twitter.com/DIYgod")).toBe(false)
    expect(isPaidRSSHubRoute(undefined)).toBe(false)
  })
})

describe("the interval the plan page starts with", () => {
  it("is yearly for who comes by themselves", () => {
    expect(getInitialInterval(null)).toBe("year")
    expect(getInitialInterval({ plan: "plus" })).toBe("year")
    expect(getInitialInterval({ source: "profile_menu" })).toBe("year")
  })

  it("is monthly for who was sent by a limit, a notice or an email", () => {
    expect(getInitialInterval({ source: "MAX_RSSHUB_SUBSCRIPTIONS" })).toBe("month")
    expect(getInitialInterval({ plan: "plus", source: "grace_ended" })).toBe("month")
    expect(getInitialInterval({ plan: "plus", source: "plan_link" })).toBe("month")
  })

  it("is the one a link picks", () => {
    expect(getInitialInterval({ interval: "year", source: "landing_pricing" })).toBe("year")
    expect(getInitialInterval({ interval: "year", source: "email_upgrade_offer" }, true)).toBe(
      "year",
    )
    expect(getInitialInterval({ interval: "month" })).toBe("month")
  })

  it("is monthly after a yearly checkout was left", () => {
    expect(getInitialInterval(null, true)).toBe("month")
    expect(getInitialInterval({ source: "profile_menu" }, true)).toBe("month")
  })
})

describe("the last checkout on this device", () => {
  const stored = new Map<string, string>()
  const memory = createCheckoutMemory({
    get: (key) => stored.get(key) ?? null,
    set: (key, value) => stored.set(key, value),
    remove: (key) => stored.delete(key),
  })
  const opened = Date.parse("2026-12-20T00:00:00.000Z")
  const day = 24 * 60 * 60 * 1000

  beforeEach(() => stored.clear())

  it("is kept for each account until its plan goes up", () => {
    memory.remember("a", { plan: "plus", interval: "year", source: "timeline_end" }, opened)

    expect(memory.last("a", opened + day)).toEqual({
      plan: "plus",
      interval: "year",
      source: "timeline_end",
      at: opened,
    })
    expect(memory.hasLeftYearly("a", opened + day)).toBe(true)
    expect(memory.last("b", opened + day)).toBeNull()
    expect(memory.last(null, opened)).toBeNull()

    memory.forget("a")
    expect(memory.last("a", opened + day)).toBeNull()
    expect(memory.hasLeftYearly("a", opened + day)).toBe(false)
  })

  it("is the monthly one once that was opened too", () => {
    memory.remember("a", { plan: "plus", interval: "year", source: "plan_page" }, opened)
    memory.remember("a", { plan: "plus", interval: "month", source: "plan_page" }, opened + 1)

    expect(memory.hasLeftYearly("a", opened + day)).toBe(false)
  })

  it("says nothing two weeks later, or when what is stored cannot be read", () => {
    memory.remember("a", { plan: "plus", interval: "year", source: "plan_page" }, opened)
    expect(memory.last("a", opened + 14 * day)).toBeNull()

    stored.set("folo:last-checkout:a", "{")
    expect(memory.last("a", opened)).toBeNull()
    stored.set("folo:last-checkout:a", JSON.stringify({ plan: "plus", interval: "week", at: 1 }))
    expect(memory.last("a", opened)).toBeNull()
  })

  it("does without storage that throws", () => {
    const broken = createCheckoutMemory({
      get: () => {
        throw new Error("no storage")
      },
      set: () => {
        throw new Error("no storage")
      },
      remove: () => {
        throw new Error("no storage")
      },
    })

    expect(() =>
      broken.remember("a", { plan: "plus", interval: "year", source: "x" }),
    ).not.toThrow()
    expect(broken.last("a")).toBeNull()
    expect(() => broken.forget("a")).not.toThrow()
  })
})
