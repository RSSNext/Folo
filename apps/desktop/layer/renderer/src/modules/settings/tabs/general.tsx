import { ResponsiveSelect } from "@follow/components/ui/select/responsive.js"
import { UserRole } from "@follow/constants"
import { useTypeScriptHappyCallback } from "@follow/hooks"
import { ACTION_LANGUAGE_MAP } from "@follow/shared"
import { IN_ELECTRON } from "@follow/shared/constants"
import { START_IN_TRAY_ARGS } from "@follow/shared/desktop-launch"
import { useFreeTranslationAllowance, useUserRole } from "@follow/store/user/hooks"
import { cn } from "@follow/utils/utils"
import { useQuery } from "@tanstack/react-query"
import dayjs from "dayjs"
import { useAtom } from "jotai"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { currentSupportedLanguages } from "~/@types/constants"
import { defaultResources } from "~/@types/default-resource"
import { langLoadingLockMapAtom } from "~/atoms/lang"
import { useIsPaymentEnabled } from "~/atoms/server-configs"
import {
  DEFAULT_ACTION_LANGUAGE,
  getGeneralSettings,
  setGeneralSetting,
  useGeneralSettingKey,
  useGeneralSettingSelector,
  useGeneralSettingValue,
} from "~/atoms/settings/general"
import { useDialog } from "~/components/ui/modal/stacked/hooks"
import { useProxyValue, useSetProxy } from "~/hooks/biz/useProxySetting"
import { useMinimizeToTrayValue, useSetMinimizeToTray } from "~/hooks/biz/useTraySetting"
import { fallbackLanguage } from "~/i18n"
import { ipcServices } from "~/lib/client"
import { setTranslationCache } from "~/modules/entry-content/atoms"
import { fetchTtsVoices } from "~/modules/player/tts-service"

import { PaidBadge, SettingDescription, SettingInput, SettingSwitch } from "../control"
import { createSetting } from "../helper/builder"
import { SettingPaidLevels } from "../helper/setting-builder"
import {
  useWrapEnhancedSettingItem,
  WrapEnhancedSettingTab,
} from "../hooks/useWrapEnhancedSettingItem"
import { SettingItemGroup } from "../section"

const { defineSettingItem: _defineSettingItem, SettingBuilder } = createSetting(
  "general",
  useGeneralSettingValue,
  setGeneralSetting,
)

const saveLoginSetting = (checked: boolean) => {
  ipcServices?.setting.setLoginItemSettings({
    openAtLogin: checked,
    // Start hidden in the tray when launched at login and the tray icon is enabled. Only Windows
    // passes the arguments, the main process detects a login launch on macOS itself
    args: [START_IN_TRAY_ARGS],
  })
  setGeneralSetting("appLaunchOnStartup", checked)
}

