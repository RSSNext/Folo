import { defineConfig } from "tsdown"

// The service as one file for Node, with everything it needs. The Worker is built by `cf`.
export default defineConfig({
  entry: { server: "src/node/main.ts" },
  outDir: "dist/node",
  format: ["esm"],
  platform: "node",
  target: "node24",
  dts: false,
  deps: {
    neverBundle: ["node:*"],
    alwaysBundle: ["**"],
    onlyBundle: false,
  },
})
