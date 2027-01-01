import type { PlanSelection } from "@follow/utils/upgrade"

import { getIsPaymentEnabled } from "@/src/atoms/server-configs"
import { Navigation } from "@/src/lib/navigation/Navigation"

/**
 * Opens the plan screen, with a plan picked when one is given. `source` names what led there: it
 * stays with the checkout, and decides which interval the screen starts with.
 */
export const navigateToPlanScreen = (selection: PlanSelection & { source: string }) => {
  if (!getIsPaymentEnabled()) {
    return Promise.resolve()
  }

  return import("./Plan")
    .then(({ PlanScreen }) => {
      Navigation.rootNavigation.pushControllerView(PlanScreen, { selection })
    })
    .catch((error) => {
      if (__DEV__) {
        console.error("Failed to open plan screen", error)
      }
      throw error
    })
}
