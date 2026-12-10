import { UserRole } from "@follow/constants"
import type { MeModel } from "@follow/store/user/store"
import { useUserStore } from "@follow/store/user/store"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  clearGeneralSettings,
  getGeneralSettings,
  setGeneralSetting,
} from "~/atoms/settings/general"

import { carryOverTranslationTrial } from "./translation-trial"

const signIn = (role: UserRole) =>
  useUserStore.setState({ role, whoami: { id: "trial-user" } as MeModel })

describe("the free translation trial", () => {
  beforeEach(() => {
    clearGeneralSettings()
  })

  afterEach(() => {
    clearGeneralSettings()
    useUserStore.setState({ role: null, whoami: null })
  })

  it("is on by default, and a free account may turn it off but not AI translation on", () => {
    signIn(UserRole.Free)

    expect(getGeneralSettings().freeTranslationTrial).toBe(true)

    setGeneralSetting("freeTranslationTrial", false)
    setGeneralSetting("translation", true)

    expect(getGeneralSettings()).toMatchObject({ freeTranslationTrial: false, translation: false })
  })

  // Paying used to stop the translations the trial made, as the paid setting was off
  it("turns AI translation on for a plan bought while it translated", () => {
    signIn(UserRole.Basic)

    carryOverTranslationTrial()

    expect(getGeneralSettings().translation).toBe(true)
  })

  it("leaves AI translation off for a plan bought after the trial was turned off", () => {
    setGeneralSetting("freeTranslationTrial", false)
    signIn(UserRole.Basic)

    carryOverTranslationTrial()

    expect(getGeneralSettings().translation).toBe(false)
  })
})
