import { rmSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { electronApp, optimizer } from "@electron-toolkit/utils"
import { callWindowExpose } from "@follow/shared/bridge"
import { DEV, LEGACY_APP_PROTOCOL } from "@follow/shared/constants"
import { env } from "@follow/shared/env.desktop"
import { createBuildSafeHeaders } from "@follow/utils/headers"
import { IMAGE_PROXY_URL } from "@follow/utils/img-proxy"
import { parse } from "cookie-es"
import { app, BrowserWindow, net, protocol, session } from "electron"
import { join } from "pathe"

import { BUILT_IN_RENDER_ENTRY_DIR, HOTUPDATE_RENDER_ENTRY_DIR } from "~/constants/app"
import { WindowManager } from "~/manager/window"

import { isMacOS } from "../env"
import { resolveAppFile } from "../lib/app-protocol"
import { migrateAuthCookiesToNewApiDomain } from "../lib/auth-cookie-migration"
import { dedupeManagedAuthCookies } from "../lib/auth-cookies"
import { isDeepLink, openDeepLink, setDeepLinkHandler } from "../lib/deep-link"
import { handleUrlRouting } from "../lib/router"
import { updateNotificationsToken } from "../lib/user"
import { logger } from "../logger"
import { cleanupOldRender } from "../updater/hot-updater"
import { AppManager } from "./app"

const apiURL = process.env["VITE_API_URL"] || import.meta.env.VITE_API_URL
const buildSafeHeaders = createBuildSafeHeaders(env.VITE_WEB_URL, [
  IMAGE_PROXY_URL,
  env.VITE_API_URL,
  "https://readwise.io",
])

export class BootstrapManager {
  public static start() {
    AppManager.init()

    const gotTheLock = app.requestSingleInstanceLock()
    if (!gotTheLock) {
      app.quit()
      return
    }

    this.registerAppEvents()
  }

  private static registerAppEvents() {
    app.on("second-instance", (_, commandLine) => {
      const mainWindow = WindowManager.getMainWindow()
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        WindowManager.showMainWindow(mainWindow)
      }

      const url = commandLine.find(isDeepLink)
      if (url) {
        openDeepLink(url)
      }
    })

    // Registered before the app is ready: macOS sends the link that launched the app right away
    // and doesn't send it again
    app.on("open-url", (event, url) => {
      event.preventDefault()
      if (app.isReady()) {
        const mainWindow = WindowManager.getMainWindowOrCreate()
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore()
          mainWindow.focus()
        }
      }
      if (url) {
        openDeepLink(url)
      }
    })

    app.whenReady().then(async () => {
      protocol.handle("app", (request) => {
        const file = resolveAppFile(request.url, {
          directories: [BUILT_IN_RENDER_ENTRY_DIR, HOTUPDATE_RENDER_ENTRY_DIR],
        })
        if (!file) {
          logger.warn("Not one of the app's own files", { url: request.url })
          return new Response("Not found", { status: 404 })
        }
        return net.fetch(pathToFileURL(file).href)
      })

      app.on("browser-window-created", (_, window) => {
        optimizer.watchWindowShortcuts(window)
      })

      electronApp.setAppUserModelId(`re.${LEGACY_APP_PROTOCOL}`)

      session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
        details.requestHeaders = buildSafeHeaders({
          url: details.url,
          headers: details.requestHeaders,
        })

        callback({ cancel: false, requestHeaders: details.requestHeaders })
      })

      // A failed cookie cleanup must not keep the main window from opening
      try {
        await migrateAuthCookiesToNewApiDomain(session.defaultSession, {
          currentApiURL: env.VITE_API_URL,
        })
        await dedupeManagedAuthCookies({
          apiURL: env.VITE_API_URL,
          session: session.defaultSession,
        })
      } catch (error) {
        logger.error("Failed to clean up auth cookies:", error)
      }

      // Bypass CORS for PostHog analytics
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        const url = new URL(details.url)

        if (url.hostname === "us.i.posthog.com") {
          const responseHeaders = details.responseHeaders || {}

          responseHeaders["access-control-allow-origin"] = ["*"]
          responseHeaders["access-control-allow-methods"] = [
            "GET",
            "POST",
            "PUT",
            "DELETE",
            "OPTIONS",
          ]
          responseHeaders["access-control-allow-headers"] = ["*"]
          responseHeaders["access-control-allow-credentials"] = ["true"]

          callback({
            cancel: false,
            responseHeaders,
          })
        } else {
          callback({ cancel: false })
        }
      })

      WindowManager.getMainWindowOrCreate()

      // Removing old renderer bundles can be slow, or fail on Windows when a file is in use, so it
      // runs after the window opens
      cleanupOldRender().catch((error) => {
        logger.error("Failed to clean up old renderer bundles:", error)
      })

      setDeepLinkHandler((url) => {
        void this.handleOpen(url)
      })
      // Windows and Linux pass the link that launched the app as an argument
      for (const arg of process.argv) {
        if (isDeepLink(arg)) openDeepLink(arg)
      }

      if (DEV) {
        this.installDevTools()
      }
    })

    app.on("before-quit", async () => {
      const window = WindowManager.getMainWindow()
      if (!window || window.isDestroyed()) return
      WindowManager.saveMainWindowState(window)
      await session.defaultSession.cookies.flushStore()
      await cleanupOldRender()
    })

    app.on("window-all-closed", () => {
      if (!isMacOS) {
        app.quit()
      }
    })

    app.on("before-quit", () => {
      const windows = BrowserWindow.getAllWindows()
      windows.forEach((window) => window.destroy())

      if (import.meta.env.DEV) {
        const cacheDir = join(app.getPath("userData"), "Cache")
        const codeCacheDir = join(app.getPath("userData"), "Code Cache")

        rmSync(cacheDir, { recursive: true, force: true })
        rmSync(codeCacheDir, { recursive: true, force: true })
      }
    })
  }

  private static installDevTools() {
    import("electron-devtools-installer").then(
      ({ default: installExtension, REDUX_DEVTOOLS, REACT_DEVELOPER_TOOLS }) => {
        ;[
          REDUX_DEVTOOLS,
          REACT_DEVELOPER_TOOLS,
          { id: "acndjpgkpaclldomagafnognkcgjignd" },
        ].forEach((extension) => {
          installExtension(extension, {
            loadExtensionOptions: { allowFileAccess: true },
          })
            .then((extension) => console.info(`Added Extension:  ${extension.name}`))
            .catch((err) => console.info("An error occurred:", err))
        })

        session.defaultSession.getAllExtensions().forEach((e) => {
          session.defaultSession.loadExtension(e.path)
        })
      },
    )
  }

  private static async handleOpen(url: string) {
    const mainWindow = WindowManager.getMainWindow()
    if (!mainWindow) return

    const isValid = URL.canParse(url)
    if (!isValid) return
    const urlObj = new URL(url)

    if (urlObj.hostname === "auth" || urlObj.pathname === "//auth") {
      const token = urlObj.searchParams.get("token")

      if (token) {
        await callWindowExpose(mainWindow).applyOneTimeToken(token)
      } else {
        const ck = urlObj.searchParams.get("ck")
        const userId = urlObj.searchParams.get("userId")

        if (ck && apiURL) {
          const cookie = parse(atob(ck), { decode: (value) => value })
          await Promise.all(
            Object.keys(cookie).map(async (name) => {
              const value = cookie[name]!
              await mainWindow.webContents.session.cookies.set({
                url: apiURL,
                name,
                value,
                secure: true,
                httpOnly: true,
                sameSite: "no_restriction",
                expirationDate: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
              })
            }),
          )
          await dedupeManagedAuthCookies({
            apiURL,
            session: mainWindow.webContents.session,
          })

          if (userId) {
            await callWindowExpose(mainWindow).clearIfLoginOtherAccount(userId)
          }
          mainWindow.reload()

          updateNotificationsToken()
        }
      }
    } else {
      handleUrlRouting(url)
    }
  }
}
