import { fileURLToPath } from 'node:url'

import vinext from 'vinext'
import type { Plugin, PluginOption, RunnableDevEnvironment } from 'vite'
import { defineConfig } from 'vite'

/**
 * vinext takes a cloudflare.config.ts for the sign of a Worker and refuses to build without the
 * Cloudflare plugin. This site runs no code there: cf only uploads the exported files (see
 * cloudflare.config.ts). The check is the last thing the hook does, so nothing else is skipped.
 */
const withoutWorkerCheck = (plugin: PluginOption): PluginOption => {
  const { configResolved } = (plugin ?? {}) as Plugin
  if (typeof configResolved !== 'function') return plugin

  return {
    ...(plugin as Plugin),
    async configResolved(config) {
      try {
        await configResolved.call(this, config)
      } catch (error) {
        const { message } = error as Error
        if (!message.startsWith('[vinext] Missing @cloudflare/vite-plugin'))
          throw error
      }
    },
  }
}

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
  plugins: [
    ...vinext().map((plugin) => withoutWorkerCheck(plugin)),
    environmentRunner,
  ],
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
