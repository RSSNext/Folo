export enum TrackerMapper {
  Identify = 1000,
  UserLogin = 1001,
  UiRenderInit = 1002,
  AppInit = 1003,
  // Biz
  NavigateEntry = 2000,
  Integration = 2002,
  DailyReportModal = 2003,
  SwitchToMasonry = 2004,
  WideMode = 2005,
  EntryContentHeaderImageGalleryClick = 2006,
  SearchOpen = 2007,
  QuickAddFeed = 2008,
  PlayerOpenDuration = 2009,
  UpdateRestart = 2010,
  FeedClaimed = 2012,
  DailyRewardClaimed = 2013,
  SubscribeModalOpened = 2015,
  ReviewPromptEligible = 2016,
  ReviewPromptShown = 2017,
  ReviewPromptDismissed = 2018,
  ReviewPromptPositive = 2019,
  ReviewPromptNegative = 2020,
  ReviewPromptFeedbackOpened = 2021,
  ReviewPromptStoreOpened = 2022,
  ReviewPromptNativeRequested = 2023,

  // https://docs.google.com/spreadsheets/d/1XlUxTxiXWIQDHFYa2eoPBeuosR1t2h8VFIjXEOqmjhY/edit?gid=0#gid=0
  Register = 3000,
  OnBoarding = 3001,
  Subscribe = 3002,

  // AI
  AIChatMessageSent = 4000,

  // Payment funnel. Every session sends these, whatever the PostHog sample: there are too few
  // of them to sample (see POSTHOG_UNSAMPLED_EVENTS).
  PaywallView = 5000,
  UpgradeClick = 5001,
  CheckoutStart = 5002,
  PurchaseSuccess = 5003,
  PurchaseFail = 5004,
  PurchaseCancel = 5005,
  LimitHit = 5006,
}
