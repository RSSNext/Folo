import { inspect } from "node:util"

import { NotFoundError } from "../src/lib/not-found"

type Level = "INFO" | "WARN" | "ERROR"

/** One line of JSON on standard output, in the shape that the other services of the server write. */
export const log = (level: Level, msg: string, fields: Record<string, unknown> = {}) => {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields })}\n`,
  )
}

/**
 * What may be written down of an error: its message and where it happened. The errors of the API
 * client also carry the request, with the visitor's session in its headers.
 */
export const describeError = (error: unknown): Record<string, unknown> => {
  if (!(error instanceof Error)) return { error: inspect(error, { depth: 0 }).slice(0, 500) }

  const { name, message, stack, cause } = error
  return {
    error: `${name}: ${message}`.slice(0, 1000),
    stack: stack
      ?.split("\n")
      .filter((line) => line.startsWith("    at "))
      .slice(0, 6)
      .map((line) => line.trim())
      .join(" | "),
    ...(cause instanceof Error && { cause: `${cause.name}: ${cause.message}`.slice(0, 500) }),
  }
}

/** Has the code that is shared with the Worker, which writes to the console, write such lines too. */
export const sendConsoleToLog = () => {
  const levels = { log: "INFO", info: "INFO", debug: "INFO", warn: "WARN", error: "ERROR" } as const

  for (const [method, level] of Object.entries(levels)) {
    console[method as keyof typeof levels] = (...args: unknown[]) => {
      const error = args.find((arg) => arg instanceof Error)
      // A page that does not exist is an answer, not a fault
      if (error instanceof NotFoundError) return

      const words = args.filter((arg) => typeof arg !== "object" || arg === null).map(String)
      log(level, words.join(" ").slice(0, 1000) || "console", error && describeError(error))
    }
  }
}

/**
 * Of an error that nobody caught, Node writes down all that it carries before it ends the process. This
 * only writes what may be written.
 */
export const logUncaughtErrors = () => {
  process.on("uncaughtException", (error) => {
    log("ERROR", "The process ends, as nobody caught an error", describeError(error))
    process.exit(1)
  })
}
