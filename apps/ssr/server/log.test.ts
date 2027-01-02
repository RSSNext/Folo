import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { NotFoundError } from "../src/lib/not-found"
import { logUncaughtErrors, sendConsoleToLog } from "./log"

describe("sendConsoleToLog", () => {
  const original = { ...console }
  let lines: string[]

  beforeEach(() => {
    lines = []
    vi.spyOn(process.stdout, "write").mockImplementation((line) => lines.push(String(line)) > 0)
    sendConsoleToLog()
  })
  afterEach(() => {
    Object.assign(console, original)
    vi.restoreAllMocks()
  })

  it("writes one line of JSON, whatever is in it", () => {
    console.warn("Two\nlines", 3)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^[^\n]+\n$/)
    expect(JSON.parse(lines[0]!)).toEqual({
      time: expect.any(String),
      level: "WARN",
      msg: "Two\nlines 3",
    })
  })

  it("does not write the session that an error of the API client carries", () => {
    const error = Object.assign(new Error("Unauthorized", { cause: new Error("closed") }), {
      options: { headers: { Cookie: "session=s3cret" } },
      response: { headers: { "set-cookie": "session=s3cret" } },
    })
    console.error("inject meta error", error)
    console.error({ headers: { Cookie: "session=s3cret" } })

    expect(lines.join("")).not.toContain("s3cret")
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "ERROR",
      msg: "inject meta error",
      error: "Error: Unauthorized",
      cause: "Error: closed",
      stack: expect.stringContaining("log.test.ts"),
    })
  })

  it("does not take a missing page for a fault", () => {
    console.error("inject meta error", new NotFoundError("Feed not found"))
    expect(lines).toEqual([])
  })
})

describe("logUncaughtErrors", () => {
  it("ends the process, but does not write the session that the error carries", () => {
    const lines: string[] = []
    vi.spyOn(process.stdout, "write").mockImplementation((line) => lines.push(String(line)) > 0)
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never)
    const before = process.listeners("uncaughtException")
    logUncaughtErrors()
    const listener = process.listeners("uncaughtException").find((it) => !before.includes(it))!

    try {
      const error = Object.assign(new Error("Too late"), { headers: { Cookie: "session=s3cret" } })
      listener(error, "uncaughtException")
      expect(lines).toHaveLength(1)
      expect(lines[0]).not.toContain("s3cret")
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: "ERROR", error: "Error: Too late" })
      expect(exit).toHaveBeenCalledWith(1)
    } finally {
      process.off("uncaughtException", listener)
      vi.restoreAllMocks()
    }
  })
})
