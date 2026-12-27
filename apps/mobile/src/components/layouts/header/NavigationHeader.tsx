import { cn } from "@follow/utils"
import { EventBus } from "@follow/utils/event-bus"
import type { FC, PropsWithChildren, ReactNode } from "react"
import {
  createElement,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import type { LayoutChangeEvent, StyleProp, ViewStyle } from "react-native"
import { Pressable, StyleSheet, View } from "react-native"
import type { AnimatedProps } from "react-native-reanimated"
import Animated, {
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated"
import type { DefaultStyle } from "react-native-reanimated/lib/typescript/hook/commonTypes"
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context"
import type { ViewProps } from "react-native-svg/lib/typescript/fabric/utils"
import { useColor } from "react-native-uikit-colors"

import { CloseCuteReIcon } from "@/src/icons/close_cute_re"
import { MingcuteLeftLineIcon } from "@/src/icons/mingcute_left_line"
import {
  useCanBack,
  useCanDismiss,
  useIsTopRouteInGroup,
  useNavigation,
  useScreenIsInSheetModal,
} from "@/src/lib/navigation/hooks"
import { ScreenItemContext } from "@/src/lib/navigation/ScreenItemContext"
import {
  confirmLeaveWithUnsavedChanges,
  useScreenHasUnsavedChanges,
} from "@/src/lib/navigation/unsaved-changes"
import { useHeaderWindowControlsInsets } from "@/src/lib/window-controls"

import { ThemedBlurView } from "../../common/ThemedBlurView"
import { PlatformActivityIndicator } from "../../ui/loading/PlatformActivityIndicator"
import { getNavigationHeaderLayout } from "../utils"
import { SetNavigationHeaderHeightContext } from "../views/NavigationHeaderContext"
import { FakeNativeHeaderTitle } from "./FakeNativeHeaderTitle"

interface NavigationHeaderButtonProps {
  canGoBack: boolean
  canDismiss: boolean
  modal?: boolean
  promptBeforeLeave?: boolean
}
export interface NavigationHeaderRawProps {
  headerLeft?: FC<NavigationHeaderButtonProps>
  headerRight?: FC<NavigationHeaderButtonProps>
  headerTitle?: FC<React.ComponentProps<typeof FakeNativeHeaderTitle>> | ReactNode
  headerTitleAbsolute?: boolean

  title?: string

  modal?: boolean
  hideableBottom?: ReactNode
  hideableBottomHeight?: number
}

const HideableThreshold = 20
const useHideableBottom = (
  enable: boolean,
  originalDefaultHeaderHeight: number,
  hideableBottomHeight?: number,
) => {
  const lastScrollY = useSharedValue(0)
  const largeDefaultHeaderHeight = useSharedValue(
    originalDefaultHeaderHeight + (hideableBottomHeight || 0),
  )
  const largeHeaderHeight = useSharedValue(
    originalDefaultHeaderHeight + (hideableBottomHeight || 0),
  )
  const [hideableBottomRef, setHideableBottomRef] = useState<View | undefined>()

  useEffect(() => {
    hideableBottomRef?.measure((x, y, width, height) => {
      const largeHeight = height + originalDefaultHeaderHeight
      largeDefaultHeaderHeight.value = largeHeight
      largeHeaderHeight.value = largeHeight
    })
  }, [hideableBottomRef, largeDefaultHeaderHeight, largeHeaderHeight, originalDefaultHeaderHeight])

  const { reAnimatedScrollY } = use(ScreenItemContext)!
  useAnimatedReaction(
    () => reAnimatedScrollY.value,
    (value) => {
      if (!enable) {
        return
      }

      const expandedHeaderHeight = largeDefaultHeaderHeight.value

      if (value <= 100) {
        largeHeaderHeight.value = withTiming(expandedHeaderHeight)
      } else if (value > lastScrollY.value + HideableThreshold) {
        largeHeaderHeight.value = withTiming(originalDefaultHeaderHeight)
      } else if (value < lastScrollY.value - HideableThreshold) {
        largeHeaderHeight.value = withTiming(expandedHeaderHeight)
      }
      lastScrollY.value = value
    },
  )

  useEffect(() => {
    return EventBus.subscribe("SELECT_TIMELINE", () => {
      largeHeaderHeight.value = withTiming(largeDefaultHeaderHeight.value)
    })
  }, [largeDefaultHeaderHeight, largeHeaderHeight])

  const layoutHeightOnceRef = useRef(false)
  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      if (typeof hideableBottomHeight === "number") {
        return
      }
      const { height } = e.nativeEvent.layout

      if (!height) return
      if (layoutHeightOnceRef.current) {
        return
      }

      layoutHeightOnceRef.current = true

      const expandedHeaderHeight = height + originalDefaultHeaderHeight
      largeDefaultHeaderHeight.value = expandedHeaderHeight
      largeHeaderHeight.value = expandedHeaderHeight
    },
    [
      hideableBottomHeight,
      largeDefaultHeaderHeight,
      largeHeaderHeight,
      originalDefaultHeaderHeight,
    ],
  )
  return {
    hideableBottomRef,
    setHideableBottomRef,
    largeHeaderHeight,
    onLayout,
  }
}
export interface InternalNavigationHeaderProps
  extends Omit<AnimatedProps<ViewProps>, "children">, PropsWithChildren {
  headerLeft?: FC<NavigationHeaderButtonProps> | ReactNode
  /** The screen has edits that leaving would drop: the back buttons ask before they do */
  promptBeforeLeave?: boolean
  headerRight?: FC<NavigationHeaderButtonProps> | ReactNode
  title?: string

  hideableBottom?: ReactNode
  hideableBottomHeight?: number
  headerTitleAbsolute?: boolean
  headerTitle?: FC<React.ComponentProps<typeof FakeNativeHeaderTitle>> | ReactNode
  isLoading?: boolean
}

