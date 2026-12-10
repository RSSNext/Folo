import { Button } from "@follow/components/ui/button/index.js"
import type { LinkProps } from "@follow/components/ui/link/LinkWithTooltip.js"
import { useScrollViewElement } from "@follow/components/ui/scroll-area/hooks.js"
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipTrigger,
} from "@follow/components/ui/tooltip/index.jsx"
import { useCorrectZIndex } from "@follow/components/ui/z-index/ctx.js"
import { env } from "@follow/shared/env.desktop"
import { feedSyncServices } from "@follow/store/feed/store"
import { cn, parseSafeUrl, stopPropagation } from "@follow/utils"
import { springScrollToElement } from "@follow/utils/scroller"
import { parsePlanLink } from "@follow/utils/upgrade"
import type { MouseEvent } from "react"
import { use, useCallback } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { navigateEntry } from "~/hooks/biz/useNavigateEntry"
import { ClipboardError, copyToClipboard } from "~/lib/clipboard"
import { openPlanPage } from "~/modules/plan-upgrade/plan-selection"

import { MarkdownRenderActionContext, MarkdownRenderContainerRefContext } from "../context"
import { findFragmentTarget, isFragmentLink } from "./fragment-target"

export const MarkdownLink: Component<
  LinkProps & {
    /** Targets of in-page links, e.g. footnote references */
    id?: string
    /** Older content names its targets */
    name?: string
  }
> = (props) => {
  const { transformUrl, isAudio, ensureAndRenderTimeStamp } = use(MarkdownRenderActionContext)
  const renderContainer = use(MarkdownRenderContainerRefContext)
  const scroller = useScrollViewElement()
  const { t } = useTranslation()

  const populatedFullHref = transformUrl(props.href)
  const shareFeedInfo = parseShareFeedInfo(populatedFullHref)
  // Links within the entry, like footnotes or a table of contents
  const fragmentHref = isFragmentLink(props.href) ? props.href : null
  const targetId = props.id ?? props.name

  const handleCopyLink = useCallback(async () => {
    try {
      if (!populatedFullHref) {
        throw new Error("No URL to copy")
      }
      await copyToClipboard(populatedFullHref)
      toast.success(t("share.link_copied"))
    } catch (error) {
      // copyToClipboard has already shown its own error
      if (error instanceof ClipboardError) return
      toast.error(t("share.copy_failed"))
    }
  }, [populatedFullHref, t])

  const handleClickLink = useCallback(
    async (event: MouseEvent<HTMLAnchorElement>) => {
      stopPropagation(event)

      if (fragmentHref) {
        // The app's own URL would take the fragment, and as a new window the link is blocked
        event.preventDefault()
        const target = renderContainer && findFragmentTarget(renderContainer, fragmentHref)
        if (target) springScrollToElement(target, -100, scroller ?? undefined)
        return
      }

      // The plan page, as the onboarding entries link to it, opens in the app
      const planSelection = populatedFullHref ? parsePlanLink(populatedFullHref) : null
      if (planSelection) {
        event.preventDefault()
        openPlanPage({ ...planSelection, source: planSelection.source ?? "content_link" })
        return
      }

      if (!shareFeedInfo) {
        return
      }
      event.preventDefault()

      const view = await resolveShareFeedView(shareFeedInfo)
      navigateEntry({
        feedId: shareFeedInfo.id,
        entryId: null,
        view,
      })
    },
    [fragmentHref, populatedFullHref, renderContainer, scroller, shareFeedInfo],
  )

  const parseTimeStamp = isAudio(populatedFullHref)
  const zIndex = useCorrectZIndex(0)
  if (parseTimeStamp) {
    const childrenText = props.children

    if (typeof childrenText === "string") {
      const renderer = ensureAndRenderTimeStamp(childrenText)
      if (renderer) return renderer
    }
  }

  if (fragmentHref) {
    return (
      <a
        draggable="false"
        className={cn(
          "follow-link--underline font-semibold text-text no-underline",
          props.className,
        )}
        href={fragmentHref}
        id={targetId}
        title={props.title}
        onClick={handleClickLink}
      >
        {props.children}
      </a>
    )
  }

  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>
        <a
          draggable="false"
          className={cn(
            "follow-link--underline font-semibold text-text no-underline",
            props.className,
          )}
          href={populatedFullHref}
          id={targetId}
          title={props.title}
          target="_blank"
          rel="noreferrer"
          onClick={handleClickLink}
        >
          {props.children}

          {typeof props.children === "string" && (
            <i className="i-mgc-arrow-right-up-cute-re size-[0.9em] translate-y-[2px] opacity-70" />
          )}
        </a>
      </TooltipTrigger>
      {!!populatedFullHref && (
        <TooltipPortal>
          <TooltipContent align="start" className="break-all" style={{ zIndex }} side="bottom">
            <a
              className="follow-link--underline"
              href={populatedFullHref}
              target="_blank"
              rel="noreferrer"
            >
              {populatedFullHref}
            </a>

            <Button
              onClick={handleCopyLink}
              buttonClassName="ml-1 p-1 cursor-link"
              variant={"ghost"}
              aria-label={t("share.copy_link")}
            >
              <i className="i-mgc-copy-2-cute-re size-3" />
            </Button>
          </TooltipContent>
        </TooltipPortal>
      )}
    </Tooltip>
  )
}

const parseShareFeedInfo = (href?: string) => {
  if (!href) return null

  const baseUrl = parseSafeUrl(env.VITE_WEB_URL)
  if (!baseUrl) return null

  let parsedUrl: URL
  try {
    parsedUrl = new URL(href, baseUrl)
  } catch {
    return null
  }

  if (parsedUrl.host !== baseUrl.host) return null

  const pathParts = parsedUrl.pathname.split("/").filter(Boolean)
  if (pathParts.length !== 3 || pathParts[0] !== "share" || pathParts[1] !== "feeds") {
    return null
  }

  const viewParam = parsedUrl.searchParams.get("view")
  const view = viewParam ? Number.parseInt(viewParam, 10) : undefined

  return {
    id: pathParts[2]!,
    view: Number.isNaN(view) ? undefined : view,
  }
}

const resolveShareFeedView = async (info: { id: string; view?: number }) => {
  if (typeof info.view === "number") {
    return info.view
  }

  const data = await feedSyncServices.fetchFeedById({ id: info.id }).catch(() => {})
  const analyticsView = data?.analytics?.view
  if (typeof analyticsView === "number") {
    return analyticsView
  }

  return 0
}
