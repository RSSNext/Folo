import { checkStart } from "./check-start.impl"

// Starts a packaged build once, without touching the profile of an installed app:
// pnpm check:start <Folo.app on macOS, the Folo executable on Windows and Linux>
async function main() {
  const appPath = process.argv[2]
  if (!appPath) {
    console.error("Usage: pnpm check:start <path to Folo.app, Folo.exe or the Folo executable>")
    process.exitCode = 1
    return
  }

  const problems = await checkStart({ appPath })
  for (const problem of problems) {
    console.error(`✗ ${problem}`)
  }
  if (problems.length > 0) process.exitCode = 1
  else console.info(`✓ The app starts and shows its window: ${appPath}`)
}

void main()
