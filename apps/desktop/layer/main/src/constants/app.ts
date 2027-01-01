import { fileURLToPath } from "node:url"

import { app } from "electron"
import path from "pathe"

export const UNREAD_BACKGROUND_POLLING_INTERVAL = 1000 * 60 * 5

/** The pages that come with the app. The main process is bundled into the directory beside it. */
export const BUILT_IN_RENDER_ENTRY_DIR = path.resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../renderer",
)

/** The pages that an update brought, one directory for each version */
export const HOTUPDATE_RENDER_ENTRY_DIR = path.resolve(app.getPath("userData"), "render")

export const GITHUB_OWNER = process.env.GITHUB_OWNER || "RSSNext"
export const GITHUB_REPO = process.env.GITHUB_REPO || "follow"

// Shared with the renderer, which registers it as the login item argument
export { START_IN_TRAY_ARGS } from "@follow/shared/desktop-launch"

export const BETTER_AUTH_COOKIE_NAME_SESSION_TOKEN = "better-auth.session_token"
