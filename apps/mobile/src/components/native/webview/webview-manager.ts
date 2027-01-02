import type { ReaderStylePayload } from "@follow/shared/settings/reader-style"
import type { SpotlightRule } from "@follow/shared/spotlight"
import { isOnboardingEntryUrl } from "@follow/store/constants/onboarding"
import type { EntryModel } from "@follow/store/entry/types"
import { isWithinMarkdownLimits, toHtmlAsWritten } from "@follow/utils/entry-markdown"

import { SharedWebViewModule } from "./index"

type WebViewEntryPayload = EntryModel & {
  spotlightRules?: SpotlightRule[]
}

/**
 * The page takes an entry with such an address for Markdown. It belongs to the installed app, so an
 * update over the air does not reach it, and what it is not to read has to be HTML before.
 */
const withReadableContent = (entry: WebViewEntryPayload): WebViewEntryPayload => {
  const { content, url } = entry
  if (!content || !isOnboardingEntryUrl(url) || isWithinMarkdownLimits(content)) return entry
  return { ...entry, url: null, content: toHtmlAsWritten(content) }
}

/**
 * WebView JavaScript bridge manager
 * Provides a centralized way to execute JavaScript functions in the WebView
 */
export const WebViewManager = {
  /**
   * Set code highlighting themes for light and dark modes
   */
  setCodeTheme(light: string, dark: string): void {
    SharedWebViewModule.dispatch?.("setCodeTheme", JSON.stringify({ light, dark }))
  },

  /**
   * Set the current entry data in WebView
   */
  setEntry(entry?: WebViewEntryPayload | null): void {
    if (!entry) return
    const json = JSON.stringify(withReadableContent(entry))
    SharedWebViewModule.dispatch?.("setEntry", json)
  },

  /**
   * Set spotlight rules for rich content highlighting in WebView
   */
  setSpotlights(spotlights: SpotlightRule[]): void {
    SharedWebViewModule.dispatch?.("setSpotlights", JSON.stringify(spotlights))
  },

  /**
   * Set root font size for the WebView
   */
  setRootFontSize(size = 16): void {
    SharedWebViewModule.dispatch?.("setRootFontSize", JSON.stringify(size))
  },

  /**
   * Toggle media display in WebView
   */
  setNoMedia(value: boolean): void {
    SharedWebViewModule.dispatch?.("setNoMedia", JSON.stringify(value))
  },

  /**
   * Set reader render inline style preference
   */
  setReaderRenderInlineStyle(value: boolean): void {
    SharedWebViewModule.dispatch?.("setReaderRenderInlineStyle", JSON.stringify(value))
  },

  /**
   * Set reader typography (font family, line height and text color)
   */
  setReaderStyle(style: ReaderStylePayload): void {
    SharedWebViewModule.dispatch?.("setReaderStyle", JSON.stringify(style))
  },

  /**
   * Execute custom JavaScript code in WebView
   */
  executeScript(script: string): void {
    SharedWebViewModule.dispatch?.("executeScript", JSON.stringify(script))
  },

  /**
   * Load a URL in the WebView
   */
  loadUrl(url: string): void {
    SharedWebViewModule.load(url)
  },
}