const blurThreshold = 0
const titlebarPaddingHorizontal = 8
const titleMarginHorizontal = 16
export const InternalNavigationHeader = ({
  style,
  children,
  headerLeft,
  headerRight,
  title,
  headerTitle: customHeaderTitle,

  hideableBottom,
  hideableBottomHeight,
  headerTitleAbsolute,

  promptBeforeLeave,
  isLoading,
  ...rest
}: InternalNavigationHeaderProps) => {
  const insets = useSafeAreaInsets()
  const frame = useSafeAreaFrame()
  const windowControlsInsets = useHeaderWindowControlsInsets()

  const sheetModal = useScreenIsInSheetModal()
  const { headerHeight: defaultHeight, headerTopInset } = useMemo(
    () =>
      getNavigationHeaderLayout({
        landscape: frame.width > frame.height,
        sheetModal,
        topInset: insets.top,
      }),
    [frame, insets.top, sheetModal],
  )

  const border = useColor("opaqueSeparator")
  const opacityAnimated = useSharedValue(0)
  const { reAnimatedScrollY, screenId } = use(ScreenItemContext)!
  useScreenHasUnsavedChanges(screenId, !!promptBeforeLeave)

  const setHeaderHeight = use(SetNavigationHeaderHeightContext)

  useAnimatedReaction(
    () => reAnimatedScrollY.value,
    (value) => {
      opacityAnimated.value = Math.max(0, Math.min(1, (value + blurThreshold) / 10))
    },
  )

  const canBack = useCanBack()
  const canDismiss = useCanDismiss()

  useEffect(() => {
    const { value } = reAnimatedScrollY
    opacityAnimated.value = Math.max(0, Math.min(1, (value + blurThreshold) / 10))
  }, [opacityAnimated, reAnimatedScrollY])

  const blurStyle = useAnimatedStyle(() => ({
    opacity: opacityAnimated.value,
    ...StyleSheet.absoluteFill,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: border,
  }))

  const { setHideableBottomRef, largeHeaderHeight, onLayout } = useHideableBottom(
    !!hideableBottom,
    defaultHeight,
    hideableBottomHeight,
  )

  const rootTitleBarStyle = useAnimatedStyle(() => {
    const styles = {
      paddingTop: headerTopInset,
      position: "relative",
      overflow: "hidden",
    } satisfies DefaultStyle
    if (hideableBottom) {
      ;(styles as DefaultStyle).height = largeHeaderHeight.value
    }

    return styles
  })

  const HeaderLeft = headerLeft ?? DefaultHeaderBackButton

  const renderTitle = customHeaderTitle ?? FakeNativeHeaderTitle
  const headerTitle =
    typeof renderTitle !== "function"
      ? renderTitle
      : createElement(renderTitle, {
          children: title,
        })
  const RightButton = headerRight ?? (Noop as FC<NavigationHeaderButtonProps>)

  const animatedRef = useAnimatedRef<Animated.View>()
  useLayoutEffect(() => {
    animatedRef.current?.measure((x, y, width, height) => {
      setHeaderHeight?.(height)
    })
  }, [animatedRef, setHeaderHeight])

  const leftRef = useRef<View>(null)
  const [leftWidth, setLeftWidth] = useState(0)
  useLayoutEffect(() => {
    leftRef.current?.measure((x, y, width) => {
      setLeftWidth(width)
    })
  }, [leftRef])

  const rightRef = useRef<View>(null)
  const [rightWidth, setRightWidth] = useState(0)
  useLayoutEffect(() => {
    rightRef.current?.measure((x, y, width) => {
      setRightWidth(width)
    })
  }, [rightRef])
  // The title is centered with the button widths, which can change after the first measure, e.g.
  // the timeline actions only show once the user is known to be signed in
  const onLeftLayout = useCallback((e: LayoutChangeEvent) => {
    setLeftWidth(e.nativeEvent.layout.width)
  }, [])
  const onRightLayout = useCallback((e: LayoutChangeEvent) => {
    setRightWidth(e.nativeEvent.layout.width)
  }, [])

  return (
    <Animated.View
      ref={animatedRef}
      pointerEvents={"box-none"}
      {...rest}
      style={[rootTitleBarStyle, style]}
      onLayout={useCallback(
        (e: LayoutChangeEvent) => {
          setHeaderHeight?.(e.nativeEvent.layout.height)
        },
        [setHeaderHeight],
      )}
    >
      <Animated.View style={blurStyle} pointerEvents={"none"}>
        <ThemedBlurView style={StyleSheet.absoluteFill} />
      </Animated.View>

      {/* Grid */}

      <View
        className="relative flex-row items-center"
        style={{
          // Also clear of the iPadOS window controls, which sit over the back button otherwise
          marginLeft: insets.left + windowControlsInsets.left,
          marginRight: insets.right + windowControlsInsets.right,
          height: defaultHeight - headerTopInset,
          paddingHorizontal: titlebarPaddingHorizontal,
        }}
        pointerEvents={"box-none"}
      >
        {/* Left */}
        <View
          ref={leftRef}
          onLayout={onLeftLayout}
          className="flex min-w-6 shrink-0 flex-row items-center justify-start"
          pointerEvents={"box-none"}
        >
          {typeof HeaderLeft === "function" ? (
            <HeaderLeft
              canGoBack={canBack}
              canDismiss={canDismiss}
              modal={sheetModal}
              promptBeforeLeave={promptBeforeLeave}
            />
          ) : (
            HeaderLeft
          )}
        </View>
        {/* Center */}
        <Animated.View
          className="flex min-w-0 flex-1 shrink flex-row items-center justify-center truncate"
          pointerEvents={"box-none"}
          style={{
            marginHorizontal: titleMarginHorizontal,
          }}
        >
          {headerTitleAbsolute ? (
            <View />
          ) : (
            <View className="flex-row">
              <View className="shrink" style={{ width: rightWidth }} />
              {headerTitle}

              {/* Only show loading indicator when headerTitle is not absolute */}
              <View>
                {!headerTitleAbsolute && isLoading && (
                  <View
                    className="absolute right-0 z-10"
                    style={{ transform: [{ translateX: "100%" }, { scale: 0.74 }] }}
                  >
                    <PlatformActivityIndicator size="small" />
                  </View>
                )}
              </View>
              <View className="shrink" style={{ width: leftWidth }} />
            </View>
          )}
        </Animated.View>

        {/* Right */}
        <View
          ref={rightRef}
          onLayout={onRightLayout}
          className="flex min-w-6 shrink-0 flex-row items-center justify-end"
          pointerEvents={"box-none"}
        >
          {typeof RightButton === "function" ? (
            <RightButton canGoBack={canBack} canDismiss={canDismiss} modal={sheetModal} />
          ) : (
            RightButton
          )}
        </View>
        <View
          className="absolute inset-0 flex-row items-center justify-center"
          pointerEvents={"box-none"}
        >
          {headerTitleAbsolute && headerTitle}
        </View>
      </View>

      {!!hideableBottom && (
        <View ref={setHideableBottomRef as any} onLayout={onLayout}>
          {hideableBottom}
        </View>
      )}
    </Animated.View>
  )
}

