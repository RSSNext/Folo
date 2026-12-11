import { tracker } from "@follow/tracker"
import type { UpgradeRequirement } from "@follow/utils/upgrade"
import { getUpgradeFeature } from "@follow/utils/upgrade"

import { getIsInMASReview, getIsPaymentEnabled } from "~/atoms/server-configs"

const UPGRADE_MODAL_ID = "upgrade-required"

/**
 * Explains why the plan refused a request and offers the plan that lifts it, instead of a bare
 * error toast. Returns false when payment is off, so the caller can show the error itself.
 */
export const presentUpgradeRequired = (
  requirement: UpgradeRequirement | null,
  options: { source?: string } = {},
) => {
  if (!getIsPaymentEnabled() || getIsInMASReview()) return false

  tracker.limitHit({
    feature: getUpgradeFeature(requirement) ?? "unknown",
    code: requirement?.code,
    limit: typeof requirement?.limitValue === "number" ? requirement.limitValue : undefined,
    role: requirement?.role,
  })

  void import("./UpgradeRequiredModal").then(({ UpgradeRequiredModalContent }) => {
    window.presentModal({
      id: UPGRADE_MODAL_ID,
      title: "",
      content: ({ dismiss }) => (
        <UpgradeRequiredModalContent
          requirement={requirement}
          source={options.source}
          dismiss={dismiss}
        />
      ),
      clickOutsideToDismiss: true,
    })
  })
  return true
}
