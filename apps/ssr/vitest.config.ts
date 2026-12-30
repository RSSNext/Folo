import { fileURLToPath } from "node:url"

import { defineProject } from "vitest/config"

import { astPlugin } from "../desktop/plugins/vite/ast"

const resolvePath = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineProject({
  plugins: [astPlugin],
  resolve: {
    alias: {
      "@client": resolvePath("./client"),
      "@locales": resolvePath("../../locales"),
    },
  },
  define: {
    APP_NAME: JSON.stringify("Folo"),
    ELECTRON: "false",
  },
  test: {
    environment: "node",
  },
})
