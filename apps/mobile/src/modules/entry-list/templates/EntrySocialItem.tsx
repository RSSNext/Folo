import { FeedViewType } from "@follow/constants"
import type { MediaModel } from "@follow/database/schemas/types"
import { useEntry } from "@follow/store/entry/hooks"
import { useFeedById } from "@follow/store/feed/hooks"
import { useEntryTranslation } from "@follow/store/translation/hooks"
import { unreadSyncService } from "@follow/store/unread/store"
import { useIsLoggedIn } from "@follow/store/user/hooks"
import { tracker } from "@follow/tracker"
import type { ImageSource } from "expo-image"
import { memo, use, useCallback } from "react"
import { Pressable, View } from "react-native"
import type { MeasuredDimensions } from "react-native-reanimated"
import Animated, { measure, runOnJS, runOnUI, useAnimatedRef } from "react-native-reanimated"

import { useActionLanguage, useGeneralSettingKey } from "@/src/atoms/settings/general"
import { UserAvatar } from "@/src/components/ui/avatar/UserAvatar"
import { RelativeDateTime } from "@/src/components/ui/datetime/RelativeDateTime"
import { FeedIcon } from "@/src/components/ui/icon/feed-icon"
import { Image } from "@/src/components/ui/image/Image"
import { getAllSources } from "@/src/components/ui/image/utils"
import type { LightboxImageSource } from "@/src/components/ui/lightbox/ImageViewing/@types"
import { useLightboxControls } from "@/src/components/ui/lightbox/lightboxState"
import { ItemPressableStyle } from "@/src/components/ui/pressable/enum"
import { ItemPressable } from "@/src/components/ui/pressable/ItemPressable"
import { NativePressable } from "@/src/components/ui/pressable/NativePressable"
import { Text } from "@/src/components/ui/typography/Text"
import { VideoPlayer } from "@/src/components/ui/video/VideoPlayer"
import { useCanUseImageProxy } from "@/src/lib/image-proxy-access"
import { useNavigation } from "@/src/lib/navigation/hooks"
import { EntryListSourceContext } from "@/src/modules/entry-content/entry-navigation/entry-list-source"
import { useIsReadingEntry } from "@/src/modules/entry-split/context"
import { EntrySelectedBackground } from "@/src/modules/entry-split/EntrySelectedBackground"
import { useOpenEntry } from "@/src/modules/entry-split/use-open-entry"
import { useSocialAuthorTitle } from "@/src/modules/feed/feed-title"
import { selectFeed } from "@/src/modules/screen/atoms"
import { FeedScreen } from "@/src/screens/(stack)/feeds/[feedId]/FeedScreen"

import { EntryItemContextMenu } from "../../context-menu/entry"
import { EntryItemSkeleton } from "../EntryListContentSocial"
import type { EntryExtraData } from "../types"
import { EntryTranslation } from "./EntryTranslation"