export const SettingGeneral = () => {
  const { t } = useTranslation("settings")
  useEffect(() => {
    ipcServices?.setting.getLoginItemSettings().then((settings) => {
      if (settings) {
        // On Windows `openAtLogin` only matches a login item registered without arguments,
        // `executableWillLaunchAtLogin` matches it with any arguments
        const launchOnStartup =
          settings.openAtLogin || settings.executableWillLaunchAtLogin === true
        // Writing marks the general settings as updated, which makes this device ignore older
        // general settings from other devices, so only write when the OS value differs
        if (getGeneralSettings().appLaunchOnStartup !== launchOnStartup) {
          setGeneralSetting("appLaunchOnStartup", launchOnStartup)
        }
      }
    })
  }, [])

  const defineSettingItem = useWrapEnhancedSettingItem(
    _defineSettingItem,
    WrapEnhancedSettingTab.General,
  )

  // The server's translation experiment lets some free accounts translate the articles they open
  const freeTranslationAllowance = useFreeTranslationAllowance()
  const role = useUserRole()
  const isFreeTranslationTrial =
    (role === UserRole.Free || role === UserRole.Trial) && freeTranslationAllowance > 0
  const translationSetting = defineSettingItem("translation", {
    label: t("general.action.translation.label"),
    description: isFreeTranslationTrial
      ? t("general.action.translation.free_trial", { articles: freeTranslationAllowance })
      : t("general.action.translation.description"),
  })

  const { ask } = useDialog()
  const reRenderKey = useGeneralSettingKey("enhancedSettings")

  return (
    <div className="mt-4">
      <SettingBuilder
        key={reRenderKey.toString()}
        settings={[
          {
            type: "title",
            value: t("general.app"),
          },

          defineSettingItem("appLaunchOnStartup", {
            label: t("general.launch_at_login"),
            hide: !ipcServices,
            onChange(value) {
              saveLoginSetting(value)
            },
          }),
          IN_ELECTRON && MinimizeToTraySetting,
          LanguageSelector,

          {
            type: "title",
            value: t("general.action.title"),
          },
          defineSettingItem("summary", {
            label: t("general.action.summary.label"),
            description: t("general.action.summary.description"),
          }),
          isFreeTranslationTrial && translationSetting
            ? { ...translationSetting, paidLevel: SettingPaidLevels.FreeLimited }
            : translationSetting,
          TranslationModeSelector,
          ActionLanguageSelector,

          {
            type: "title",
            value: t("general.subscription"),
          },
          defineSettingItem("autoGroup", {
            label: t("general.auto_group.label"),
            description: t("general.auto_group.description"),
          }),
          defineSettingItem("hideAllReadSubscriptions", {
            label: t("general.hide_all_read_subscriptions.label"),
            description: t("general.hide_all_read_subscriptions.description"),
          }),
          defineSettingItem("hidePrivateSubscriptionsInTimeline", {
            label: t("general.hide_private_subscriptions_in_timeline.label"),
            description: t("general.hide_private_subscriptions_in_timeline.description"),
          }),

          {
            type: "title",
            value: t("general.timeline"),
          },
          defineSettingItem("unreadOnly", {
            label: t("general.unread_only.label"),
            description: t("general.unread_only.description"),
          }),
          defineSettingItem("groupByDate", {
            label: t("general.group_by_date.label"),
            description: t("general.group_by_date.description"),
          }),
          defineSettingItem("autoExpandLongSocialMedia", {
            label: t("general.auto_expand_long_social_media.label"),
            description: t("general.auto_expand_long_social_media.description"),
          }),
          defineSettingItem("autoPlayVideo", {
            label: t("general.auto_play_video.label"),
            description: t("general.auto_play_video.description"),
          }),
          defineSettingItem("dimRead", {
            label: t("general.dim_read.label"),
            description: t("general.dim_read.description"),
          }),

          { type: "title", value: t("general.mark_as_read.title") },

          defineSettingItem("scrollMarkUnread", {
            label: t("general.mark_as_read.scroll.label"),
            description: t("general.mark_as_read.scroll.description"),
          }),

          defineSettingItem("hoverMarkUnread", {
            label: t("general.mark_as_read.hover.label"),
            description: t("general.mark_as_read.hover.description"),
          }),
          defineSettingItem("renderMarkUnread", {
            label: t("general.mark_as_read.render.label"),
            description: t("general.mark_as_read.render.description"),
          }),

          { type: "title", value: "TTS" },

          VoiceSelector,

          { type: "title", value: t("general.network") },
          IN_ELECTRON && NettingSetting,

          { type: "title", value: t("general.advanced") },

          defineSettingItem("enhancedSettings", {
            label: t("general.enhanced.label"),
            description: t("general.enhanced.description"),
            onChangeGuard(value) {
              if (value) {
                ask({
                  variant: "danger",
                  title: t("general.enhanced.enable.modal.title"),
                  message: t("general.enhanced.enable.modal.description"),
                  confirmText: t("general.enhanced.enable.modal.confirm"),
                  cancelText: t("general.enhanced.enable.modal.cancel"),
                  onConfirm: () => {
                    setGeneralSetting("enhancedSettings", value)
                  },
                })
                return "handled"
              }
            },
          }),
        ]}
      />
    </div>
  )
}

const VoiceSelector = () => {
  const { t } = useTranslation("settings")

  const { data } = useQuery({
    queryFn: ({ signal }) => fetchTtsVoices(signal),
    queryKey: ["voices"],
    meta: {
      persist: true,
    },
  })

  const voice = useGeneralSettingKey("voice")

  return (
    <div className="-mt-1 mb-3 flex items-center justify-between">
      <span className="shrink-0 text-sm font-medium">{t("general.voices")}</span>
      <ResponsiveSelect
        size="sm"
        triggerClassName="w-48"
        defaultValue={voice}
        value={voice}
        onValueChange={(value) => {
          setGeneralSetting("voice", value)
        }}
        items={
          data?.map((item) => ({
            label: item.FriendlyName,
            value: item.ShortName,
          })) ?? []
        }
      />
    </div>
  )
}

export const LanguageSelector = ({
  containerClassName,
  contentClassName,

  showDescription = true,
}: {
  containerClassName?: string
  contentClassName?: string
  showDescription?: boolean
}) => {
  const { t } = useTranslation("settings")
  const language = useGeneralSettingSelector((state) => state.language)

  const finalRenderLanguage = currentSupportedLanguages.includes(language)
    ? language
    : fallbackLanguage

  const [loadingLanguageLockMap] = useAtom(langLoadingLockMapAtom)

  return (
    <div className={cn("mb-3 mt-4 flex w-full items-center", containerClassName)}>
      <div className="flex grow flex-col gap-1">
        <span className="shrink-0 text-sm font-medium">{t("general.language.title")}</span>
        {showDescription && (
          <SettingDescription>{t("general.language.description")}</SettingDescription>
        )}
      </div>

      <ResponsiveSelect
        size="sm"
        triggerClassName="w-48"
        triggerTestId="settings-language-select"
        contentClassName={contentClassName}
        defaultValue={finalRenderLanguage}
        value={finalRenderLanguage}
        disabled={loadingLanguageLockMap[finalRenderLanguage]}
        onValueChange={(value) => {
          setGeneralSetting("language", value as string)
          dayjs.locale(value)
        }}
        renderValue={useTypeScriptHappyCallback((item) => {
          return <span>{defaultResources[item.value].lang.name}</span>
        }, [])}
        renderItem={useTypeScriptHappyCallback((item) => {
          const lang = item.value
          const percent = I18N_COMPLETENESS_MAP[lang]

          const originalLanguageName = defaultResources[lang].lang.name

          return (
            <span className="group" key={lang}>
              <span>
                {originalLanguageName}
                {typeof percent === "number" ? (percent >= 100 ? null : ` (${percent}%)`) : null}
              </span>
            </span>
          )
        }, [])}
        items={currentSupportedLanguages.map((lang) => ({
          label: `langs.${lang}`,
          value: lang,
        }))}
      />
    </div>
  )
}

