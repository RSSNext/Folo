import { defineConfig } from "vitest/config"

// The tests of the Worker once more, against the service on Node
export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    setupFiles: ["src/node/__tests__/through-node.ts"],
  },
})
