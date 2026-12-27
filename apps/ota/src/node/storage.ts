import { createHash, randomUUID } from "node:crypto"
import type { FileHandle } from "node:fs/promises"
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises"

import type { Env } from "../env"

// What the service uses of Workers KV and R2, as files in one directory:
//
//   kv/<key>              the value, under the key as encodeURIComponent writes it
//   objects/<hash>.json   what is known of an object, under the hash of its key
//   blobs/<hash>          the bytes of all objects with this content
//
// A file is there as a whole or not at all: it is written under another name, brought to the disk and
// then renamed. An object is known only after its bytes are there. So the process may end at any time,
// and what the service stored first is there when it finds what it stored later.

const UNFINISHED = ".unfinished-"
const CHUNK_BYTES = 64 * 1024

interface ObjectRecord {
  key: string
  sha256: string
  size: number
  contentType?: string
  cacheControl?: string
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

const isError = (error: unknown, ...codes: string[]) =>
  codes.includes((error as NodeJS.ErrnoException | null)?.code ?? "")

const bringToDisk = async (path: string, flags: string, write?: (file: FileHandle) => unknown) => {
  const file = await open(path, flags)
  try {
    await write?.(file)
    await file.sync()
  } finally {
    await file.close()
  }
}

const writeWhole = async (directory: string, name: string, data: string | Uint8Array) => {
  const unfinished = `${directory}/${UNFINISHED}${randomUUID()}`
  try {
    await bringToDisk(unfinished, "wx", (file) => file.writeFile(data))
    await rename(unfinished, `${directory}/${name}`)
  } catch (error) {
    await rm(unfinished, { force: true })
    throw error
  }
  await bringToDisk(directory, "r")
}

const readWhole = async (path: string) => {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    // Nothing is stored under a key that is too long for the name of a file.
    if (isError(error, "ENOENT", "ENAMETOOLONG")) {
      return null
    }
    throw error
  }
}

/** The bytes of a file, which is opened when the first of them are asked for. */
const streamFile = (path: string) => {
  let file: FileHandle | undefined
  let isCancelled = false
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        file ??= await open(path)
        if (isCancelled) {
          await file.close()
          return
        }
        const { buffer, bytesRead } = await file.read(new Uint8Array(CHUNK_BYTES))
        if (bytesRead > 0) {
          controller.enqueue(buffer.subarray(0, bytesRead))
        } else {
          await file.close()
          controller.close()
        }
      },
      async cancel() {
        isCancelled = true
        await file?.close()
      },
    },
    { highWaterMark: 0 },
  )
}

const createKv = (directory: string) => {
  const fileOf = (key: string) => `${directory}/${encodeURIComponent(key)}`
  return {
    async get(key: string, type?: "text" | "json") {
      const value = await readWhole(fileOf(key))
      return value !== null && type === "json" ? (JSON.parse(value) as unknown) : value
    },
    put: (key: string, value: string) => writeWhole(directory, encodeURIComponent(key), value),
    async delete(key: string) {
      await rm(fileOf(key), { force: true })
      await bringToDisk(directory, "r")
    },
  }
}

const createBucket = (objects: string, blobs: string) => ({
  async get(key: string) {
    const text = await readWhole(`${objects}/${sha256(key)}.json`)
    if (text === null) {
      return null
    }
    const record = JSON.parse(text) as ObjectRecord
    return {
      key,
      size: record.size,
      body: streamFile(`${blobs}/${record.sha256}`),
      writeHttpMetadata(headers: Headers) {
        if (record.contentType) {
          headers.set("content-type", record.contentType)
        }
        if (record.cacheControl) {
          headers.set("cache-control", record.cacheControl)
        }
        // The platform of Workers knows the length of what comes from a bucket, and says it.
        headers.set("content-length", String(record.size))
      },
    }
  },
  async put(
    key: string,
    body: Uint8Array,
    options?: { httpMetadata?: Pick<ObjectRecord, "contentType" | "cacheControl"> },
  ) {
    const { contentType, cacheControl } = options?.httpMetadata ?? {}
    const record: ObjectRecord = {
      key,
      sha256: sha256(body),
      size: body.byteLength,
      contentType,
      cacheControl,
    }
    await writeWhole(blobs, record.sha256, body)
    await writeWhole(objects, `${sha256(key)}.json`, JSON.stringify(record))
  },
})

/** Opens the storage in a directory, which is made if it is not there. */
export const openStorage = async (directory: string) => {
  const [kv, objects, blobs] = ["kv", "objects", "blobs"].map((name) => `${directory}/${name}`) as [
    string,
    string,
    string,
  ]
  for (const path of [kv, objects, blobs]) {
    await mkdir(path, { recursive: true })
    // What was being written when the process ended
    for (const name of await readdir(path)) {
      if (name.startsWith(UNFINISHED)) {
        await rm(`${path}/${name}`, { force: true })
      }
    }
  }
  return {
    OTA_KV: createKv(kv),
    OTA_BUCKET: createBucket(objects, blobs),
  } as unknown as Pick<Env, "OTA_KV" | "OTA_BUCKET">
}
