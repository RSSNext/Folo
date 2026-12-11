import { fileURLToPath } from "node:url"

import { dirname, resolve } from "pathe"
import type { UserConfig } from "vite"
import { routeBuilderPlugin } from "vite-plugin-route-builder"

import { cleanupUnnecessaryFilesPlugin } from "../plugins/vite/cleanup"
import { createPlatformSpecificImportPlugin } from "../plugins/vite/specific-import"
import { viteRenderBaseConfig } from "./vite.render.config"

const root = resolve(fileURLToPath(dirname(import.meta.url)), "..")

const VITE_ROOT = resolve(root, "layer/renderer")

const mode = process.argv.find((arg) => arg.startsWith("--mode"))?.split("=")[1]
const isStaging = mode === "staging"

export default {
  ...viteRenderBaseConfig,

  plugins: [
    ...viteRenderBaseConfig.plugins,
    createPlatformSpecificImportPlugin("electron"),
    routeBuilderPlugin({
      // Tests next to a page are not routes; bundled as one, they crash when opened
      pagePattern: "src/pages/**/!(*.test).tsx",
      outputPath: "src/generated-routes.ts",
      enableInDev: true,
    }),
    cleanupUnnecessaryFilesPlugin([
      "og-image.png",
      "icon-512x512.png",
      "opengraph-image.png",
      "favicon.ico",
      "icon-192x192.png",
      "favicon-dev.ico",
      "apple-touch-icon-180x180.png",
      "maskable-icon-512x512.png",
      "pwa-64x64.png",
      "pwa-192x192.png",
      "pwa-512x512.png",
    ]),
  ],

  root: VITE_ROOT,
  build: {
    outDir: resolve(root, "dist/renderer"),
    // Production builds ship no source maps, neither in app.asar nor in the renderer update
    // bundle. Builds made with --mode=staging keep them for debugging.
    sourcemap: isStaging,
    target: "esnext",
    rollupOptions: {
      input: {
        main: resolve(VITE_ROOT, "index.html"),
      },
    },
    minify: !isStaging,
  },
  define: {
    ...viteRenderBaseConfig.define,
    ELECTRON: "true",
  },
} satisfies UserConfig
