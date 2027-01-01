import type { PlanSelection } from "@follow/utils/upgrade"

import { showSettings } from "~/modules/settings/modal/use-setting-modal-hack"

// The plan to show picked when the plan page opens, from a paywall, a plan link or the landing
// page. Kept for the session, so a guest who signs in on the way still lands on it.
const STORAGE_KEY = "folo:pending-plan-selection"

let pending: PlanSelection | null = null

const readStored = (): PlanSelection | null => {
  try {
    const value = sessionStorage.getItem(STORAGE_KEY)
    return value ? (JSON.parse(value) as PlanSelection) : null
  } catch {
    return null
  }
}

export const setPendingPlanSelection = (selection: PlanSelection) => {
  pending = selection
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(selection))
  } catch {
    // Kept in memory only
  }
}

/** The selection the plan page should show, once: it is cleared as it is read */
export const takePendingPlanSelection = (): PlanSelection | null => {
  const selection = pending ?? readStored()
  pending = null
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Nothing kept
  }
  return selection
}

/**
 * Opens the plan page, with a plan picked when one is given. `source` names what led there: it
 * stays with the checkout, and decides which interval the page starts with.
 */
export const openPlanPage = (selection: PlanSelection & { source: string }) => {
  setPendingPlanSelection(selection)
  showSettings({ tab: "plan" })
}
