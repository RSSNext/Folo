import { parsePlanSelection } from "@follow/utils/upgrade"
import { useLayoutEffect } from "react"
import { useLocation, useNavigate } from "react-router"

import { setPendingPlanSelection } from "~/modules/plan-upgrade/plan-selection"
import { showSettings } from "~/modules/settings/modal/use-setting-modal-hack"

// Settings open as a modal over the main view; these routes only describe the tabs. A typed or
// bookmarked settings URL goes to the main view and opens that tab instead of a blank page.
// Emails, the onboarding feed and the landing page link to /settings/plan?plan=plus&interval=year
export const Component = () => {
  const { pathname, search } = useLocation()
  const navigate = useNavigate()

  useLayoutEffect(() => {
    const tab = pathname.split("/").find((segment, index, segments) => {
      return index > 0 && segments[index - 1] === "settings" && !!segment
    })
    if (tab === "plan") {
      const selection = parsePlanSelection(search)
      setPendingPlanSelection({ ...selection, source: selection.source ?? "plan_link" })
    }
    navigate("/", { replace: true })
    showSettings(tab)
  }, [navigate, pathname, search])

  return null
}
