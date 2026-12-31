import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { Answer } from "./http"
import { createRoutes } from "./routes"

const named = (name: string): Answer => ({ status: 200, headers: [], body: Buffer.from(name) })

describe("createRoutes", () => {
  const parts = {
    answerFile: vi.fn<(request: Request) => Answer | null>(),
    makePage: vi.fn<(request: Request) => Promise<Answer | "busy" | null>>(),
    askForSharedPage: vi.fn<(request: Request) => Promise<Answer | "busy" | null>>(),
    askForPicture: vi.fn<(request: Request) => Promise<Answer | "busy" | null>>(),
    emptyPage: named("empty page"),
  }
  const ask = async (path: string) => {
    const { status, body } = await createRoutes(parts)(new Request(`http://localhost${path}`))
    return [status, String(body)]
  }

  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true)
    parts.answerFile.mockReset().mockReturnValue(null)
    parts.makePage.mockReset().mockResolvedValue(named("page"))
    parts.askForSharedPage.mockReset().mockResolvedValue(named("shared page"))
    parts.askForPicture.mockReset().mockResolvedValue(named("picture"))
  })
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ["/login?x=/share/", "page"],
    ["/login/", "page"],
    ["/feed/1", "page"],
    ["/share", "page"],
    ["//share/feeds/1", "page"],
    ["/share/", "shared page"],
    ["/share/feeds/1?view=1", "shared page"],
    ["/share/users/@somebody", "shared page"],
    ["/og/feed/1", "picture"],
    ["/og/", "page"],
    ["/og/feed", "page"],
    ["/og/feed/1/2", "page"],
  ])("%s is a %s", async (path, name) => {
    expect(await ask(path)).toEqual([200, name])
  })

  it("asks nobody for a file", async () => {
    parts.answerFile.mockReturnValue(named("file"))
    expect(await ask("/dist-external/a.js")).toEqual([200, "file"])
    expect(parts.makePage).not.toHaveBeenCalled()
  })

  // What is in them can be too much, and then that process ends
  it("does not make a shared page here, whatever happens to it there", async () => {
    parts.askForSharedPage.mockResolvedValue(null)
    expect(await ask("/share/feeds/1")).toEqual([200, "empty page"])
    expect(parts.makePage).not.toHaveBeenCalled()
  })

  it("sends every page without its content when there are too many", async () => {
    parts.askForSharedPage.mockResolvedValue("busy")
    parts.makePage.mockResolvedValue("busy")
    expect(await ask("/share/feeds/1")).toEqual([200, "empty page"])
    expect(await ask("/login")).toEqual([200, "empty page"])
  })

  it("says so when there is no picture", async () => {
    parts.askForPicture.mockResolvedValue("busy")
    expect(await ask("/og/feed/1")).toEqual([503, "Busy"])
    parts.askForPicture.mockResolvedValue(null)
    expect(await ask("/og/feed/1")).toEqual([500, "Internal server error"])
  })
})
