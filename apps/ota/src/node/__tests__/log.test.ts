import { afterEach, expect, it } from "vitest"

import { logAsJson } from "../log"

const original = { ...console }
afterEach(() => {
  Object.assign(console, original)
})

it("writes one line for each call, whatever it is given", () => {
  const lines: string[] = []
  logAsJson((line) => lines.push(line))
  console.log("%s and %d", "one", 2)
  console.error("It failed:", new Error("first\nsecond", { cause: { code: 7 } }))
  console.warn({ a: ["b"] }, undefined)

  expect(lines.every((line) => line.indexOf("\n") === line.length - 1)).toBe(true)
  const [info, error, warning] = lines.map((line) => JSON.parse(line) as Record<string, string>)
  expect(info).toEqual({ time: expect.any(String), level: "INFO", msg: "one and 2" })
  expect(error!.level).toBe("ERROR")
  expect(error!.msg).toMatch(/^It failed: Error: first\nsecond\n +at [\s\S]+code: 7/)
  expect(warning).toMatchObject({ level: "WARN", msg: "{ a: [ 'b' ] } undefined" })
})
