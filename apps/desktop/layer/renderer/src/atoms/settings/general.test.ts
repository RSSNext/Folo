import { UserRole } from "@follow/constants"
import type { MeModel } from "@follow/store/user/store"
import { useUserStore } from "@follow/store/user/store"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { clearGeneralSettings, getGeneralSettings, setGeneralSetting } from "./general"

describe("paid general settings on the free plan", () => {
  beforeEach(() => {
    clearGeneralSettings()
    useUserStore.setState({
      role: UserRole.Free,
      whoami: { id: "free-user" } as MeModel,
      freeTranslationAllowance: 0,
    })
  })

  afterEach(() => {
    clearGeneralSettings()
    useUserStore.setState({ role: null, whoami: null, freeTranslationAllowance: 0 })
  })

  it("keeps AI translation off for a free account outside the translation experiment", () => {
    setGeneralSetting("translation", true)

    expect(getGeneralSettings().translation).toBe(false)
  })

  // The experiment's free accounts translate the articles they open, so they may turn it on
  it("lets a free account in the translation experiment turn on AI translation alone", () => {
    useUserStore.setState({ freeTranslationAllowance: 2 })

    setGeneralSetting("translation", true)
    setGeneralSetting("translationMode", "translation-only")
    setGeneralSetting("hidePrivateSubscriptionsInTimeline", true)

    expect(getGeneralSettings()).toMatchObject({
      translation: true,
      translationMode: "translation-only",
      hidePrivateSubscriptionsInTimeline: false,
    })

    // The saved choice applies again whenever the account has an allowance
    useUserStore.setState({ freeTranslationAllowance: 0 })
    expect(getGeneralSettings().translation).toBe(false)
  })
})
