import { parentPort } from "node:worker_threads"

import { initWasm, Resvg } from "@resvg/resvg-wasm"
// The compiled module, see tsdown.server.config.ts
import resvgWasm from "folo-resvg.wasm"

await initWasm(resvgWasm)

parentPort!.on("message", (svg: Uint8Array) => {
  const resvg = new Resvg(svg)
  const picture = resvg.render()
  const png = picture.asPng() as Uint8Array<ArrayBuffer>
  picture.free()
  resvg.free()

  parentPort!.postMessage(png, [png.buffer])
})
