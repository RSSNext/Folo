import { fileURLToPath } from 'node:url'

import vinext from 'vinext'
import type { Plugin, RunnableDevEnvironment } from 'vite'
import { defineConfig } from 'vite'

/**
 * For `vinext dev`: in this workspace the RSC plugin has a copy of Vite of its own, and takes the
 * environments of another copy, such as this one, for ones that cannot run code.
 */
const environmentRunner: Plugin = {
  name: 'landing:environment-runner',
  configureServer({ environments }) {
    Object.assign(globalThis, {
      __VITE_ENVIRONMENT_RUNNER_IMPORT__: (name: string, id: string) =>
        (environments[name] as RunnableDevEnvironment).runner.import(id),
    })
  },
}

export default defineConfig({
  plugins: [vinext(), environmentRunner],
  environments: {
    // For `vinext dev`: a CommonJS package behind `ai` that only Node itself can load
    ssr: { resolve: { external: ['@vercel/oidc'] } },
  },
  optimizeDeps: {
    exclude: [
      'next-intl',
      'next-intl/navigation',
      'next-intl/routing',
      'use-intl',
    ],
    include: [
      'react',
      'react-dom',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
    ],
  },
  resolve: {
    alias: {
      'next-intl/config': fileURLToPath(
        new URL('src/i18n/request.ts', import.meta.url),
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
})