const TranslationModeSelector = () => {
  const { t } = useTranslation("settings")
  const translationMode = useGeneralSettingKey("translationMode")
  const role = useUserRole()
  const isPaymentEnabled = useIsPaymentEnabled()
  const freeTranslationAllowance = useFreeTranslationAllowance()
  const isFreeTranslationTrial =
    (role === UserRole.Free || role === UserRole.Trial) && freeTranslationAllowance > 0
  const disabledForRole = role === UserRole.Free && isPaymentEnabled && !isFreeTranslationTrial

  return (
    <>
      <div className="mt-4 flex items-center justify-between">
        <span className="flex shrink-0 items-center gap-1 text-sm font-medium">
          <span>{t("general.translation_mode.label")}</span>
          <PaidBadge
            paidLevel={
              isFreeTranslationTrial ? SettingPaidLevels.FreeLimited : SettingPaidLevels.Basic
            }
          />
        </span>
        <ResponsiveSelect
          size="sm"
          triggerClassName="w-48"
          defaultValue={translationMode}
          value={translationMode}
          onValueChange={(value) => {
            setGeneralSetting("translationMode", value as "bilingual" | "translation-only")
          }}
          items={[
            { label: t("general.translation_mode.bilingual"), value: "bilingual" },
            { label: t("general.translation_mode.translation-only"), value: "translation-only" },
          ]}
          disabled={disabledForRole}
        />
      </div>
      <SettingDescription>{t("general.translation_mode.description")}</SettingDescription>
    </>
  )
}

const ActionLanguageSelector = () => {
  const { t } = useTranslation("settings")
  const actionLanguage = useGeneralSettingKey("actionLanguage")

  return (
    <div className="mb-3 mt-4 flex w-full gap-1">
      <div className="flex grow flex-col gap-1">
        <span className="shrink-0 text-sm font-medium">{t("general.action_language.label")}</span>
        <SettingDescription>{t("general.action_language.description")}</SettingDescription>
      </div>

      <ResponsiveSelect
        size="sm"
        triggerClassName="w-48"
        triggerTestId="settings-action-language-select"
        defaultValue={actionLanguage}
        value={actionLanguage}
        onValueChange={(value) => {
          setGeneralSetting("actionLanguage", value)
          setTranslationCache({})
        }}
        items={[
          { label: t("general.action_language.default"), value: DEFAULT_ACTION_LANGUAGE },
          ...Object.values(ACTION_LANGUAGE_MAP).map((item) => ({
            label: defaultResources[item.value].lang.name,
            value: item.value,
          })),
        ]}
      />
    </div>
  )
}

const NettingSetting = () => {
  const { t } = useTranslation("settings")
  const proxyConfig = useProxyValue()
  const setProxyConfig = useSetProxy()
  // Applied on blur or Enter: every keystroke would otherwise reset the session proxy, and the
  // partial values in between are invalid
  const [draft, setDraft] = useState<string | null>(null)
  const [isInvalid, setIsInvalid] = useState(false)

  const applyDraft = async () => {
    if (draft === null) return
    const input = draft.trim()
    // A host and port without a scheme, as most proxy apps show it, is an HTTP proxy
    const proxy = input && !input.includes("://") ? `http://${input}` : input
    const accepted = await setProxyConfig(proxy)
    const invalid = !!proxy && !accepted
    setIsInvalid(invalid)
    if (!invalid) setDraft(null)
  }

  return (
    <SettingItemGroup>
      <SettingInput
        type="text"
        label={t("general.proxy.label")}
        labelClassName="w-[150px]"
        value={draft ?? proxyConfig}
        onChange={(event) => {
          setDraft(event.target.value)
          setIsInvalid(false)
        }}
        onBlur={applyDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur()
        }}
      />
      {isInvalid && (
        <SettingDescription className="text-red">{t("general.proxy.invalid")}</SettingDescription>
      )}
      <SettingDescription>{t("general.proxy.description")}</SettingDescription>
    </SettingItemGroup>
  )
}

const MinimizeToTraySetting = () => {
  const { t } = useTranslation("settings")
  const minimizeToTray = useMinimizeToTrayValue()
  const setMinimizeToTray = useSetMinimizeToTray()
  return (
    <SettingItemGroup>
      <SettingSwitch
        checked={minimizeToTray}
        className="mt-4"
        onCheckedChange={setMinimizeToTray}
        label={t("general.minimize_to_tray.label")}
      />
      <SettingDescription>{t("general.minimize_to_tray.description")}</SettingDescription>
    </SettingItemGroup>
  )
}
