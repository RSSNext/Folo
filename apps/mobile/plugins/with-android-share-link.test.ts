import { createRequire } from "node:module"

import type { ExpoConfig } from "expo/config"
import { describe, expect, it } from "vitest"

const requirePlugin = createRequire(import.meta.url)
const withAndroidShareLink = requirePlugin("./with-android-share-link.js") as ((
  config: ExpoConfig,
) => ExpoConfig) & { addShareLinkHandling: (contents: string) => string }
const { addLaunchLinkGuard } = requirePlugin("./with-android-launch-link-guard.js") as {
  addLaunchLinkGuard: (contents: string) => string
}
const { addShareLinkHandling } = withAndroidShareLink

// The onCreate of Expo's MainActivity template, after expo-splash-screen's change
const MAIN_ACTIVITY = `class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Set the theme to AppTheme BEFORE onCreate to support
    // coloring the background, status bar, and navigation bar.
    // This is required for expo-splash-screen.
    // setTheme(R.style.AppTheme);
    // @generated begin expo-splashscreen - expo prebuild (DO NOT MODIFY) sync-f3ff59a738c56c9a6119210cb55f0b613eb8b6af
    SplashScreenManager.registerOnActivity(this)
    // @generated end expo-splashscreen
    super.onCreate(null)
  }

  override fun getMainComponentName(): String = "main"
}`

const FOLLOW_CALL = "followSharedLink(intent)"

describe("addShareLinkHandling", () => {
  it("turns the first link of shared text into a folo://add link", () => {
    const contents = addShareLinkHandling(MAIN_ACTIVITY)

    expect(contents).toContain("private fun followSharedLink(intent: android.content.Intent?)")
    expect(contents).toContain("intent.action != android.content.Intent.ACTION_SEND")
    expect(contents).toContain("getCharSequenceExtra(android.content.Intent.EXTRA_TEXT)")
    expect(contents).toContain('Regex("""https?://\\S+""", RegexOption.IGNORE_CASE)')
    expect(contents).toContain("intent.action = android.content.Intent.ACTION_VIEW")
    expect(contents).toContain('android.net.Uri.parse("folo://add").buildUpon()')
    expect(contents).toContain('.appendQueryParameter("url", link)')
  })

  it("rewrites a share that launches the app before onCreate hands the intent on", () => {
    const contents = addShareLinkHandling(MAIN_ACTIVITY)
    const onCreate = contents.indexOf("override fun onCreate(")
    const call = contents.indexOf(FOLLOW_CALL, onCreate)

    expect(call).toBeGreaterThan(onCreate)
    expect(call).toBeLessThan(contents.indexOf("super.onCreate(null)"))
  })

  it("rewrites a share that reaches the running app before React Native reads it", () => {
    const contents = addShareLinkHandling(MAIN_ACTIVITY)
    const onNewIntent = contents.indexOf("override fun onNewIntent(intent: android.content.Intent)")
    const call = contents.indexOf(FOLLOW_CALL, onNewIntent)

    expect(onNewIntent).toBeGreaterThan(-1)
    expect(call).toBeGreaterThan(onNewIntent)
    expect(call).toBeLessThan(contents.indexOf("super.onNewIntent(intent)"))
  })

  it("leaves the shared link of a restore to the launch link guard, whichever plugin runs first", () => {
    for (const contents of [
      addLaunchLinkGuard(addShareLinkHandling(MAIN_ACTIVITY)),
      addShareLinkHandling(addLaunchLinkGuard(MAIN_ACTIVITY)),
    ]) {
      const call = contents.indexOf(FOLLOW_CALL, contents.indexOf("override fun onCreate("))

      expect(call).toBeGreaterThan(-1)
      expect(call).toBeLessThan(contents.indexOf("intent.data = null"))
    }
  })

  it("adds the handling once however often prebuild runs", () => {
    const once = addShareLinkHandling(MAIN_ACTIVITY)

    expect(addShareLinkHandling(once)).toBe(once)
    expect(once.split("private fun followSharedLink")).toHaveLength(2)
    expect(once.split(FOLLOW_CALL)).toHaveLength(3)
  })
})

describe("withAndroidShareLink", () => {
  it("offers Folo in the share sheet for shared text and keeps the other intent filters", () => {
    const viewFilter = {
      action: "VIEW",
      category: ["DEFAULT", "BROWSABLE"],
      data: [{ scheme: "https", host: "app.folo.is" }],
    }
    const config = withAndroidShareLink({
      name: "Folo",
      slug: "follow",
      android: { package: "is.follow", intentFilters: [viewFilter] },
    })

    expect(config.android?.package).toBe("is.follow")
    expect(config.android?.intentFilters).toEqual([
      viewFilter,
      { action: "SEND", category: ["DEFAULT"], data: [{ mimeType: "text/plain" }] },
    ])
  })
})
