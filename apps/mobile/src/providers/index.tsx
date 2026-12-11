import { ActionSheetProvider } from "@expo/react-native-action-sheet"
import { sqlite } from "@follow/database/db"
import { jotaiStore } from "@follow/utils"
import { PortalProvider } from "@gorhom/portal"
import { QueryClientProvider } from "@tanstack/react-query"
import { useDrizzleStudio } from "expo-drizzle-studio-plugin"
import { ComposeContextProvider } from "foxact/compose-context-provider"
import { Provider } from "jotai"
import { vars } from "nativewind"
import type { ReactNode } from "react"
import { useMemo } from "react"
import { View } from "react-native"
import { GestureHandlerRootView } from "react-native-gesture-handler"
import { KeyboardProvider } from "react-native-keyboard-controller"
import { SafeAreaProvider } from "react-native-safe-area-context"
import { SheetProvider } from "react-native-sheet-transitions"
import { useColorsVariants, useCurrentColorsVariants } from "react-native-uikit-colors"

import { ErrorBoundary } from "../components/common/ErrorBoundary"
import { GlobalErrorScreen } from "../components/errors/GlobalErrorScreen"
import { LightboxStateProvider } from "../components/ui/lightbox/lightboxState"
import { ImageProxyAccessSync } from "../lib/image-proxy-access"
import { getMobileBillingProvider } from "../lib/payment"
import { queryClient } from "../lib/query-client"
import { getUIKitAlphaVariables } from "../lib/uikit-colors"
import { TtsStreamProvider } from "../modules/player/TtsStreamProvider"
import { TimelineSelectorDragProgressProvider } from "../modules/screen/atoms"
import { ApiConnectionNotice } from "./ApiConnectionNotice"
import { AppleIAPProvider } from "./AppleIAPProvider"
import { FontScalingProvider } from "./FontScalingProvider"
import { GooglePlayBillingProvider } from "./GooglePlayBillingProvider"
import { MigrationProvider } from "./migration"
import { ServerConfigsLoader } from "./ServerConfigsLoader"

// Only the store this build sells through connects its billing library. Android installs from
// outside Google Play use Stripe and mount neither.
const storeBillingContexts = {
  "app-store": [<AppleIAPProvider children={null} />],
  "google-play": [<GooglePlayBillingProvider children={null} />],
  stripe: [],
}[getMobileBillingProvider()]

const contexts = [
  <MigrationProvider children={null} />,
  <Provider store={jotaiStore} />,
  <ErrorBoundary fallbackRender={GlobalErrorScreen} children={null} />,
  <KeyboardProvider children={null} />,
  <QueryClientProvider client={queryClient} />,
  ...storeBillingContexts,
  <GestureHandlerRootView />,
  <SheetProvider children={null} />,
  <ActionSheetProvider children={null} />,
  <LightboxStateProvider children={null} />,
  <TimelineSelectorDragProgressProvider children={null} />,
  <PortalProvider children={null} />,
  <SafeAreaProvider />,
  <FontScalingProvider />,
]

export const RootProviders = ({ children }: { children: ReactNode }) => {
  useDrizzleStudio(sqlite as any)

  const currentThemeColors = useCurrentColorsVariants()
  const colors = useColorsVariants()
  const alphaColors = useMemo(() => vars(getUIKitAlphaVariables(colors)), [colors])

  return (
    <View style={[flexStyle, currentThemeColors, alphaColors]}>
      {/* Learn more https://foxact.skk.moe/compose-context-provider/ */}
      <ComposeContextProvider contexts={contexts}>
        {children}
        <ServerConfigsLoader />
        <ImageProxyAccessSync />
        <ApiConnectionNotice />
        <TtsStreamProvider />
      </ComposeContextProvider>
    </View>
  )
}

const flexStyle = { flex: 1 }
