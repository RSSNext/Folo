import { getGeneralSettings, setGeneralSetting } from "@/src/atoms/settings/general"

/**
 * A plan bought while the free plan's translation trial translated the articles the account
 * opened keeps translating them: the paid plans' AI translation is turned on, unless the trial
 * was turned off. Call it once the role is the paid one, which may change the setting.
 */
export const carryOverTranslationTrial = () => {
  const { freeTranslationTrial, translation } = getGeneralSettings()
  if (freeTranslationTrial && !translation) {
    setGeneralSetting("translation", true)
  }
}
