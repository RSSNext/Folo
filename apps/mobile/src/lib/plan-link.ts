import { parsePlanLink } from "@follow/utils/upgrade"

/**
 * Opens the app's plan screen for a link to the plan page of the web app (as the onboarding
 * entries and emails link to it) instead of a browser. True when it did.
 */
export const openPlanLinkInApp = (url: string) => {
  const selection = parsePlanLink(url)
  if (!selection) return false
  void import("@/src/modules/settings/routes/navigateToPlanScreen").then(
    ({ navigateToPlanScreen }) =>
      navigateToPlanScreen({ ...selection, source: selection.source ?? "content_link" }),
  )
  return true
}
