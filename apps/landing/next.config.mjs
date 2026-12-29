import { config } from 'dotenv'
import createNextIntlPlugin from 'next-intl/plugin'

process.title = 'Folo Landing (vinext)'

const env = config().parsed || {}
const isProd = process.env.NODE_ENV === 'production'

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts')

const nextConfig = {
  // Every page is written to dist/client as a file; scripts/finish-export.ts adds the rest of the site
  output: 'export',
  reactStrictMode: false,
  productionBrowserSourceMaps: true,

  reactCompiler: true,
  assetPrefix: isProd ? env.ASSETPREFIX || undefined : undefined,
  compiler: {
    // reactRemoveProperties: { properties: ['^data-id$', '^data-(\\w+)-id$'] },
  },

  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
    ],
    dangerouslyAllowSVG: true,
    contentSecurityPolicy:
      "default-src 'self'; script-src 'none'; sandbox; style-src 'unsafe-inline';",
  },
}

export default withNextIntl(nextConfig)
