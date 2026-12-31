import type { SpotlightRule } from "@follow/shared/spotlight"
import { getParagraphsAsWritten, readEntryMarkdown } from "@follow/utils/entry-markdown"
import { cn } from "@follow/utils/utils"
import { useMemo, useState } from "react"

import type { RemarkOptions } from "~/lib/parse-markdown"
import { parseMarkdown } from "~/lib/parse-markdown"

import { MarkdownRenderContainerRefContext } from "./context"

const renderAsWritten = (text: string) =>
  getParagraphsAsWritten(text).map((paragraph, index) => (
    <p key={index} style={{ whiteSpace: "pre-line" }}>
      {paragraph}
    </p>
  ))

export const Markdown: Component<
  {
    children: string
    /** It came with an entry, so it is only read up to a length and depth */
    isFromEntry?: boolean
    spotlightRules?: SpotlightRule[]
  } & Partial<RemarkOptions>
> = ({
  children,
  isFromEntry,
  components,
  className,
  applyMiddleware,
  rehypePlugins,
  spotlightRules,
}) => {
  const stableRemarkOptions = useMemo(
    () => ({ components, applyMiddleware, rehypePlugins, spotlightRules }),
    [applyMiddleware, components, rehypePlugins, spotlightRules],
  )

  const markdownElement = useMemo(() => {
    const read = (text: string) => parseMarkdown(text, { ...stableRemarkOptions }).content
    return isFromEntry ? readEntryMarkdown(children, read, renderAsWritten) : read(children)
  }, [children, isFromEntry, stableRemarkOptions])
  const [refElement, setRefElement] = useState<HTMLElement | null>(null)

  return (
    <MarkdownRenderContainerRefContext value={refElement}>
      <article
        className={cn(
          "prose relative cursor-auto select-text dark:prose-invert prose-th:text-left",
          className,
        )}
        ref={setRefElement}
      >
        {markdownElement}
      </article>
    </MarkdownRenderContainerRefContext>
  )
}
