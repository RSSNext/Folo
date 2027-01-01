import { ActionButton } from "@follow/components/ui/button/index.js"
import { RSSHubLogo } from "@follow/components/ui/platform-icon/icons.js"
import { RootPortal } from "@follow/components/ui/portal/index.js"
import { EllipsisHorizontalTextWithTooltip } from "@follow/components/ui/typography/EllipsisWithTooltip.js"
import { UserRole } from "@follow/constants"
import { useMeasure } from "@follow/hooks"
import { useUserRole, useWhoami } from "@follow/store/user/hooks"
import { cn } from "@follow/utils/utils"
import type { FC } from "react"
import { memo, useCallback, useLayoutEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "react-router"

import { useIsInMASReview, useServerConfigs } from "~/atoms/server-configs"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu/dropdown-menu"
import { useFeature } from "~/hooks/biz/useFeature"
import { UrlBuilder } from "~/lib/url-builder"
import { openPlanPage } from "~/modules/plan-upgrade/plan-selection"
import { usePresentUserProfileModal } from "~/modules/profile/hooks"
import { useSettingModal } from "~/modules/settings/modal/use-setting-modal-hack"
import { signOut, useSession } from "~/queries/auth"
import { useWallet } from "~/queries/wallet"

import type { LoginProps } from "./LoginButton"
import { LoginButton } from "./LoginButton"
import { UserAvatar } from "./UserAvatar"
import { UserProBadge } from "./UserProBadge"

export type ProfileButtonProps = LoginProps & {
  animatedAvatar?: boolean
}

export const ProfileButton: FC<ProfileButtonProps> = memo((props) => {
  const serverConfig = useServerConfigs()
  const { status, session } = useSession()
  const whoami = useWhoami()
  const user = session?.user ?? whoami
  const settingModalPresent = useSettingModal()
  const presentUserProfile = usePresentUserProfileModal("dialog")
  const { t } = useTranslation()
  const aiEnabled = useFeature("ai")
  const [dropdown, setDropdown] = useState(false)
  // The wallet only decides whether the menu lists the wallet entry, so it is not requested on
  // launch but once the pointer or focus reaches the avatar. The answer is persisted, so later
  // launches know it before the menu opens.
  const [walletWanted, setWalletWanted] = useState(false)
  const wallet = useWallet({ enabled: walletWanted || dropdown })
  const hasPowerToken = !!wallet.data?.[0]?.powerToken
  // Decided when the menu opens: an answer that arrives while it is open would insert the entry
  // above Profile and Preferences and move them under the pointer.
  const [showWallet, setShowWallet] = useState(false)

  const navigate = useNavigate()

  const role = useUserRole()
  const isInMASReview = useIsInMASReview()

  if (status !== "authenticated" && !user) {
    return (
      <>
        <ActionButton
          data-testid="guest-settings-button"
          tooltip={t("user_button.preferences")}
          shortcut="$mod+,"
          disableTriggerShortcut
          onClick={() => {
            settingModalPresent()
          }}
        >
          <i className="i-mgc-settings-7-cute-re size-5 text-text-secondary" />
        </ActionButton>
        <LoginButton {...props} />
      </>
    )
  }

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        setDropdown(open)
        if (open) setShowWallet(hasPowerToken)
      }}
    >
      <DropdownMenuTrigger
        asChild
        className="!outline-none focus-visible:bg-theme-item-hover data-[state=open]:bg-transparent"
        data-testid="profile-menu-trigger"
        onPointerEnter={() => setWalletWanted(true)}
        onFocus={() => setWalletWanted(true)}
      >
        {props.animatedAvatar ? (
          <TransitionAvatar data-testid="profile-menu-trigger" stage={dropdown ? "zoom-in" : ""} />
        ) : (
          <UserAvatar
            data-testid="profile-menu-trigger"
            hideName
            className="size-6 p-0 [&_*]:border-0"
          />
        )}
      </DropdownMenuTrigger>

      <DropdownMenuContent
        className="min-w-[240px] overflow-visible px-1 pt-6 macos:bg-material-opaque"
        side="bottom"
        align="center"
      >
        <DropdownMenuLabel>
          <div className="text-center leading-none">
            <EllipsisHorizontalTextWithTooltip className="mx-auto max-w-[20ch] truncate text-lg">
              {user?.name}
            </EllipsisHorizontalTextWithTooltip>
            {!isInMASReview && serverConfig?.PAYMENT_ENABLED ? (
              <UserProBadge
                role={role}
                withText
                className="mt-0.5 w-full justify-center"
                onClick={() => {
                  openPlanPage({ source: "profile_badge" })
                }}
              />
            ) : (
              <>
                {!!user?.handle && (
                  <a href={UrlBuilder.profile(user.handle)} target="_blank" className="block">
                    <EllipsisHorizontalTextWithTooltip className="mt-0.5 truncate text-xs font-medium text-zinc-500">
                      @{user.handle}
                    </EllipsisHorizontalTextWithTooltip>
                  </a>
                )}
              </>
            )}
          </div>
        </DropdownMenuLabel>

        <DropdownMenuSeparator />

        {!isInMASReview && serverConfig?.PAYMENT_ENABLED && (
          <DropdownMenuItem
            className="pl-3"
            onClick={() => {
              openPlanPage({ source: "profile_menu" })
            }}
            icon={<i className="i-mgc-power-outline" />}
          >
            {role === UserRole.Free || role === UserRole.Trial || !role
              ? t("activation.plan.title")
              : t("activation.plan.title_paid")}
          </DropdownMenuItem>
        )}

        {aiEnabled && (
          <DropdownMenuItem
            className="pl-3"
            onClick={() => {
              navigate("/ai")
            }}
            icon={<i className="i-mgc-ai-cute-re" />}
          >
            {t("user_button.ai")}
          </DropdownMenuItem>
        )}

        {!isInMASReview && showWallet && (
          <DropdownMenuItem
            className="pl-3"
            onClick={() => {
              navigate("/power")
            }}
            icon={<i className="i-mgc-power-outline" />}
          >
            {t("user_button.wallet")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className="pl-3"
          onClick={() => {
            presentUserProfile(user?.id)
          }}
          icon={<i className="i-mgc-user-3-cute-re" />}
        >
          {t("user_button.profile")}
        </DropdownMenuItem>

        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="pl-3"
          data-testid="profile-menu-preferences"
          onClick={() => {
            settingModalPresent()
          }}
          icon={<i className="i-mgc-settings-7-cute-re" />}
          shortcut={"$mod+,"}
        >
          {t("user_button.preferences")}
        </DropdownMenuItem>

        <DropdownMenuSeparator />

        <DropdownMenuItem
          className="pl-3"
          onClick={() => {
            navigate("/action")
          }}
          icon={<i className="i-mgc-magic-2-cute-re" />}
        >
          {t("words.actions")}
        </DropdownMenuItem>
        {!isInMASReview && (
          <DropdownMenuItem
            className="pl-3"
            onClick={() => {
              navigate("/rsshub")
            }}
            icon={<RSSHubLogo className="size-3 grayscale" />}
          >
            {t("words.rsshub")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {!window.electron && (
          <>
            <DropdownMenuItem
              className="pl-3"
              onClick={() => {
                window.open("https://folo.is/download", "_blank", "noopener,noreferrer")
              }}
              icon={<i className="i-mgc-download-2-cute-re" />}
            >
              {t("user_button.download_desktop_app")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem
          className="pl-3"
          data-testid="profile-menu-logout"
          onClick={signOut}
          icon={<i className="i-mgc-exit-cute-re" />}
        >
          {t("user_button.log_out")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
})
ProfileButton.displayName = "ProfileButton"

const TransitionAvatar = ({
  ref: forwardRef,
  stage,
  ...props
}: {
  stage: "zoom-in" | ""
} & React.HTMLAttributes<HTMLButtonElement> & {
    ref?: React.Ref<HTMLButtonElement | null>
  }) => {
  const [ref, { x, y }, forceRefresh] = useMeasure()
  const [avatarHovered, setAvatarHovered] = useState(false)

  const zoomIn = stage === "zoom-in"
  const [currentZoomIn, setCurrentZoomIn] = useState(false)
  useLayoutEffect(() => {
    if (zoomIn) {
      setCurrentZoomIn(true)
    }
  }, [zoomIn])

  return (
    <>
      <ActionButton
        {...props}
        ref={forwardRef}
        onMouseEnter={useCallback(() => {
          forceRefresh()
          setAvatarHovered(true)
        }, [forceRefresh])}
        onMouseLeave={useCallback(() => {
          setAvatarHovered(false)
        }, [])}
      >
        <UserAvatar ref={ref} className="h-6 p-0 [&_*]:border-0" hideName />
      </ActionButton>
      {x !== 0 && y !== 0 && (avatarHovered || zoomIn || currentZoomIn) && (
        <RootPortal>
          <UserAvatar
            style={{
              left: x - (zoomIn ? 16 : 0),
              top: y,
            }}
            className={cn(
              "pointer-events-none fixed -bottom-6 p-0 duration-200 [&_*]:border-0",
              "transform-gpu will-change-[left,top,height]",
              zoomIn ? "z-[99] h-14" : "z-[-1] h-6",
            )}
            hideName
            onTransitionEnd={() => {
              if (!zoomIn && currentZoomIn) {
                setCurrentZoomIn(false)
              }
            }}
          />
        </RootPortal>
      )}
    </>
  )
}
