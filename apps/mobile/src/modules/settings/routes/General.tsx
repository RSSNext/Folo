import { ACTION_LANGUAGE_KEYS } from "@follow/shared"
import { useFreeTranslationAllowance, useHasFreeTranslationTrial } from "@follow/store/user/hooks"
import { useQuery } from "@tanstack/react-query"
import { useMemo } from "react"
import { useTranslation } from "react-i18next"

import type { MobileSupportedLanguages } from "@/src/@types/constants"
import { currentSupportedLanguages } from "@/src/@types/constants"
import { defaultResources } from "@/src/@types/default-resource"
import {
  setGeneralSetting,
  useGeneralPaidSettingLocked,
  useGeneralSettingKey,
} from "@/src/atoms/settings/general"
import { setUISetting, useUISettingKey } from "@/src/atoms/settings/ui"
import {
  NavigationBlurEffectHeaderView,
  SafeNavigationScrollView,
} from "@/src/components/layouts/views/SafeNavigationScrollView"
import { Select } from "@/src/components/ui/form/Select"
import {
  GroupedInsetListCard,
  GroupedInsetListCell,
  GroupedInsetListSectionHeader,
} from "@/src/components/ui/grouped/GroupedList"
import { Switch } from "@/src/components/ui/switch/Switch"
import { changeAppLanguage } from "@/src/lib/i18n"
import type { NavigationControllerView } from "@/src/lib/navigation/types"
import { fetchTtsVoices } from "@/src/modules/player/tts-service"

import { PaidSettingCell } from "../components/PaidSettingCell"

// In a row as narrow as a phone-wide iPad window or a 2x iPhone, the select gives way to the
// setting name, whose words a fixed 200 pt select broke mid-word
const settingSelectWrapperClassName = "w-[200px] shrink"
const settingLabelClassName = "min-w-32"

export function LanguageSelect({ settingKey }: { settingKey: "language" | "actionLanguage" }) {
  const { t } = useTranslation("settings")
  const languageMapWithTranslation = useMemo(() => {
    const languageKeys =
      settingKey === "language"
        ? (currentSupportedLanguages as MobileSupportedLanguages[])
        : ACTION_LANGUAGE_KEYS.filter(
            (key): key is MobileSupportedLanguages => key in defaultResources,
          ).sort(
            (a, b) => currentSupportedLanguages.indexOf(a) - currentSupportedLanguages.indexOf(b),
          )

    return [
      settingKey === "actionLanguage" && {
        label: t("general.action_language.default"),
        value: "default",
      },
      ...languageKeys.map((key) => ({
        label: defaultResources[key].lang.name,
        value: key,
      })),
    ].filter((i) => typeof i !== "boolean")
  }, [settingKey, t])
  const language = useGeneralSettingKey(settingKey) as MobileSupportedLanguages | "default"

  return (
    <Select
      value={language}
      onValueChange={(value) => {
        setGeneralSetting(settingKey, value)
        if (settingKey === "language") {
          void changeAppLanguage(value)
        }
      }}
      displayValue={
        language === "default"
          ? t(`general.action_language.default`)
          : defaultResources[language]?.lang.name
      }
      options={languageMapWithTranslation}
    />
  )
}

function LanguageSetting({ settingKey }: { settingKey: "language" | "actionLanguage" }) {
  const { t } = useTranslation("settings")

  return (
    <GroupedInsetListCell
      label={
        settingKey === "language" ? t("general.language.title") : t("general.action_language.label")
      }
      description={
        settingKey === "language"
          ? t("general.language.description")
          : t("general.action_language.description")
      }
      leftClassName={settingLabelClassName}
      rightClassName={settingSelectWrapperClassName}
    >
      <LanguageSelect settingKey={settingKey} />
    </GroupedInsetListCell>
  )
}

function TranslationModeSetting() {
  const { t } = useTranslation("settings")
  const translationMode = useGeneralSettingKey("translationMode")
  const isLocked = useGeneralPaidSettingLocked("translationMode")

  return (
    <PaidSettingCell
      label={t("general.translation_mode.label")}
      description={t("general.translation_mode.description")}
      locked={isLocked}
      leftClassName={settingLabelClassName}
      rightClassName={settingSelectWrapperClassName}
    >
      <Select
        value={translationMode}
        disabled={isLocked}
        onValueChange={(value) => {
          setGeneralSetting("translationMode", value as "bilingual" | "translation-only")
        }}
        options={[
          { label: t("general.translation_mode.bilingual"), value: "bilingual" },
          { label: t("general.translation_mode.translation-only"), value: "translation-only" },
        ]}
      />
    </PaidSettingCell>
  )
}

