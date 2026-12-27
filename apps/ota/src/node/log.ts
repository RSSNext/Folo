import { formatWithOptions } from "node:util"

const LEVELS = { debug: "DEBUG", log: "INFO", info: "INFO", warn: "WARN", error: "ERROR" } as const

/** Has the console write a line of JSON for each call, whatever it is given. */
export const logAsJson = (
  write: (line: string) => void = (line) => {
    process.stdout.write(line)
  },
) => {
  for (const [method, level] of Object.entries(LEVELS)) {
    console[method as keyof typeof LEVELS] = (...values: unknown[]) => {
      const msg = formatWithOptions({ breakLength: Infinity, colors: false }, ...values)
      write(`${JSON.stringify({ time: new Date().toISOString(), level, msg })}\n`)
    }
  }
}

/** Writes down errors that nobody took care of. One that was thrown ends the process, which is to be started again. */
export const logStrayErrors = () => {
  process.on("unhandledRejection", (error: unknown) => {
    console.error("Nobody took care of an error:", error)
  })
  process.on("uncaughtException", (error: unknown) => {
    console.error("The service ends because of an error:", error)
    process.exit(1)
  })
}
