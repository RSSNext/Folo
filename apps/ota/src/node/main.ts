import { mkdirSync } from "node:fs"

import type { Env } from "../env"
import { app } from "../index"
import { createExpoSignatureHeader } from "../lib/code-signing"
import { KV_KEYS } from "../lib/constants"
import { syncGitHubReleases, syncStoreVersions } from "../lib/sync"
import { logAsJson, logStrayErrors } from "./log"
import { startSchedule } from "./schedule"
import { createService } from "./serve"
import { openStorage } from "./storage"

// The service on Node instead of Workers: files instead of KV and R2, and a clock of its own instead
// of a cron trigger. Everything it stores comes from GitHub and the app stores, so it begins with an
// empty directory and gets the rest by itself. README.md has the settings.

const MINUTE = 60_000
const SYNC_EVERY_MS = 5 * MINUTE
/** A Worker ends after 15 minutes at the latest, with all its requests. Here nothing else would end one. */
const LONGEST_FETCH_MS = 10 * MINUTE
/** What is left of the 10 seconds between SIGTERM and SIGKILL goes to ending what was cut off. */
const GRACE_MS = 7000
/** So often the first synchronisation is tried before a release that fails is done without. */
const PATIENCE = 3

logAsJson()
logStrayErrors()

const readSettings = () => {
  const required = ["GITHUB_TOKEN", "OTA_SYNC_TOKEN", "OTA_CODE_SIGNING_PRIVATE_KEY"] as const
  const missing = required.filter((name) => !process.env[name]?.trim())
  if (missing.length > 0) {
    throw new Error(`The service does not start without ${missing.join(", ")}`)
  }
  const [GITHUB_TOKEN, OTA_SYNC_TOKEN, privateKey] = required.map((name) =>
    process.env[name]!.trim(),
  ) as [string, string, string]
  return {
    port: Number(process.env.PORT) || 3000,
    directory: process.env.DATA_DIR || "/data",
    origin: new URL(process.env.PUBLIC_ORIGIN || "https://ota.folo.is").origin,
    env: {
      GITHUB_OWNER: process.env.GITHUB_OWNER || "RSSNext",
      GITHUB_REPO: process.env.GITHUB_REPO || "Folo",
      GITHUB_TOKEN,
      OTA_SYNC_TOKEN,
      OTA_SYNC_TOKEN_HEADER: process.env.OTA_SYNC_TOKEN_HEADER || "x-ota-sync-token",
      // A file of settings has one line for each, so the line breaks of the key may be written as \n.
      OTA_CODE_SIGNING_PRIVATE_KEY: privateKey.replaceAll(String.raw`\n`, "\n"),
    },
  }
}

/** Without this, a key that cannot sign would be noticed only by the apps that ask for an update. */
const checkSigningKey = async (privateKeyPem: string) => {
  try {
    await createExpoSignatureHeader({
      manifestBody: "",
      expectSignatureHeader: "sig",
      privateKeyPem,
    })
  } catch {
    throw new Error(
      "The service does not start: OTA_CODE_SIGNING_PRIVATE_KEY is no PEM-encoded PKCS#8 private key of RSA",
    )
  }
}

const start = async () => {
  const settings = readSettings()
  await checkSigningKey(settings.env.OTA_CODE_SIGNING_PRIVATE_KEY)
  mkdirSync(settings.directory, { recursive: true })
  const env: Env = { ...settings.env, ...(await openStorage(settings.directory)) }

  const { fetch } = globalThis
  globalThis.fetch = (input, init) => {
    const limit = AbortSignal.timeout(LONGEST_FETCH_MS)
    return fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit,
    })
  }

  // Without its releases the service would tell everybody that there is no update.
  let isFilled = (await env.OTA_KV.get(KV_KEYS.syncLastSuccessAt)) !== null
  let attempts = 0
  const schedule = startSchedule({
    everyMs: SYNC_EVERY_MS,
    async readLastRun() {
      const times = await Promise.all(
        [KV_KEYS.syncLastSuccessAt, KV_KEYS.storeVersionSyncLastSuccessAt].map((key) =>
          env.OTA_KV.get(key),
        ),
      )
      return new Date(Math.min(...times.map((time) => Date.parse(time ?? ""))))
    },
    async run() {
      attempts += 1
      const [releases, stores] = await Promise.allSettled([
        syncGitHubReleases(env),
        syncStoreVersions(env),
      ])
      if (!isFilled) {
        // An AggregateError names the releases that failed. All others are there.
        isFilled =
          releases.status === "fulfilled" ||
          (attempts >= PATIENCE && releases.reason instanceof AggregateError)
        if (isFilled) {
          console.info("The releases are there, and requests are answered from now on")
        }
      }
      for (const result of [releases, stores]) {
        if (result.status === "rejected") {
          throw result.reason
        }
      }
    },
    retryMs: () => (isFilled ? SYNC_EVERY_MS : MINUTE / 2),
  })

  const service = createService({
    fetch: (request, context) => app.fetch(request, env, context as ExecutionContext),
    health: () =>
      isFilled
        ? Response.json({ ok: true })
        : Response.json({ ok: false, error: "The releases are not there yet" }, { status: 503 }),
    whyNotReady: () => (isFilled ? undefined : "The releases are not there yet"),
    refuse: (status, message) =>
      Response.json(
        { error: message },
        { status, headers: status === 503 ? { "retry-after": "30" } : {} },
      ),
    origin: settings.origin,
    mostRequests: 256,
    mostBodyBytes: 64 * 1024,
    mostOpenBodyBytes: 4 * 1024 * 1024,
    receiveMs: 30_000,
    idleMs: 5 * MINUTE,
  })
  service.server.listen(settings.port, () =>
    console.info(`Listening on port ${settings.port} for ${settings.origin}`),
  )

  const stop = (signal: string) => {
    console.info(`Stopping on ${signal}`)
    void Promise.all([service.stop(GRACE_MS), schedule.stop()]).then(() => process.exit(0))
    // A synchronisation goes on where it was when the service starts again.
    setTimeout(() => process.exit(0), GRACE_MS + 1500)
  }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
}

start().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
