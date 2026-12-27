import { copyFileSync, cpSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

import { basename, dirname, resolve } from "pathe"
import type { TsdownPlugin } from "tsdown"
import { defineConfig } from "tsdown"

import { harfbuzzWorkerPlugin } from "./scripts/harfbuzz-worker-plugin.ts"

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const outDir = "dist/node"

/**
 * Gives the import of a `.wasm` file the meaning that it has in a Worker: the compiled module.
 * `files` says where the file of each import is, if there is one.
 */
const wasmModulePlugin = (files: Record<string, string | null>): TsdownPlugin => ({
  name: "folo-wasm-module",
  resolveId: {
    order: "pre",
    handler: (source) => (source in files ? `\0wasm:${source}` : undefined),
  },
  load(id) {
    if (!id.startsWith("\0wasm:")) return
    const file = files[id.slice("\0wasm:".length)]
    if (!file) return "export default undefined"

    const fileName = basename(file)
    this.emitFile({ type: "asset", fileName, source: readFileSync(file) })
    return `
      import { readFileSync } from "node:fs"
      export default new WebAssembly.Module(readFileSync(new URL("./${fileName}", import.meta.url)))
    `
  },
})

/**
 * The server for a container: the code of the Worker with Node around it (see server/worker.ts).
 * Everything is in dist/node, so the image needs no packages.
 */
export default defineConfig({
  entry: ["./server/index.ts"],
  outDir,

  clean: true,
  format: ["esm"],
  platform: "node",
  deps: {
    neverBundle: ["node:*"],
    alwaysBundle: ["**"],
    onlyBundle: false,
  },
  treeshake: true,
  dts: false,

  plugins: [
    wasmModulePlugin({
      // For the renderer of the Worker, whose place server/drawing-thread.ts takes
      "./resvg.wasm": null,
      "folo-resvg.wasm": require.resolve("@resvg/resvg-wasm/index_bg.wasm"),
      "folo-harfbuzz-wasm": createRequire(require.resolve("satori")).resolve("harfbuzzjs/hb.wasm"),
    }),
    harfbuzzWorkerPlugin(),
  ],

  alias: {
    "../../lib/og/render-to-image": resolve(here, "server/render-to-image.ts"),
    "../../lib/og/fetch-image": resolve(here, "server/fetch-image.ts"),
    "./load-env": "./load-env.worker",
    "@fastify/request-context": resolve(here, "src/lib/worker-request-context.ts"),
  },

  define: {
    __DEV__: JSON.stringify(false),
  },

  hooks: {
    "build:done": () => {
      cpSync("dist/dist-external", `${outDir}/dist-external`, { recursive: true })
      copyFileSync(require.resolve("kose-font"), `${outDir}/kose-font.ttf`)
    },
  },
})
