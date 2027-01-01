import { pathToFileURL } from "node:url"

import { describe, expect, it } from "vitest"

import { resolveAppFile } from "./app-protocol"

const toAppUrl = (file: string, windows: boolean) =>
  `app://folo.is${pathToFileURL(file, { windows }).pathname}`

describe("resolveAppFile on macOS and Linux", () => {
  const builtIn = "/Applications/Folo.app/Contents/Resources/app.asar/dist/renderer"
  const updated = "/Users/me/Library/Application Support/Folo/render"
  const resolve = (address: string) =>
    resolveAppFile(address, { directories: [builtIn, updated], windows: false })

  it.each([
    `${builtIn}/index.html`,
    `${builtIn}/assets/index-1a2b.js`,
    `${updated}/1.21.0/index.html`,
    `${updated}/1.21.0/assets/100%25 é #1?.js`,
    `${builtIn}/..assets/index.js`,
  ])("serves %s", (file) => {
    expect(resolve(toAppUrl(file, false))).toBe(file)
  })

  it("leaves out the query and the route of a page", () => {
    expect(resolve(`${toAppUrl(`${builtIn}/index.html`, false)}?a=1#/timeline`)).toBe(
      `${builtIn}/index.html`,
    )
  })

  it.each([
    "app://folo.is/",
    "app://folo.is/favicon.ico",
    "app://folo.is/Users/me/notes.html",
    `app://folo.is${builtIn}`,
    `app://folo.is${builtIn}/`,
    `app://folo.is${builtIn}-old/index.html`,
    `app://folo.is${builtIn}/../main/index.js`,
    `app://folo.is${builtIn}/%2e%2e/main/index.js`,
    `app://folo.is${builtIn}/%2E./main/index.js`,
    `app://folo.is${builtIn}/..%2fmain/index.js`,
    `app://folo.is${builtIn}/assets/../../main/index.js`,
    `app://folo.is${builtIn}/..\\main\\index.js`,
    `app://folo.is${builtIn}/index.html%00`,
    `app://folo.is${builtIn}/%zz.js`,
    `app://folo.is/${builtIn}/../../main/index.js`,
    `app://folo.is${builtIn}/..%5cmain%5cindex.js`,
  ])("does not serve %s", (address) => {
    expect(resolve(address)).toBeNull()
  })

  it.each([
    `app://example.com${builtIn}/index.html`,
    `app://folo.is.example.com${builtIn}/index.html`,
    `app://folo.is:80${builtIn}/index.html`,
    `app://${builtIn}/index.html`,
    `file://${builtIn}/index.html`,
    `https://folo.is${builtIn}/index.html`,
    "not an address",
    "",
  ])("serves only its own host: %s", (address) => {
    expect(resolve(address)).toBeNull()
  })
})

describe("resolveAppFile on Windows", () => {
  const builtIn =
    "C:\\Users\\Zoë B\\AppData\\Local\\Folo\\app-1.21.0\\resources\\app.asar\\dist\\renderer"
  const updated = "C:\\Users\\Zoë B\\AppData\\Roaming\\Folo\\render"
  const base =
    "/C:/Users/Zo%C3%AB%20B/AppData/Local/Folo/app-1.21.0/resources/app.asar/dist/renderer"
  const resolve = (address: string, directories = [builtIn, updated]) =>
    resolveAppFile(address, { directories, windows: true })

  // With slashes, as the app writes paths on every system
  const toSlashes = (file: string) => file.replaceAll("\\", "/")

  it.each([
    `${builtIn}\\index.html`,
    `${builtIn}\\assets\\index-1a2b.js`,
    `${updated}\\1.21.0\\index.html`,
    `${updated}\\1.21.0\\assets\\100%25 é #1.js`,
  ])("serves %s", (file) => {
    expect(resolve(toAppUrl(file, true))).toBe(toSlashes(file))
    expect(resolve(toAppUrl(file, true), [builtIn, updated].map(toSlashes))).toBe(toSlashes(file))
  })

  it("takes any case, as Windows does", () => {
    const address = `app://folo.is${base.replace("/C:", "/c:").replace("AppData", "APPDATA")}/index.html`

    expect(resolve(address)).toBe(toSlashes(`${builtIn.replace("AppData", "APPDATA")}\\index.html`))
  })

  it.each([
    "app://folo.is/",
    "app://folo.is/favicon.ico",
    "app://folo.is/C:/Windows/win.ini",
    "app://folo.is/D:/renderer/index.html",
    `app://folo.is${base.replace("/C:", "/D:")}/index.html`,
    `app://folo.is${base}`,
    `app://folo.is${base}-old/index.html`,
    `app://folo.is${base}/../main/index.js`,
    `app://folo.is${base}/%2e%2e/main/index.js`,
    `app://folo.is${base}/..\\main\\index.js`,
    `app://folo.is${base}/..%5cmain%5cindex.js`,
    `app://folo.is${base}/..%5Cmain%5Cindex.js`,
    `app://folo.is${base}/..%2fmain/index.js`,
    "app://folo.is//server/share/index.html",
    "app://folo.is/\\\\server\\share\\index.html",
    "app://folo.is/%5c%5cserver%5cshare%5cindex.html",
    `app://folo.is//?${base}/index.html`,
  ])("does not serve %s", (address) => {
    expect(resolve(address)).toBeNull()
  })
})
