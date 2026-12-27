import { defineConfig } from "vitest/config"

export default defineConfig({
  root: import.meta.dirname,
  // As in tsconfig.json, which leaves the JSX to Metro
  resolve: { alias: { "@": import.meta.dirname } },
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "src/**/*.spec.ts",
      "scripts/**/*.test.ts",
      "plugins/**/*.test.ts",
      "../../.github/scripts/**/*.test.ts",
    ],
  },
})
