import { UserRole } from "@follow/constants"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"

import { checkoutMemory } from "~/modules/plan-upgrade/checkout-memory"
import { setPendingPlanSelection } from "~/modules/plan-upgrade/plan-selection"

import { SettingPlan } from "./plan"

const mocks = vi.hoisted(() => ({
  upgrade: vi.fn(),
  role: "free" as string,
  yearlySwitch: null as { plan: string; periodEnd: string | null } | null,
}))

const plan = (name: string, role: string, tier: number, month: number, year: number) => ({
  name,
  role,
  tier,
  planID: month ? name.toLowerCase() : undefined,
  priceInDollars: month,
  priceInDollarsAnnual: year,
  limit: {},
})

vi.mock("@follow/shared/env.desktop", () => ({
  env: { VITE_WEB_URL: "https://app.folo.is", VITE_API_URL: "https://api.folo.is" },
}))
vi.mock("@follow/store/user/hooks", () => ({
  useFreeTranslationAllowance: () => 0,
  useHasFreeTranslationTrial: () => false,
  useUserRole: () => mocks.role,
  useWhoami: () => ({ id: "reader" }),
}))
vi.mock("@follow/tracker", () => ({
  tracker: {
    paywallView: vi.fn(),
    upgradeClick: vi.fn(),
    checkoutStart: vi.fn(),
    purchaseFail: vi.fn(),
  },
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.total ? `${key} ${options.total}` : key,
  }),
}))
vi.mock("~/atoms/server-configs", () => ({
  useIsPaymentEnabled: () => true,
  useServerConfigs: () => ({
    PAYMENT_PLAN_LIST: [
      plan("Free", "free", 0, 0, 0),
      plan("Basic", "basic", 1, 4.99, 49.99),
      plan("Plus", "plus", 2, 9.99, 99.99),
    ],
  }),
}))
vi.mock("~/i18n", () => ({ getI18n: () => ({ t: (key: string) => key }) }))
vi.mock("~/lib/api-client", () => ({
  followClient: { request: () => Promise.resolve({ code: 0, data: {} }) },
}))
vi.mock("~/lib/auth", () => ({ subscription: { upgrade: mocks.upgrade } }))
vi.mock("~/modules/settings/modal/use-setting-modal-hack", () => ({ showSettings: vi.fn() }))
vi.mock("~/queries/billing", () => ({
  useBillingStatus: () => ({
    data: {
      trialEligible: true,
      trialDays: 7,
      unpaidRenewal: null,
      yearlySwitch: mocks.yearlySwitch,
    },
  }),
}))

describe("the plan page", () => {
  let root: Root | null = null
  let host: HTMLElement | null = null

  beforeAll(() => {
    ;(globalThis as typeof globalThis & { React: typeof React }).React = React
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    mocks.role = UserRole.Free
    mocks.yearlySwitch = null
    mocks.upgrade.mockReset().mockResolvedValue({ data: {} })
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    host?.remove()
    root = null
    host = null
  })

  const open = async () => {
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <SettingPlan />
        </QueryClientProvider>,
      )
    })
  }
  const startTrial = async (index: number) => {
    const buttons = [...host!.querySelectorAll("button")].filter((button) =>
      button.textContent?.includes("plan.trial_cta"),
    )
    await act(async () => buttons[index]!.click())
  }

  test("starts with yearly and its total for who opens it by themselves", async () => {
    await open()

    expect(host!.textContent).toContain("subscription.price.billed_yearly $49.99")
    expect(host!.textContent).toContain("subscription.price.billed_yearly $99.99")

    await startTrial(0)
    expect(mocks.upgrade).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: "basic",
        annual: true,
        // Back from a yearly checkout, the same plan by the month is one press away
        cancelUrl: "https://app.folo.is/settings/plan?plan=basic&interval=month&source=left_yearly",
        metadata: { source: "plan_page", initial_interval: "year" },
      }),
    )
  })

  test("starts with monthly for who a limit sent", async () => {
    setPendingPlanSelection({ plan: "plus", source: "MAX_RSSHUB_SUBSCRIPTIONS" })
    await open()

    expect(host!.textContent).not.toContain("billed_yearly")
    expect(host!.textContent).toContain("subscription.price.billed_monthly")

    await startTrial(1)
    expect(mocks.upgrade).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: "plus",
        annual: false,
        cancelUrl: "https://app.folo.is",
        metadata: { source: "MAX_RSSHUB_SUBSCRIPTIONS", initial_interval: "month" },
      }),
    )
  })

  test("starts with monthly after a yearly checkout was left on this device", async () => {
    await open()
    await startTrial(0)
    await act(async () => root?.unmount())
    host?.remove()

    await open()
    expect(host!.textContent).not.toContain("billed_yearly")
  })

  test("says nothing of a left checkout to an account that pays", async () => {
    checkoutMemory.remember("reader", { plan: "basic", interval: "year", source: "plan_page" })
    mocks.role = UserRole.Basic
    await open()

    expect(host!.textContent).toContain("billed_yearly")
  })

  test("leads who already pays by the month back to reading from the yearly switch", async () => {
    mocks.role = UserRole.Basic
    mocks.yearlySwitch = { plan: "basic", periodEnd: null }
    await open()

    const button = [...host!.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("plan.yearly_switch.cta"),
    )
    await act(async () => button!.click())
    expect(mocks.upgrade).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: "basic",
        annual: true,
        cancelUrl: "https://app.folo.is",
        metadata: { source: "yearly_switch" },
      }),
    )
  })
})