export const EntrySocialItem = memo(
  ({ entryId, extraData }: { entryId: string; extraData: EntryExtraData }) => {
    const entry = useEntry(entryId, (state) => ({
      feedId: state.feedId,
      media: state.media,
      description: state.description,
      publishedAt: state.publishedAt,
      read: state.read,
      authorAvatar: state.authorAvatar,
      author: state.author,
      translation: state.settings?.translation,
    }))
    const enableTranslation = useGeneralSettingKey("translation")
    const actionLanguage = useActionLanguage()
    const translation = useEntryTranslation({
      entryId,
      language: actionLanguage,
      enabled: enableTranslation,
    })
    const { openLightbox } = useLightboxControls()
    const feed = useFeedById(entry?.feedId || "")
    const authorTitle = useSocialAuthorTitle(entry?.feedId, entry?.author)
    const isLoggedIn = useIsLoggedIn()
    const navigation = useNavigation()
    const openEntry = useOpenEntry()
    const isReading = useIsReadingEntry(entryId)
    const entryListSource = use(EntryListSourceContext)
    const handlePress = useCallback(() => {
      if (isLoggedIn) {
        unreadSyncService.markEntryAsRead(entryId)
      }
      tracker.navigateEntry({
        feedId: entry?.feedId ?? "",
        entryId,
      })
      openEntry({
        entryId,
        entryIds: extraData.entryIds ?? [],
        entryListSource,
        view: FeedViewType.SocialMedia,
      })
    }, [entry?.feedId, entryId, entryListSource, extraData.entryIds, isLoggedIn, openEntry])
    const autoExpandLongSocialMedia = useGeneralSettingKey("autoExpandLongSocialMedia")
    const navigationToFeedEntryList = useCallback(() => {
      if (!entry?.feedId) return
      // FeedScreen shows the selected feed, not the one it is pushed with
      selectFeed({ type: "feed", feedId: entry.feedId })
      navigation.pushControllerView(FeedScreen, {
        feedId: entry.feedId,
      })
    }, [entry?.feedId, navigation])
    const onPreviewImage = useCallback(
      (index: number, rect: MeasuredDimensions | null, thumbnail: ImageSource | undefined) => {
        "worklet"

        runOnJS(openLightbox)({
          images: (entry?.media ?? [])
            .map((mediaItem, mediaIndex) => {
              const imageUrl =
                mediaItem.type === "video"
                  ? mediaItem.preview_image_url
                  : mediaItem.type === "photo"
                    ? mediaItem.url
                    : undefined
              return {
                uri: imageUrl ?? "",
                dimensions: {
                  width: mediaItem.width ?? 0,
                  height: mediaItem.height ?? 0,
                },
                // Only the tapped image has its thumbnail at hand, other pages wait for their own
                thumbUri: mediaIndex === index ? thumbnail : undefined,
                thumbDimensions: null,
                thumbRect: rect,
                type: "image" as const,
              } satisfies LightboxImageSource
            })
            .filter((i) => !!i.uri),
          index,
        })
      },
      [entry?.media, openLightbox],
    )
    // Nothing loads an entry missing from the store, so its placeholder holds still
    if (!entry) return <EntryItemSkeleton animated={false} />
    const { description, publishedAt, media } = entry
    return (
      <EntryItemContextMenu id={entryId} view={FeedViewType.SocialMedia}>
        <ItemPressable
          itemStyle={ItemPressableStyle.Plain}
          className="flex flex-col gap-2 p-4 pl-6"
          onPress={handlePress}
          accessibilityState={isReading ? { selected: true } : undefined}
        >
          {isReading && <EntrySelectedBackground />}
          {!entry.read && (
            <View className="absolute left-1.5 top-[25] size-2 rounded-full bg-red" />
          )}

          <View className="flex flex-row items-start gap-4">
            <NativePressable hitSlop={10} onPress={navigationToFeedEntryList}>
              {entry.authorAvatar ? (
                <UserAvatar
                  preview={false}
                  size={28}
                  name={entry.author ?? ""}
                  image={entry.authorAvatar}
                />
              ) : (
                feed && <FeedIcon feed={feed} size={28} />
              )}
            </NativePressable>

            <View className="flex-1 flex-row items-center gap-1.5">
              <NativePressable hitSlop={10} onPress={navigationToFeedEntryList}>
                <Text numberOfLines={1} className="shrink text-sm font-semibold text-label">
                  {authorTitle}
                </Text>
              </NativePressable>
              <Text className="text-xs text-tertiary-label">·</Text>
              <RelativeDateTime date={publishedAt} className="text-xs text-tertiary-label" />
            </View>
          </View>

          <View className="relative -mt-4">
            <EntryTranslation
              numberOfLines={autoExpandLongSocialMedia ? undefined : 7}
              className="ml-12 text-[15px] leading-[22px] text-label"
              source={description}
              target={translation?.description}
              showTranslation={!!entry?.translation}
            />
          </View>

          {media && media.length > 0 && (
            <View className="ml-10 flex flex-row flex-wrap justify-between">
              <>
                {media.map((mediaItem, index) => (
                  <EntryMediaItem
                    key={`${entryId}-${mediaItem.url}`}
                    index={index}
                    mediaItem={mediaItem}
                    fullWidth={index === media.length - 1 && media.length % 2 === 1}
                    entryId={entryId}
                    onPreviewImage={onPreviewImage}
                  />
                ))}
              </>
            </View>
          )}
        </ItemPressable>
      </EntryItemContextMenu>
    )
  },
)
EntrySocialItem.displayName = "EntrySocialItem"
interface EntryMediaItemProps {
  index: number
  entryId: string
  mediaItem: MediaModel
  fullWidth: boolean
  onPreviewImage: (
    index: number,
    rect: MeasuredDimensions | null,
    thumbnail: ImageSource | undefined,
  ) => void
}
const EntryMediaItem = memo(
  ({ mediaItem, index, fullWidth, entryId, onPreviewImage }: EntryMediaItemProps) => {
    const aviRef = useAnimatedRef<View>()
    const canUseProxy = useCanUseImageProxy()
    const imageUrl =
      mediaItem.type === "video"
        ? mediaItem.preview_image_url
        : mediaItem.type === "photo"
          ? mediaItem.url
          : undefined
    if (!imageUrl) return null
    const proxy = {
      width: fullWidth ? 400 : 200,
    }
    const ImageItem = (
      <Animated.View ref={aviRef} collapsable={false}>
        <NativePressable
          onPress={() => {
            // The image this tile shows is in the cache, so the lightbox can show it while the
            // original loads
            const [, thumbnail] = getAllSources(
              {
                uri: imageUrl,
              },
              proxy,
              canUseProxy,
            )
            runOnUI(() => {
              "worklet"

              const rect = measure(aviRef)
              onPreviewImage(index, rect, thumbnail)
            })()
          }}
        >
          <Image
            proxy={proxy}
            source={{
              uri: imageUrl,
            }}
            blurhash={mediaItem.blurhash}
            className="w-full rounded-lg border border-secondary-system-background"
            aspectRatio={
              fullWidth && mediaItem.width && mediaItem.height
                ? mediaItem.width / mediaItem.height
                : 1
            }
          />
        </NativePressable>
      </Animated.View>
    )
    if (mediaItem.type === "video") {
      return (
        <View key={`${entryId}-${mediaItem.url}`} className="w-full">
          <VideoPlayer
            source={{
              uri: mediaItem.url,
            }}
            height={mediaItem.height}
            width={mediaItem.width}
            placeholder={ImageItem}
            view={FeedViewType.SocialMedia}
          />
        </View>
      )
    }
    return <Pressable className={fullWidth ? "w-full" : "w-1/2 p-0.5"}>{ImageItem}</Pressable>
  },
)
EntryMediaItem.displayName = "EntryMediaItem"
