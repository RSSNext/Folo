import crypto from "node:crypto"
import fs, { readdirSync } from "node:fs"
import { cp, readdir, rm } from "node:fs/promises"

import { FuseV1Options, FuseVersion } from "@electron/fuses"
import { MakerDeb } from "@electron-forge/maker-deb"
import { MakerDMG } from "@electron-forge/maker-dmg"
import { MakerPKG } from "@electron-forge/maker-pkg"
import { MakerSquirrel } from "@electron-forge/maker-squirrel"
import { MakerZIP } from "@electron-forge/maker-zip"
import { FusesPlugin } from "@electron-forge/plugin-fuses"
import type { ForgeConfig } from "@electron-forge/shared-types"
import MakerAppImage from "@pengx17/electron-forge-maker-appimage"
import setLanguages from "electron-packager-languages"
import yaml from "js-yaml"
import path, { resolve } from "pathe"
import { rimraf, rimrafSync } from "rimraf"

import { checkPackagedApp, getPackagedAppPath } from "./scripts/check-package.impl"

const ResolvedMakerAppImage: typeof MakerAppImage = (MakerAppImage as any).default || MakerAppImage
const platform = process.argv.find((arg) => arg.startsWith("--platform"))?.split("=")[1]
const mode = process.argv.find((arg) => arg.startsWith("--mode"))?.split("=")[1]
const isMicrosoftStore =
  process.argv.find((arg) => arg.startsWith("--ms"))?.split("=")[1] === "true"

const isStaging = mode === "staging"

const artifactRegex = /.*\.(?:exe|dmg|AppImage|zip|deb)$/
const platformNamesMap = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
}
const ymlMapsMap = {
  darwin: "latest-mac.yml",
  linux: "latest-linux.yml",
  win32: "latest.yml",
}

// Keep external runtime modules and their production dependency trees in app.asar.
// Scoped packages are copied as a whole because cleanSources operates on top-level entries.
const keepModules = new Set([
  "@asamuzakjp",
  "@bramus",
  "@csstools",
  "@exodus",
  "bidi-js",
  "css-tree",
  "data-urls",
  "decimal.js",
  "entities",
  "font-list",
  "html-encoding-sniffer",
  "is-potential-custom-element-name",
  "jsdom",
  "lru-cache",
  "mdn-data",
  "parse5",
  "punycode",
  "require-from-string",
  "saxes",
  "source-map-js",
  "tldts",
  "tldts-core",
  "tough-cookie",
  "tr46",
  "undici",
  "vscode-languagedetection",
  "w3c-xmlserializer",
  "webidl-conversions",
  "whatwg-mimetype",
  "whatwg-url",
  "xml-name-validator",
  "xmlchars",
])
const keepLanguages = new Set(["en", "en_GB", "en-US", "en_US"])

// remove folders & files not to be included in the app
async function cleanSources(buildPath, _electronVersion, platform, _arch, callback) {
  // folders & files to be included in the app
  const appItems = new Set(["dist", "node_modules", "package.json", "resources"])

  if (platform === "darwin" || platform === "mas") {
    const frameworkResourcePath = resolve(
      buildPath,
      "../../Frameworks/Electron Framework.framework/Versions/A/Resources",
    )

    for (const file of readdirSync(frameworkResourcePath)) {
      if (file.endsWith(".lproj") && !keepLanguages.has(file.split(".")[0]!)) {
        rimrafSync(resolve(frameworkResourcePath, file))
      }
    }
  }

  // Keep only node_modules to be included in the app

  await Promise.all([
    ...(await readdir(buildPath).then((items) =>
      items.filter((item) => !appItems.has(item)).map((item) => rimraf(path.join(buildPath, item))),
    )),
    ...(await readdir(path.join(buildPath, "node_modules")).then((items) =>
      items
        .filter((item) => !keepModules.has(item))
        .map((item) => rimraf(path.join(buildPath, "node_modules", item))),
    )),
  ])

  // copy needed node_modules to be included in the app
  await Promise.all(
    Array.from(keepModules.values()).map((item) => {
      // Check is exist
      if (fs.existsSync(path.join(buildPath, "node_modules", item))) {
        // eslint-disable-next-line array-callback-return
        return
      }
      return cp(
        path.join(process.cwd(), "../../node_modules", item),
        path.join(buildPath, "node_modules", item),
        {
          recursive: true,
        },
      )
    }),
  )

  // Source maps are not used at runtime, so production builds leave them out of the app, also
  // the ones that come with the copied node_modules
  if (!isStaging) {
    await removeSourceMaps(buildPath)
  }

  callback()
}

