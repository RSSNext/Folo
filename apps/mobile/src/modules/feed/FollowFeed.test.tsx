// @vitest-environment happy-dom

import { FeedViewType, UserRole } from "@follow/constants"
import type { SubscriptionModel } from "@follow/store/subscription/types"
import type { ReactNode } from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { FollowFeed } from "./FollowFeed"

const mocks = vi.hoisted(() => {
  // Read by the shared constants at import
  vi.stubGlobal("ELECTRON", false)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  return {
    subscription: {} as Partial<SubscriptionModel>,
    role: "free",
    edit: vi.fn(async () => {}),
    showUpgradeRequiredDialog: vi.fn(),
    back: vi.fn(),
  }
})

vi.mock("react-native", () => import("@/src/test/react-native"))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("@follow/store/feed/hooks", () => ({
  useFeedById: () => ({ id: "feed-1", type: "feed", url: "https://example.com", title: "One" }),
  useFeedByIdOrUrl: () => {},
  usePrefetchFeed: () => ({}),
  usePrefetchFeedByUrl: () => ({}),
}))
vi.mock("@follow/store/subscription/hooks", () => ({
  useSubscriptionByFeedId: () => mocks.subscription,
}))
vi.mock("@follow/store/subscription/store", () => ({
  subscriptionSyncService: { edit: mocks.edit },
}))
vi.mock("@follow/store/user/getters", () => ({ whoami: () => ({ id: "me" }) }))
vi.mock("@follow/store/user/hooks", () => ({ useUserRole: () => mocks.role }))
vi.mock("@/src/atoms/server-configs", () => ({ useIsPaymentEnabled: () => true }))
vi.mock("@/src/modules/dialogs/UpgradeRequiredDialog", () => ({
  showUpgradeRequiredDialog: mocks.showUpgradeRequiredDialog,
}))
vi.mock("@/src/lib/navigation/hooks", () => ({
  useCanDismiss: () => false,
  useNavigation: () => ({ back: mocks.back }),
}))
vi.mock("@/src/lib/navigation/ScreenOptionsContext", () => ({
  useSetModalScreenOptions: () => () => {},
}))
vi.mock("@/src/lib/navigation/biz/Destination", () => ({ destination: {} }))
vi.mock("@/src/lib/error-parser", () => ({ toastFetchError: () => {} }))
vi.mock("@/src/lib/toast", () => ({ toast: { success: () => {} } }))
vi.mock("@/src/theme/colors", () => ({ accentColor: "orange", useColor: () => "black" }))
vi.mock("@/src/modules/settings/routes/navigateToPlanScreen", () => ({}))
vi.mock("@/src/components/errors/ListErrorView", () => ({}))
vi.mock("@/src/components/layouts/header/HeaderElements", () => ({
  HeaderSubmitTextButton: ({ onPress }: { onPress: () => void }) => (
    <button type="button" data-testid="save" onClick={onPress} />
  ),
}))
vi.mock("@/src/components/layouts/views/SafeNavigationScrollView", () => ({
  NavigationBlurEffectHeaderView: ({ headerRight }: { headerRight: () => ReactNode }) =>
    headerRight(),
  SafeNavigationScrollView: ({ Header, children }: { Header: ReactNode; children: ReactNode }) => (
    <>
      {Header}
      {children}
    </>
  ),
}))
vi.mock("@/src/components/ui/form/Switch", () => ({
  FormSwitch: (props: { label: string; value?: boolean; onValueChange: (v: boolean) => void }) => (
    <button
      type="button"
      data-testid={props.label}
      onClick={() => props.onValueChange(!props.value)}
    />
  ),
}))
vi.mock("@/src/components/ui/grouped/GroupedList", async () => {
  const { Fragment } = await import("react")
  return {
    GroupedInsetListCard: ({ children }: { children: ReactNode }) => (
      <Fragment>{children}</Fragment>
    ),
  }
})
vi.mock("@/src/components/ui/datetime/RelativeDateTime", () => ({}))
vi.mock("@/src/components/ui/form/Label", () => ({ FormLabel: () => null }))
vi.mock("@/src/components/ui/form/TextField", () => ({ TextField: () => null }))
vi.mock("@/src/components/ui/loading/PlatformActivityIndicator", () => ({}))
vi.mock("@/src/components/ui/typography/Text", () => ({ Text: () => null }))
vi.mock("@/src/icons/power", () => ({}))
vi.mock("@/src/icons/safe_alert_cute_re", () => ({ SafeAlertCuteReIcon: () => null }))
vi.mock("@/src/icons/safety_certificate_cute_re", () => ({}))
vi.mock("@/src/icons/user_3_cute_re", () => ({ User3CuteReIcon: () => null }))
vi.mock("@/src/modules/discover/FeedSummary", () => ({ FeedSummary: () => null }))
vi.mock("@/src/modules/feed/FollowStateView", () => ({}))
vi.mock("@/src/modules/feed/FreePlanRefreshNote", () => ({ FreePlanRefreshNote: () => null }))
vi.mock("@/src/modules/feed/view-selector", () => ({ FeedViewSelector: () => null }))

describe("the form of a feed that is followed", () => {
  let container: HTMLElement
  let root: Root
  const press = (id: string) =>
    act(async () => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click())
  const PRIVATE = "subscription_form.private_follow"
  const HIDDEN = "subscription_form.hide_from_timeline"

  const open = async (role: UserRole, subscription: Partial<SubscriptionModel> = {}) => {
    mocks.role = role
    mocks.subscription = {
      feedId: "feed-1",
      type: "feed",
      view: FeedViewType.Articles,
      isPrivate: false,
      hideFromTimeline: null,
      category: null,
      title: null,
      ...subscription,
    }
    await act(async () => root.render(<FollowFeed id="feed-1" />))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    container = document.createElement("div")
    root = createRoot(container)
    return () => act(async () => root.unmount())
  })

  it("asks for a plan at once if that is what a private follow needs", async () => {
    await open(UserRole.Free)
    await press(PRIVATE)
    await press("save")

    expect(mocks.showUpgradeRequiredDialog).toHaveBeenCalledExactlyOnceWith({
      requirement: { feature: "PRIVATE_SUBSCRIPTION", limitValue: false, role: UserRole.Free },
    })
    // The form stays, and nothing is shown as done that the server would refuse
    expect(mocks.edit).not.toHaveBeenCalled()
    expect(mocks.back).not.toHaveBeenCalled()
  })

  it.each([
    { name: "on a plan that has it", role: UserRole.Plus, field: PRIVATE, was: {} },
    {
      name: "if it was private before the plan ended",
      role: UserRole.Free,
      field: HIDDEN,
      was: { isPrivate: true },
    },
    { name: "to hide the feed, which is free", role: UserRole.Free, field: HIDDEN, was: {} },
  ])("saves $name", async ({ role, field, was }) => {
    await open(role, was)
    await press(field)
    await press("save")

    expect(mocks.edit).toHaveBeenCalledTimes(1)
    expect(mocks.back).toHaveBeenCalledTimes(1)
    expect(mocks.showUpgradeRequiredDialog).not.toHaveBeenCalled()
  })
})
