import { Routes } from "@follow/constants"
import type { DistributionUpdateNotice } from "@follow/shared/bridge"
import { registerGlobalContext } from "@follow/shared/bridge"
import { env } from "@follow/shared/env.desktop"
import { invalidateUserSession } from "@follow/store/user/hooks"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { useLocation } from "react-router"
import { toast } from "sonner"

import { setWindowState } from "~/atoms/app"
import { getGeneralSettings } from "~/atoms/settings/general"
import { getUISettings } from "~/atoms/settings/ui"
import { setUpdaterStatus, useUpdaterStatus } from "~/atoms/updater"
import { useDialog, useModalStack } from "~/components/ui/modal/stacked/hooks"
import { useDiscoverRSSHubRouteModal } from "~/hooks/biz/useDiscoverRSSHubRoute"
import { useFollow } from "~/hooks/biz/useFollow"
import { navigateEntry } from "~/hooks/biz/useNavigateEntry"
import { queryClient } from "~/lib/query-client"
import { applySignInLink } from "~/modules/auth/apply-sign-in-link"
import { usePresentUserProfileModal } from "~/modules/profile/hooks"
import type { SettingModalOptions } from "~/modules/settings/modal/useSettingModal"
import { useSettingModal } from "~/modules/settings/modal/useSettingModal"

declare module "@follow/components/providers/stable-router-provider.js" {
  interface CustomRoute {
    showSettings: (options?: SettingModalOptions) => void
  }
}

export const ExtensionExposeProvider = () => {
  const { present } = useModalStack()
  const showSettings = useSettingModal()
  const updaterStatus = useUpdaterStatus()
  useEffect(() => {
    registerGlobalContext({
      updateDownloaded() {
        setUpdaterStatus({
          type: "app",
          status: "ready",
        })
      },
      distributionUpdateAvailable(payload: DistributionUpdateNotice) {
        setUpdaterStatus({
          type: "distribution",
          status: "ready",
          distribution: payload.distribution,
          targetUrl: payload.targetUrl,
          storeVersion: payload.storeVersion,
          currentVersion: payload.currentVersion,
        })
      },
    })
  }, [updaterStatus])

  const location = useLocation()

  useEffect(() => {
    registerGlobalContext({
      goToDiscover: () => {
        window.router.navigate(Routes.Discover)
      },
      goToFeed: ({ id, view }: { id: string; view?: number }) => {
        navigateEntry({ feedId: id, view: view ?? 0, backPath: location.pathname })
      },
      goToList: ({ id, view }: { id: string; view?: number }) => {
        navigateEntry({ listId: id, view: view ?? 0, backPath: location.pathname })
      },
    })
  }, [location.pathname])

  useEffect(() => {
    registerGlobalContext({
      showSetting: (path) => window.router.showSettings(path),
      getGeneralSettings,
      getUISettings,

      toast,
      getApiUrl() {
        return env.VITE_API_URL
      },
      getWebUrl() {
        return env.VITE_WEB_URL
      },

      readyToUpdate() {
        setUpdaterStatus({
          type: "renderer",
          status: "ready",
        })
      },
      invalidateQuery(queryKey: string | string[]) {
        queryClient.invalidateQueries({
          queryKey: Array.isArray(queryKey) ? queryKey : [queryKey],
        })
      },
      navigateEntry,
    })
  }, [])
  useEffect(() => {
    // @ts-expect-error
    window.router ||= {}
    window.router.showSettings = showSettings
  }, [showSettings])

  const { t } = useTranslation()

  const follow = useFollow()
  const presentUserProfile = usePresentUserProfileModal("dialog")
  const presentDiscoverRSSHubRoute = useDiscoverRSSHubRouteModal()
  useEffect(() => {
    registerGlobalContext({
      follow,
      profile(id, variant) {
        presentUserProfile(id, variant)
      },
      rsshubRoute(route) {
        presentDiscoverRSSHubRoute(route)
      },
    })
  }, [follow, present, presentDiscoverRSSHubRoute, presentUserProfile, t])

  const dialog = useDialog()
  useEffect(() => {
    registerGlobalContext({
      dialog,
      applyOneTimeToken: (token) =>
        applySignInLink(token, {
          confirmSwitch: () =>
            dialog.ask({
              title: t("login.switch_account.title"),
              message: t("login.switch_account.message"),
              confirmText: t("login.switch_account.confirm"),
              variant: "warning",
            }),
        }),
    })
  }, [dialog, t])

  useBindElectronBridge()

  useEffect(() => {
    registerGlobalContext({
      refreshSession: invalidateUserSession,
    })
  }, [dialog])

  return null
}

const useBindElectronBridge = () => {
  useEffect(() => {
    registerGlobalContext({
      setWindowState,
    })
  }, [])
}
