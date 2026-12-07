const { withMainActivity } = require("expo/config-plugins")

const { mergeContents } = require("./merge-contents")

// Browsers share a page, a feed included, as text: its link, alone or after the page title. Folo
// takes shared text and opens the follow form for the first link in it, as a folo://add link
// would, so React Native's links and the handler in JS take it from there.
const SHARE_INTENT_FILTER = {
  action: "SEND",
  category: ["DEFAULT"],
  data: [{ mimeType: "text/plain" }],
}

const FOLLOW_SHARED_LINK = `  /** Turns shared text into the follow link of its first link, before React Native reads the intent */
  private fun followSharedLink(intent: android.content.Intent?) {
    if (intent == null || intent.action != android.content.Intent.ACTION_SEND) return
    val text = intent.getCharSequenceExtra(android.content.Intent.EXTRA_TEXT)?.toString() ?: return
    val link = Regex("""https?://\\S+""", RegexOption.IGNORE_CASE).find(text)?.value ?: return
    intent.action = android.content.Intent.ACTION_VIEW
    intent.data = android.net.Uri.parse("folo://add").buildUpon()
      .appendQueryParameter("url", link)
      .build()
  }

  override fun onNewIntent(intent: android.content.Intent) {
    followSharedLink(intent)
    super.onNewIntent(intent)
  }`

// First in onCreate, so a restore's guard further down drops the link as it drops any other
const FOLLOW_LAUNCH_SHARED_LINK = `    followSharedLink(intent)`

/** Adds the share handling to `MainActivity`: a share that launches the app, and one that reaches it running */
const addShareLinkHandling = (contents) => {
  const withHandler = mergeContents({
    src: contents,
    anchor: /class MainActivity\b/,
    newSrc: FOLLOW_SHARED_LINK,
    tag: "folo-share-link-handler",
    comment: "  //",
  }).contents

  return mergeContents({
    src: withHandler,
    anchor: /override fun onCreate\(/,
    newSrc: FOLLOW_LAUNCH_SHARED_LINK,
    tag: "folo-share-link-launch",
    comment: "    //",
  }).contents
}

const withAndroidShareLink = (config) => {
  config.android = {
    ...config.android,
    intentFilters: [...(config.android?.intentFilters ?? []), SHARE_INTENT_FILTER],
  }

  return withMainActivity(config, (config) => {
    if (config.modResults.language !== "kt") {
      throw new Error("withAndroidShareLink expects a Kotlin MainActivity")
    }
    config.modResults.contents = addShareLinkHandling(config.modResults.contents)
    return config
  })
}

module.exports = withAndroidShareLink
module.exports.addShareLinkHandling = addShareLinkHandling