function VoiceSetting() {
  const { t } = useTranslation("settings")
  const voice = useGeneralSettingKey("voice")
  const { data } = useQuery({
    queryFn: ({ signal }) => fetchTtsVoices(signal),
    queryKey: ["tts-voices"],
    staleTime: Number.POSITIVE_INFINITY,
  })

  const options = useMemo(
    () =>
      data?.map((item) => ({
        label: item.ShortName,
        subLabel: item.FriendlyName,
        value: item.ShortName,
      })) ?? [{ label: voice, value: voice }],
    [data, voice],
  )

  const selectedVoice = data?.find((item) => item.ShortName === voice)

  return (
    <GroupedInsetListCell
      label={t("general.voices")}
      testID="general-voice-cell"
      leftClassName={settingLabelClassName}
      rightClassName={settingSelectWrapperClassName}
    >
      <Select
        triggerTestID="general-voice-select"
        value={voice}
        onValueChange={(value) => {
          setGeneralSetting("voice", value)
        }}
        displayValue={selectedVoice?.ShortName ?? voice}
        options={options}
      />
    </GroupedInsetListCell>
  )
}

export const GeneralScreen: NavigationControllerView = () => {
  const { t } = useTranslation("settings")

  const translation = useGeneralSettingKey("translation")
  const isTranslationLocked = useGeneralPaidSettingLocked("translation")
  // The server's translation experiment lets some free accounts translate the articles they open:
  // their own switch, on unless turned off, stands for the paid plans' one
  const hasFreeTranslationTrial = useHasFreeTranslationTrial()
  const freeTranslationAllowance = useFreeTranslationAllowance()
  const freeTranslationTrial = useGeneralSettingKey("freeTranslationTrial")
  const summary = useGeneralSettingKey("summary")
  const autoGroup = useGeneralSettingKey("autoGroup")
  const hideAllReadSubscriptions = useGeneralSettingKey("hideAllReadSubscriptions")
  const hidePrivateSubscriptionsInTimeline = useGeneralSettingKey(
    "hidePrivateSubscriptionsInTimeline",
  )
  const isHidePrivateSubscriptionsLocked = useGeneralPaidSettingLocked(
    "hidePrivateSubscriptionsInTimeline",
  )
  const showUnreadOnLaunch = useGeneralSettingKey("unreadOnly")
  // const groupByDate = useGeneralSettingKey("groupByDate")
  const expandLongSocialMedia = useGeneralSettingKey("autoExpandLongSocialMedia")
  const markAsReadWhenScrolling = useGeneralSettingKey("scrollMarkUnread")
  const markAsReadWhenInView = useGeneralSettingKey("renderMarkUnread")
  const openLinksInExternalApp = useGeneralSettingKey("openLinksInExternalApp")
  const hapticFeedback = useUISettingKey("hapticFeedback")

  return (
    <SafeNavigationScrollView
      className="bg-system-grouped-background"
      Header={<NavigationBlurEffectHeaderView title={t("titles.general")} />}
    >
      {/* Language */}

      <GroupedInsetListSectionHeader label={t("general.language.title")} marginSize="small" />
      <GroupedInsetListCard>
        <LanguageSetting settingKey="language" />
      </GroupedInsetListCard>

      {/* Content Behavior */}
      <GroupedInsetListSectionHeader label={t("general.action.title")} />
      <GroupedInsetListCard>
        <GroupedInsetListCell
          label={t("general.action.summary.label")}
          description={t("general.action.summary.description")}
        >
          <Switch
            size="sm"
            testID="general-ai-summary-switch"
            value={summary}
            onValueChange={(value) => {
              setGeneralSetting("summary", value)
            }}
          />
        </GroupedInsetListCell>
        {hasFreeTranslationTrial ? (
          <GroupedInsetListCell
            label={t("general.action.translation.label")}
            description={t("general.action.translation.free_trial", {
              articles: freeTranslationAllowance,
            })}
          >
            <Switch
              size="sm"
              value={freeTranslationTrial}
              onValueChange={(value) => {
                setGeneralSetting("freeTranslationTrial", value)
              }}
            />
          </GroupedInsetListCell>
        ) : (
          <PaidSettingCell
            label={t("general.action.translation.label")}
            description={t("general.action.translation.description")}
            locked={isTranslationLocked}
          >
            <Switch
              size="sm"
              value={translation}
              disabled={isTranslationLocked}
              onValueChange={(value) => {
                setGeneralSetting("translation", value)
              }}
            />
          </PaidSettingCell>
        )}
        <TranslationModeSetting />
        <LanguageSetting settingKey="actionLanguage" />
      </GroupedInsetListCard>

      <GroupedInsetListSectionHeader label={t("general.tts")} />
      <GroupedInsetListCard>
        <VoiceSetting />
      </GroupedInsetListCard>

      {/* Subscriptions */}

      <GroupedInsetListSectionHeader label={t("general.subscriptions")} />
      <GroupedInsetListCard>
        <GroupedInsetListCell
          label={t("general.auto_group.label")}
          description={t("general.auto_group.description")}
        >
          <Switch
            size="sm"
            value={autoGroup}
            onValueChange={(value) => {
              setGeneralSetting("autoGroup", value)
            }}
          />
        </GroupedInsetListCell>

        <GroupedInsetListCell
          label={t("general.hide_all_read_subscriptions.label")}
          description={t("general.hide_all_read_subscriptions.description")}
        >
          <Switch
            size="sm"
            value={hideAllReadSubscriptions}
            onValueChange={(value) => {
              setGeneralSetting("hideAllReadSubscriptions", value)
            }}
          />
        </GroupedInsetListCell>

        <PaidSettingCell
          label={t("general.hide_private_subscriptions_in_timeline.label")}
          description={t("general.hide_private_subscriptions_in_timeline.description")}
          locked={isHidePrivateSubscriptionsLocked}
        >
          <Switch
            size="sm"
            value={hidePrivateSubscriptionsInTimeline}
            disabled={isHidePrivateSubscriptionsLocked}
            onValueChange={(value) => {
              setGeneralSetting("hidePrivateSubscriptionsInTimeline", value)
            }}
          />
        </PaidSettingCell>
      </GroupedInsetListCard>

      {/* Timeline */}

      <GroupedInsetListSectionHeader label={t("general.timeline")} />
      <GroupedInsetListCard>
        <GroupedInsetListCell
          label={t("general.unread_only.label")}
          description={t("general.unread_only.description")}
        >
          <Switch
            size="sm"
            value={showUnreadOnLaunch}
            onValueChange={(value) => {
              setGeneralSetting("unreadOnly", value)
            }}
          />
        </GroupedInsetListCell>

        {/* <GroupedInsetListCell label="Group by date" description="Group entries by date.">
              <Switch
                size="sm"
                value={groupByDate}
                onValueChange={(value) => {
                  setGeneralSetting("groupByDate", value)
                }}
              />
            </GroupedInsetListCell> */}

        <GroupedInsetListCell
          label={t("general.auto_expand_long_social_media.label")}
          description={t("general.auto_expand_long_social_media.description")}
        >
          <Switch
            size="sm"
            value={expandLongSocialMedia}
            onValueChange={(value) => {
              setGeneralSetting("autoExpandLongSocialMedia", value)
            }}
          />
        </GroupedInsetListCell>
      </GroupedInsetListCard>

      {/* Unread */}

      <GroupedInsetListSectionHeader label={t("general.mark_as_read.title")} />
      <GroupedInsetListCard>
        <GroupedInsetListCell
          label={t("general.mark_as_read.scroll.label")}
          description={t("general.mark_as_read.scroll.description")}
        >
          <Switch
            size="sm"
            value={markAsReadWhenScrolling}
            onValueChange={(value) => {
              setGeneralSetting("scrollMarkUnread", value)
            }}
          />
        </GroupedInsetListCell>

        <GroupedInsetListCell
          label={t("general.mark_as_read.render.label")}
          description={t("general.mark_as_read.render.description")}
        >
          <Switch
            size="sm"
            value={markAsReadWhenInView}
            onValueChange={(value) => {
              setGeneralSetting("renderMarkUnread", value)
            }}
          />
        </GroupedInsetListCell>
      </GroupedInsetListCard>

      {/* Content Behavior */}

      <GroupedInsetListSectionHeader label={t("general.content")} />
      <GroupedInsetListCard>
        <GroupedInsetListCell label={t("general.open_links_in_external_app.label")}>
          <Switch
            size="sm"
            value={openLinksInExternalApp}
            onValueChange={(value) => {
              setGeneralSetting("openLinksInExternalApp", value)
            }}
          />
        </GroupedInsetListCell>
      </GroupedInsetListCard>

      {/* Interaction */}

      <GroupedInsetListSectionHeader label={t("general.interaction")} />
      <GroupedInsetListCard>
        <GroupedInsetListCell
          label={t("general.haptic_feedback.label")}
          description={t("general.haptic_feedback.description")}
        >
          <Switch
            size="sm"
            value={hapticFeedback}
            onValueChange={(value) => {
              setUISetting("hapticFeedback", value)
            }}
          />
        </GroupedInsetListCell>
      </GroupedInsetListCard>
    </SafeNavigationScrollView>
  )
}