async function removeSourceMaps(dir: string) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".map"))
      .map((entry) => rm(path.join(entry.parentPath, entry.name))),
  )
}

const noopAfterCopy = (_buildPath, _electronVersion, _platform, _arch, callback) => callback()

const keepModulePattern = [...keepModules]
  .map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|")
const ignorePattern = new RegExp(`^/node_modules/(?!(?:${keepModulePattern})(?:/|$))`)

const config: ForgeConfig = {
  packagerConfig: {
    name: isStaging ? "Folo Staging" : "Folo",
    appCategoryType: "public.app-category.news",
    buildVersion: process.env.BUILD_VERSION || undefined,
    appBundleId: "is.follow",
    icon: isStaging ? "resources/icon-staging" : "resources/icon",
    extraResource: ["./resources/app-update.yml"],
    protocols: [
      {
        name: "Folo",
        schemes: ["follow"],
      },
      {
        name: "Folo",
        schemes: ["folo"],
      },
    ],

    afterCopy: [
      cleanSources,
      process.platform !== "win32" ? noopAfterCopy : setLanguages([...keepLanguages.values()]),
    ],
    asar: true,
    ignore: [ignorePattern],

    prune: false,
    extendInfo: {
      ITSAppUsesNonExemptEncryption: false,
    },
    osxSign: {
      optionsForFile:
        platform === "mas"
          ? (filePath) => {
              const entitlements = filePath.includes(".app/")
                ? "build/entitlements.mas.child.plist"
                : "build/entitlements.mas.plist"
              return {
                hardenedRuntime: false,
                entitlements,
              }
            }
          : () => ({
              entitlements: "build/entitlements.mac.plist",
            }),
      keychain: process.env.OSX_SIGN_KEYCHAIN_PATH,
      identity: process.env.OSX_SIGN_IDENTITY,
      provisioningProfile: process.env.OSX_SIGN_PROVISIONING_PROFILE_PATH,
    },
    ...(process.env.APPLE_ID &&
      process.env.APPLE_PASSWORD &&
      process.env.APPLE_TEAM_ID && {
        osxNotarize: {
          appleId: process.env.APPLE_ID!,
          appleIdPassword: process.env.APPLE_PASSWORD!,
          teamId: process.env.APPLE_TEAM_ID!,
        },
      }),
  },
  rebuildConfig: {},
  makers: [
    new MakerZIP({}, ["darwin"]),
    new MakerDMG(
      {
        overwrite: true,
        background: "static/dmg-background.png",
        icon: "static/dmg-icon.icns",
        iconSize: 160,
        additionalDMGOptions: {
          window: {
            size: {
              width: 660,
              height: 400,
            },
          },
        },
        contents: (opts) => [
          {
            x: 180,
            y: 170,
            type: "file",
            path: (opts as any).appPath,
          },
          {
            x: 480,
            y: 170,
            type: "link",
            path: "/Applications",
          },
        ],
      },
      ["darwin", "mas"],
    ),
    new ResolvedMakerAppImage({
      config: {
        icons: [
          {
            file: isStaging ? "resources/icon-staging.png" : "resources/icon.png",
            size: 256,
          },
        ],
      },
    }),
    new MakerDeb(
      {
        options: {
          name: isStaging ? "folo-staging" : "folo",
          productName: isStaging ? "Folo Staging" : "Folo",
          // must match the executable emitted by electron-packager (packagerConfig.name)
          bin: isStaging ? "Folo Staging" : "Folo",
          genericName: "RSS Reader",
          description: "Follow everything in one place",
          maintainer: "Folo Team",
          homepage: "https://github.com/RSSNext/Folo",
          categories: ["Network", "News"],
          section: "web",
          icon: isStaging ? "resources/icon-staging.png" : "resources/icon.png",
          mimeType: ["x-scheme-handler/folo", "x-scheme-handler/follow"],
        },
      },
      ["linux"],
    ),
    new MakerPKG(
      {
        name: "Folo",
        keychain: process.env.KEYCHAIN_PATH,
      },
      ["mas"],
    ),
    // Only include AppX maker for Microsoft Store builds
    ...(isMicrosoftStore
      ? [
          {
            name: "@electron-forge/maker-appx",
            platforms: ["win32"],
            config: {
              publisher: "CN=7CBBEB6A-9B0E-4387-BAE3-576D0ACA279E",
              packageDisplayName: "Folo - Follow everything in one place",
              devCert: "build/dev.pfx",
              assets: "static/appx",
              manifest: "build/appxmanifest.xml",
              publisherDisplayName: "Natural Selection Labs",
              identityName: "NaturalSelectionLabs.Follow-Yourfavoritesinoneinbo",
              packageBackgroundColor: "#FF5C00",
              protocol: "folo",
            },
          },
        ]
      : [
          new MakerSquirrel({
            name: "Folo",
            setupIcon: isStaging ? "resources/icon-staging.ico" : "resources/icon.ico",
            iconUrl: "https://app.folo.is/favicon.ico",
          }),
        ]),
  ],
  plugins: [
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      // Encrypts the cookie store, which holds the session token, with a key kept by the OS
      // (Keychain on macOS, DPAPI on Windows, the secret service on Linux). Cookies written before
      // stay readable and are encrypted when next written. Never turn this off again: a build
      // without it can't read the encrypted cookies, which signs every user out.
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
  publishers: [
    {
      name: "@electron-forge/publisher-github",
      config: {
        repository: {
          owner: "RSSNext",
          name: "follow",
        },
        draft: true,
      },
    },
  ],
  hooks: {
    // Fails the build if a package has cookie encryption off, or ships source maps in production
    postPackage: async (config, { platform, outputPaths }) => {
      for (const outputPath of outputPaths) {
        const problems = await checkPackagedApp({
          appPath: getPackagedAppPath({ outputPath, platform, name: config.packagerConfig.name! }),
          allowSourceMaps: isStaging,
        })
        if (problems.length > 0) {
          throw new Error(`The package in ${outputPath} failed its checks:\n${problems.join("\n")}`)
        }
      }
    },
    postMake: async (_config, makeResults) => {
      const yml: {
        version?: string
        files: {
          url: string
          sha512: string
          size: number
        }[]
        releaseDate?: string
      } = {
        version: makeResults[0]?.packageJSON?.version,
        files: [],
      }
      let basePath = ""
      makeResults = makeResults.map((result) => {
        result.artifacts = result.artifacts
          .map((artifact) => {
            if (artifactRegex.test(artifact)) {
              if (!basePath) {
                basePath = path.dirname(artifact)
              }
              const newArtifact = `${path.dirname(artifact)}/${
                result.packageJSON.productName
              }-${result.packageJSON.version}-${
                platformNamesMap[result.platform]
              }-${result.arch}${path.extname(artifact)}`
              fs.renameSync(artifact, newArtifact)

              try {
                // .deb is a distro package, not an electron-updater feed entry
                if (path.extname(newArtifact) !== ".deb") {
                  const fileData = fs.readFileSync(newArtifact)
                  const hash = crypto.createHash("sha512").update(fileData).digest("base64")
                  const { size } = fs.statSync(newArtifact)

                  yml.files.push({
                    url: path.basename(newArtifact),
                    sha512: hash,
                    size,
                  })
                }
              } catch {
                console.error(`Failed to hash ${newArtifact}`)
              }
              return newArtifact
            } else if (!artifact.endsWith(".tmp")) {
              return artifact
            } else {
              return null
            }
          })
          .filter((artifact) => artifact !== null)
        return result
      })
      yml.releaseDate = new Date().toISOString()

      if (makeResults[0]?.platform && ymlMapsMap[makeResults[0].platform] && basePath) {
        // Both Windows builds go to one release, so the Arm64 file must not replace latest.yml
        const isWindowsArm64 =
          makeResults[0].platform === "win32" && makeResults[0].arch === "arm64"
        const ymlPath = path.join(
          basePath,
          isWindowsArm64 ? "latest-arm64.yml" : ymlMapsMap[makeResults[0].platform],
        )

        const ymlStr = yaml.dump(yml, {
          lineWidth: -1,
        })
        fs.writeFileSync(ymlPath, ymlStr)

        makeResults.push({
          artifacts: [ymlPath],
          platform: makeResults[0]!.platform,
          arch: makeResults[0]!.arch,
          packageJSON: makeResults[0]!.packageJSON,
        })
      }

      return makeResults
    },
  },
}

export default config
