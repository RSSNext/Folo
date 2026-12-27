import { t } from "i18next"
import { useEffect } from "react"
import { Alert } from "react-native"

// Screens with edits that leaving would drop, by route id
const screensWithUnsavedChanges = new Set<string>()

/** Lets the Android back button ask before it leaves the screen, as its header button does */
export const useScreenHasUnsavedChanges = (screenId: string, hasUnsavedChanges: boolean) => {
  useEffect(() => {
    if (!hasUnsavedChanges) return
    screensWithUnsavedChanges.add(screenId)
    return () => {
      screensWithUnsavedChanges.delete(screenId)
    }
  }, [hasUnsavedChanges, screenId])
}

export const screenHasUnsavedChanges = (screenId: string) => screensWithUnsavedChanges.has(screenId)

/** Asks whether to leave a screen with unsaved changes and calls `leave` if the user agrees */
export const confirmLeaveWithUnsavedChanges = (leave: () => void) => {
  Alert.alert(t("navigation.unsaved_changes.title"), t("navigation.unsaved_changes.description"), [
    {
      text: t("words.cancel", { ns: "common" }),
      style: "cancel",
    },
    {
      text: t("navigation.unsaved_changes.exit"),
      style: "destructive",
      onPress: leave,
    },
  ])
}
