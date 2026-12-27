import { mkdtempSync, rmSync } from "node:fs"
import { request as sendHttp } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"

import { afterAll, vi } from "vitest"

import type { Env } from "../../env"
import type { Context } from "../serve"
import { createService } from "../serve"
import { openStorage } from "../storage"

// Lets the tests of the Worker run against the service as it is on Node (vitest.node.config.ts):
// every request goes over HTTP, and what a test has stored is written to files and read from them.

const directory = mkdtempSync(`${tmpdir()}/folo-ota-`)
afterAll(() => rmSync(directory, { recursive: true }))

const withFiles = async (env: Env): Promise<Env> => {
  const files = await openStorage(mkdtempSync(`${directory}/test-`))
  const { OTA_KV: kv, OTA_BUCKET: bucket } = env
  return {
    ...env,
    OTA_KV: {
      async get(key: string, type?: "json") {
        const value: unknown = await kv.get(key, type as "json")
        if (value === null) {
          await files.OTA_KV.delete(key)
        } else {
          await files.OTA_KV.put(key, typeof value === "string" ? value : JSON.stringify(value))
        }
        return files.OTA_KV.get(key, type as "json")
      },
      async put(key: string, value: string) {
        await kv.put(key, value)
        await files.OTA_KV.put(key, value)
      },
      async delete(key: string) {
        await kv.delete(key)
        await files.OTA_KV.delete(key)
      },
    } as unknown as KVNamespace,
    OTA_BUCKET: {
      async get(key: string) {
        const object = await bucket.get(key)
        if (object) {
          const headers = new Headers()
          object.writeHttpMetadata(headers)
          await files.OTA_BUCKET.put(key, await new Response(object.body).bytes(), {
            httpMetadata: { contentType: headers.get("content-type") ?? undefined },
          })
        }
        return files.OTA_BUCKET.get(key)
      },
      async put(key: string, body: Uint8Array, options?: R2PutOptions) {
        await files.OTA_BUCKET.put(key, body, options)
        return bucket.put(key, body, options)
      },
    } as unknown as R2Bucket,
  }
}

const overHttp = async (port: number, request: Request) => {
  const body = Buffer.from(await request.arrayBuffer())
  const { pathname, search } = new URL(request.url)
  const { country } = (request.cf ?? {}) as { country?: string }
  return new Promise<Response>((resolve, reject) => {
    const sent = sendHttp(
      {
        port,
        host: "127.0.0.1",
        agent: false,
        method: request.method,
        path: pathname + search,
        headers: {
          ...Object.fromEntries(request.headers),
          ...(country && { "x-folo-client-country": country }),
        },
      },
      (received) => {
        const chunks: Buffer[] = []
        received.on("data", (chunk: Buffer) => chunks.push(chunk))
        received.on("error", reject)
        received.on("end", () => {
          const headers = new Headers(received.headers as Record<string, string>)
          for (const name of ["connection", "date", "keep-alive", "transfer-encoding"]) {
            headers.delete(name)
          }
          const status = received.statusCode!
          resolve(new Response(status === 204 ? null : Buffer.concat(chunks), { status, headers }))
        })
      },
    )
    sent.on("error", reject)
    sent.end(body)
  })
}

vi.mock("../../index", async (importOriginal) => {
  const worker = await importOriginal<typeof import("../../index")>()
  return {
    ...worker,
    default: {
      ...worker.default,
      async fetch(request: Request, env: Env, context: Context) {
        const stored = await withFiles(env)
        const { server, stop } = createService({
          fetch: (received) => worker.app.fetch(received, stored, context as ExecutionContext),
          refuse: (status) => new Response(null, { status }),
          origin: new URL(request.url).origin,
          mostRequests: 1,
          mostBodyBytes: 1024,
          mostOpenBodyBytes: 1024,
          receiveMs: 5000,
          idleMs: 5000,
        })
        await new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", resolve)
        })
        try {
          return await overHttp((server.address() as AddressInfo).port, request)
        } finally {
          await stop(1000)
        }
      },
    },
  }
})