export const DefaultHeaderBackButton = ({
  canGoBack,
  canDismiss,
  promptBeforeLeave,
  color,
}: NavigationHeaderButtonProps & {
  // The icon color, the label color by default
  color?: string
}) => {
  const { t } = useTranslation()
  const labelColor = useColor("label")
  const label = color ?? labelColor
  const navigation = useNavigation()

  const isTopRouteInGroup = useIsTopRouteInGroup()

  const showCloseIcon = canDismiss && isTopRouteInGroup

  if (!canGoBack && !canDismiss) return null
  return (
    <UINavigationHeaderActionButton
      testID="navigation-back"
      accessibilityLabel={
        showCloseIcon ? t("words.close", { ns: "common" }) : t("words.back", { ns: "common" })
      }
      onPress={() => {
        const leave = () => {
          if (canGoBack) {
            navigation.back()
          } else if (canDismiss) {
            navigation.dismiss()
          }
        }

        if (promptBeforeLeave) {
          confirmLeaveWithUnsavedChanges(leave)
        } else {
          leave()
        }
      }}
    >
      {!showCloseIcon ? (
        <MingcuteLeftLineIcon height={20} width={20} color={label} />
      ) : (
        <CloseCuteReIcon height={20} width={20} color={label} />
      )}
    </UINavigationHeaderActionButton>
  )
}

export const UINavigationHeaderActionButton = ({
  children,
  onPress,
  disabled,
  className,
  style,
  testID,
  accessibilityLabel,
}: {
  children: ReactNode
  onPress?: () => void
  disabled?: boolean
  className?: string
  style?: StyleProp<ViewStyle>
  testID?: string
  /** Required for icon-only buttons, which screen readers can't name otherwise */
  accessibilityLabel?: string
}) => {
  return (
    <Pressable
      hitSlop={5}
      testID={testID}
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={disabled ? { disabled } : undefined}
      className={cn("p-2", className)}
      onPress={onPress}
      disabled={disabled}
      style={style}
    >
      {children}
    </Pressable>
  )
}
const Noop = () => null
