import { defineConfig, triggers } from 'cf/config'

// folo.is
const zone = '115ea8e6a7865dbfc1cf4530d5f87f63'

// Build with `pnpm run cf:build:dev` and deploy with `cf deploy --prebuilt --mode dev` to ship
// landing-next-dev to landing.dev.folo.is. `cf:build` ships landing-vinext to folo.is.
//
// The Worker has no code, only the files that `pnpm run build` writes to dist/client (see
// wrangler.config.ts). Files are served without a limit, while every request that runs code counts
// towards the account's daily allowance, so please keep it without an entrypoint.
export default defineConfig(({ mode }) => {
  const isDev = mode === 'dev'

  return {
    accountId: '1f1d1678a2413a54c944b3081bab5c84',
    worker: {
      name: isDev ? 'landing-next-dev' : 'landing-vinext',
      compatibilityDate: '2026-02-01',
      observability: {
        logs: {
          enabled: true,
          invocationLogs: true,
        },
        traces: {
          enabled: true,
        },
      },
      assets: {
        // `/download` is download.html, and `/download/` is sent to `/download`
        htmlHandling: 'auto-trailing-slash',
        // 404.html
        notFoundHandling: '404-page',
      },
      triggers: [
        triggers.fetch({
          pattern: isDev ? 'landing.dev.folo.is/*' : 'folo.is/*',
          zone,
        }),
      ],
    },
  }
})
