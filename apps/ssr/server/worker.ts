import { readFile } from "node:fs/promises"

import { env } from "@follow/shared/env.ssr"

import type { Env } from "../worker-entry"
import worker from "../worker-entry"

/**
 * The very code of the Worker answers here too, so that both give the same answers. It finds what
 * Cloudflare binds to a Worker in these stand-ins.
 */
export const createWorker = ({
  getWebAppPage,
  fontFile,
}: {
  getWebAppPage: () => Promise<string>
  fontFile: URL
}) => {
  const bindings: Env = {
    VITE_API_URL: env.VITE_API_URL,
    VITE_WEB_URL: env.VITE_WEB_URL,
    VITE_SENTRY_DSN: env.VITE_SENTRY_DSN ?? "",
    ASSETS: {
      // The files of the pages are answered before the Worker is asked, as they are at Cloudflare
      fetch: async (request) =>
        new URL(request.url).pathname === "/index.html"
          ? new Response(await getWebAppPage())
          : new Response(null, { status: 404 }),
    },
    FONTS_BUCKET: {
      get: async () => {
        const { buffer, byteOffset, byteLength } = await readFile(fontFile)
        return {
          arrayBuffer: async () => buffer.slice(byteOffset, byteOffset + byteLength) as ArrayBuffer,
        }
      },
    },
  }

  return async (request: Request): Promise<Response> => worker.fetch(request, bindings)
}
