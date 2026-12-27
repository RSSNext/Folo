// @vitest-environment happy-dom

import { jotaiStore } from "@follow/utils"
import { atom } from "jotai"
import type { ReactNode } from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { InternalNavigationHeader } from "@/src/components/layouts/header/NavigationHeader"
import type { Route } from "@/src/lib/navigation/ChainNavigationContext"
import { Navigation } from "@/src/lib/navigation/Navigation"
import { NavigationInstanceContext } from "@/src/lib/navigation/NavigationInstanceContext"
import type { ScreenItemContextType } from "@/src/lib/navigation/ScreenItemContext"
import { ScreenItemContext } from "@/src/lib/navigation/ScreenItemContext"
import { Alert, pressHardwareBack } from "@/src/test/react-native"

import { useBackHandler } from "./useBackHandler"

vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
})

vi.mock("react-native", () => import("@/src/test/react-native"))
vi.mock("react-native-reanimated", async () => {
  const { View } = await import("@/src/test/react-native")
  const { useRef } = await import("react")
  return {
    default: { View },
    useAnimatedReaction: () => {},
    useAnimatedRef: () => useRef(null),
    useAnimatedStyle: () => ({}),
    useDerivedValue: () => ({ value: 0 }),
    useSharedValue: (value: unknown) => ({ value }),
    withTiming: (value: unknown) => value,
  }
})
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ width: 390, height: 844 }),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
vi.mock("react-native-uikit-colors", () => ({ useColor: () => "black" }))
vi.mock("expo", () => ({
  EventEmitter: class {
    addListener() {
      return { remove: () => {} }
    }

    emit() {}
  },
}))
vi.mock("expo-sqlite/kv-store", () => ({ default: {} }))
vi.mock("@/src/icons/close_cute_re", () => ({ CloseCuteReIcon: () => null }))
vi.mock("@/src/icons/mingcute_left_line", () => ({ MingcuteLeftLineIcon: () => null }))
vi.mock("@/src/lib/window-controls", () => ({
  useHeaderWindowControlsInsets: () => ({ left: 0, right: 0 }),
}))
vi.mock("@/src/components/common/ThemedBlurView", () => ({ ThemedBlurView: () => null }))
vi.mock("@/src/components/layouts/header/FakeNativeHeaderTitle", () => ({
  FakeNativeHeaderTitle: () => null,
}))
vi.mock("@/src/components/layouts/utils", () => ({
  getNavigationHeaderLayout: () => ({ headerHeight: 56, headerTopInset: 0 }),
}))
vi.mock("@/src/components/ui/loading/PlatformActivityIndicator", () => ({
  PlatformActivityIndicator: () => null,
}))
vi.mock("@/src/components/ui/lightbox/lightboxState", () => ({
  useLightboxControls: () => ({ closeLightbox: () => false }),
}))
vi.mock("@/src/lib/dialog", () => ({ Dialog: { dismissTop: () => false } }))

const createScreen = (screenId: string) => ({ screenId, reAnimatedScrollY: { value: 0 } })

const Screen = ({ id, children }: { id: string; children: ReactNode }) => (
  <ScreenItemContext value={createScreen(id) as unknown as ScreenItemContextType}>
    {children}
  </ScreenItemContext>
)

const BackButton = () => {
  useBackHandler()
  return null
}

describe("the back button of Android", () => {
  let navigation: Navigation
  let root: Root

  const routeIds = () =>
    jotaiStore.get(navigation.__dangerous_getCtxValue().routesAtom).map(({ id }) => id)

  /** Renders the screens that are open, each with a header that says whether it has edits. */
  const render = (screens: { id: string; hasEdits: boolean }[]) =>
    act(async () => {
      root.render(
        <NavigationInstanceContext value={navigation}>
          <Screen id="root">
            <BackButton />
          </Screen>
          {screens.map(({ id, hasEdits }) => (
            <Screen key={id} id={id}>
              <InternalNavigationHeader title={id} promptBeforeLeave={hasEdits} />
            </Screen>
          ))}
        </NavigationInstanceContext>,
      )
    })

  beforeEach(() => {
    navigation = new Navigation({ routesAtom: atom<Route[]>([]) })
    navigation.pushControllerView(Object.assign(() => null, { id: "actions" }))
    root = createRoot(document.createElement("div"))
    Alert.alert.mockReset()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  it("asks before it leaves a pushed screen with unsaved changes", async () => {
    await render([{ id: "actions", hasEdits: true }])

    expect(pressHardwareBack()).toBe(true)
    expect(Alert.alert).toHaveBeenCalledTimes(1)
    expect(routeIds()).toEqual(["actions"])

    const buttons = Alert.alert.mock.calls[0]![2] as { style: string; onPress?: () => void }[]
    buttons.find(({ style }) => style === "destructive")!.onPress!()
    expect(routeIds()).toEqual([])
  })

  it("leaves at once when nothing was changed, or it was saved meanwhile", async () => {
    await render([{ id: "actions", hasEdits: true }])
    await render([{ id: "actions", hasEdits: false }])

    expect(pressHardwareBack()).toBe(true)
    expect(Alert.alert).not.toHaveBeenCalled()
    expect(routeIds()).toEqual([])
  })

  it("goes back from a screen on top without asking for the one under it", async () => {
    navigation.pushControllerView(Object.assign(() => null, { id: "edit-rule" }))
    await render([
      { id: "actions", hasEdits: true },
      { id: "edit-rule", hasEdits: false },
    ])

    pressHardwareBack()
    expect(Alert.alert).not.toHaveBeenCalled()
    expect(routeIds()).toEqual(["actions"])

    pressHardwareBack()
    expect(Alert.alert).toHaveBeenCalledTimes(1)
    expect(routeIds()).toEqual(["actions"])
  })
})
