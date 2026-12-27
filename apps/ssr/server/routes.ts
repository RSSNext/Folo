import type { Answer } from "./http"
import { text } from "./http"
import { log } from "./log"

type Ask = (request: Request) => Promise<Answer | "busy" | null>

interface Parts {
  /** A file, if the address is one's */
  answerFile: (request: Request) => Answer | null
  /** Makes the pages that only have something of our own in them. */
  makePage: Ask
  /** Has a page made with something of other people's in it, elsewhere (helper.ts). */
  askForSharedPage: Ask
  askForPicture: Ask
  /** What a page is as long as nothing is known of its content, which the browser then asks for */
  emptyPage: Answer
}

/** The other addresses under `/og/` belong to the web app. */
const PICTURE_PATH = /^\/og\/[^/]+\/[^/]+$/

export const createRoutes =
  ({ answerFile, makePage, askForSharedPage, askForPicture, emptyPage }: Parts) =>
  async (request: Request): Promise<Answer> => {
    const file = answerFile(request)
    if (file) return file

    const { pathname } = new URL(request.url)
    if (PICTURE_PATH.test(pathname)) {
      const picture = await askForPicture(request)
      if (picture === "busy") return text(503, "Busy", [["retry-after", "2"]])
      return picture ?? text(500, "Internal server error")
    }

    const isSharedPage = pathname.startsWith("/share/")
    const page = await (isSharedPage ? askForSharedPage(request) : makePage(request))
    if (page && page !== "busy") return page

    log("WARN", "A page is sent without its content", { isSharedPage, isBusy: page === "busy" })
    return emptyPage
  }
