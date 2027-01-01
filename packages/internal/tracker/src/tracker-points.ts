import type { AuthUser } from "@follow-app/client-sdk"

import { TrackerMapper } from "./enums"
import { trackManager } from "./track-manager"

export class TrackerPoints {
  // App
  identify(props: AuthUser) {
    this.manager.identify({
      id: props.id,
      name: props.name,
      email: props.email,
      image: props.image,
      handle: props.handle,
    })
    this.track(TrackerMapper.Identify, {
      id: props.id,
      name: props.name,
      email: props.email,
      image: props.image,
      handle: props.handle,
    })
  }

  appInit(props: {
    electron?: boolean
    rn?: boolean
    loading_time?: number
    using_indexed_db?: boolean
    data_hydrated_time?: number
    version?: string
  }) {
    this.track(TrackerMapper.AppInit, props)
  }

  userLogin(props: { type: "email" | "social" }) {
    this.track(TrackerMapper.UserLogin, props)
  }

  /**
   * For desktop UI only
   */
  uiRenderInit(spentTime: number) {
    this.track(TrackerMapper.UiRenderInit, { spent_time: spentTime })
  }

  navigateEntry(props: { feedId?: string; entryId?: string; timelineId?: string }) {
    this.track(TrackerMapper.NavigateEntry, props)
  }

  integration(props: { type: string; event: string }) {
    this.track(TrackerMapper.Integration, props)
  }

  switchToMasonry() {
    this.track(TrackerMapper.SwitchToMasonry)
  }

  wideMode(props: { mode: "wide" | "normal" }) {
    this.track(TrackerMapper.WideMode, props)
  }

  entryContentHeaderImageGalleryClick(props: { feedId?: string }) {
    this.track(TrackerMapper.EntryContentHeaderImageGalleryClick, props)
  }
  searchOpen() {
    this.track(TrackerMapper.SearchOpen)
  }

  quickAddFeed(props: { type: "url" | "search"; defaultView: number }) {
    this.track(TrackerMapper.QuickAddFeed, props)
  }
  playerOpenDuration(props: {
    duration: number
    status?: "playing" | "loading" | "paused"
    trigger?: "manual" | "beforeunload"
  }) {
    this.track(TrackerMapper.PlayerOpenDuration, props)
  }

  updateRestart(props: { type: "app" | "renderer" | "pwa" | "distribution" }) {
    this.track(TrackerMapper.UpdateRestart, props)
  }

  subscribeModalOpened(props: {
    feedId?: string
    listId?: string
    feedUrl?: string
    isError?: boolean
  }) {
    this.track(TrackerMapper.SubscribeModalOpened, props)
  }

  feedClaimed(props: { feedId: string }) {
    this.track(TrackerMapper.FeedClaimed, props)
  }

  dailyRewardClaimed() {
    this.track(TrackerMapper.DailyRewardClaimed)
  }

  register(props: { type: "email" | "social" }) {
    this.track(TrackerMapper.Register, props)
  }

  onBoarding(props: { step: number; done: boolean } | { stepV2: string; done: boolean }) {
    this.track(TrackerMapper.OnBoarding, props)
  }

  subscribe(props: { feedId?: string; listId?: string; view?: number }) {
    this.track(TrackerMapper.Subscribe, props)
  }

  reviewPromptEligible(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
    score?: number
  }) {
    this.track(TrackerMapper.ReviewPromptEligible, props)
  }

  reviewPromptShown(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
    score?: number
  }) {
    this.track(TrackerMapper.ReviewPromptShown, props)
  }

  reviewPromptDismissed(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
  }) {
    this.track(TrackerMapper.ReviewPromptDismissed, props)
  }

  reviewPromptPositive(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
  }) {
    this.track(TrackerMapper.ReviewPromptPositive, props)
  }

  reviewPromptNegative(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
  }) {
    this.track(TrackerMapper.ReviewPromptNegative, props)
  }

  reviewPromptFeedbackOpened(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
  }) {
    this.track(TrackerMapper.ReviewPromptFeedbackOpened, props)
  }

  reviewPromptStoreOpened(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
  }) {
    this.track(TrackerMapper.ReviewPromptStoreOpened, props)
  }

  reviewPromptNativeRequested(props: {
    source: "auto" | "manual"
    platform: string
    distribution: string
    score?: number
  }) {
    this.track(TrackerMapper.ReviewPromptNativeRequested, props)
  }

  aiChatMessageSent() {
    this.track(TrackerMapper.AIChatMessageSent)
  }

  // Payment funnel. `source` names what led there, such as a refused request's limit
  // (MAX_RSSHUB_SUBSCRIPTIONS), a banner (grace_ended) or the plan page (plan_page).

  /** A plan was pitched: the upgrade dialog of a refused request, a banner or the plan page */
  paywallView(props: { source: string; role?: string }) {
    this.track(TrackerMapper.PaywallView, props)
  }

  /** A plan's upgrade button was pressed */
  upgradeClick(props: {
    source: string
    plan: string
    interval: "month" | "year"
    trial?: boolean
  }) {
    this.track(TrackerMapper.UpgradeClick, props)
  }

  /** A checkout opened: Stripe's page, or the App Store or Google Play purchase sheet */
  checkoutStart(props: {
    source: string
    plan: string
    interval: "month" | "year"
    store: "stripe" | "apple" | "google"
  }) {
    this.track(TrackerMapper.CheckoutStart, props)
  }

  /**
   * The account's plan went up, however it was bought. `source` and `interval` are those of the
   * last checkout on this device, and missing when it was bought on another one.
   */
  purchaseSuccess(props: {
    plan: string
    previousRole?: string
    trial?: boolean
    source?: string
    interval?: "month" | "year"
  }) {
    this.track(TrackerMapper.PurchaseSuccess, props)
  }

  purchaseFail(props: { plan?: string; store: "stripe" | "apple" | "google"; reason?: string }) {
    this.track(TrackerMapper.PurchaseFail, props)
  }

  purchaseCancel(props: { plan?: string; store: "stripe" | "apple" | "google" }) {
    this.track(TrackerMapper.PurchaseCancel, props)
  }

  /** The server refused a request because of the plan (HTTP 402 with the upgrade action) */
  limitHit(props: { feature: string; code?: number; limit?: number; role?: string }) {
    this.track(TrackerMapper.LimitHit, props)
  }

  private track(code: TrackerMapper, properties?: Record<string, unknown>) {
    trackManager.getTrackFn()(code, properties)
  }

  get manager() {
    return trackManager
  }
}

export type AllTrackers = keyof TrackerPoints
