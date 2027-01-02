import { Worker } from "node:worker_threads"

import type { renderToImage as renderInWorker } from "../src/lib/og/render-to-image.worker"
import { createDrawing } from "./drawing"

const draw = createDrawing({
  start: () => new Worker(new URL("index.mjs", import.meta.url), { argv: ["drawing"] }),
  timeLimit: 10_000,
})

/**
 * Both take a lot of memory. They are loaded with the first picture, so not in the process that only
 * makes pages, and once for all pictures that are asked for at the same time.
 */
const load = async () => {
  const [{ default: satori }, { getFonts }] = await Promise.all([
    import("satori"),
    import("../src/lib/og/fonts.worker"),
  ])
  return { satori, fonts: await getFonts() }
}
let loading: ReturnType<typeof load> | undefined

/** Makes the same pictures as the Worker, byte for byte, but draws them in a thread. */
export const renderToImage: typeof renderInWorker = async (node, options) => {
  loading ??= load().catch((error) => {
    loading = undefined
    throw error
  })
  const { satori, fonts } = await loading
  const svg = await satori(node, { ...options, fonts })

  return { image: await draw(new TextEncoder().encode(svg)), contentType: "image/png" }
}
