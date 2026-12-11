import { checkPackagedApp } from "./check-package.impl"

// Checks a packaged build, such as a release download or an installed app:
// pnpm check:package <Folo.app on macOS, the Folo executable on Windows and Linux>
async function main() {
  const appPath = process.argv[2]
  if (!appPath) {
    console.error("Usage: pnpm check:package <path to Folo.app, Folo.exe or the Folo executable>")
    process.exitCode = 1
    return
  }

  const problems = await checkPackagedApp({ appPath })
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`✗ ${problem}`)
    }
    process.exitCode = 1
    return
  }

  console.info(`✓ Cookie encryption is on and app.asar has no source maps: ${appPath}`)
}

void main()
