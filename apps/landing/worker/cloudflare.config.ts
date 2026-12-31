import { defineConfig, triggers } from 'cf/config'

// folo.is
const zone = '115ea8e6a7865dbfc1cf4530d5f87f63'

// The Worker has no code, only the files that `pnpm run build` writes to dist/client (see
// wrangler.config.ts). Files are served without a limit, while every request that runs code counts
// towards the account's daily allowance, so please keep it without an entrypoint.
//
// It is in a folder of its own because cf and vinext both look at what is next to them. In the folder
// of the site, cf finds vinext, runs Vite again and so deletes the exported pages, and vinext finds
// this file and insists on Cloudflare's Vite plugin.
//
// All of it is done in apps/landing: `pnpm run cf:build` builds the site and this Worker and moves the
// Build Output there, from where `cf deploy --prebuilt --mode production` ships landing-vinext to
// folo.is. With `cf:build:dev` and `--mode dev` it is landing-next-dev and landing.dev.folo.is.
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
