import { listPackage } from "@electron/asar"
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses"
import { dirname, join } from "pathe"

// A fuse wire stores each fuse as one character, "1" when the fuse is enabled
const FUSE_ENABLED = 0x31

/**
 * The path that a packaged build is checked at: the .app bundle on macOS, the executable on
 * Windows and Linux. Electron keeps its fuses there.
 */
export const getPackagedAppPath = ({
  outputPath,
  platform,
  name,
}: {
  outputPath: string
  platform: string
  name: string
}) => {
  if (platform === "darwin" || platform === "mas") {
    return join(outputPath, `${name}.app`)
  }
  return join(outputPath, platform === "win32" ? `${name}.exe` : name)
}

const getAsarPath = (appPath: string) =>
  appPath.endsWith(".app")
    ? join(appPath, "Contents/Resources/app.asar")
    : join(dirname(appPath), "resources/app.asar")

/**
 * Lists what a packaged build gets wrong: cookie encryption must be on, and app.asar must not
 * contain source maps unless they are allowed.
 */
export const checkPackagedApp = async ({
  appPath,
  allowSourceMaps = false,
}: {
  appPath: string
  allowSourceMaps?: boolean
}) => {
  const problems: string[] = []

  const fuses = await getCurrentFuseWire(appPath)
  if (fuses[FuseV1Options.EnableCookieEncryption] !== FUSE_ENABLED) {
    problems.push("Cookie encryption is off: the EnableCookieEncryption fuse is not enabled")
  }

  if (!allowSourceMaps) {
    const sourceMaps = listPackage(getAsarPath(appPath), { isPack: false }).filter((file) =>
      file.endsWith(".map"),
    )
    if (sourceMaps.length > 0) {
      problems.push(`app.asar contains ${sourceMaps.length} source maps, such as ${sourceMaps[0]}`)
    }
  }

  return problems
}
