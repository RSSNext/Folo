import type { FC } from "react"
import { memo } from "react"
import * as React from "react"

/**
 * Renders CSS as the text of a <style> element. Keep it a text child instead of innerHTML:
 * inside <svg> or <math> React creates the element in that namespace, where innerHTML parses
 * the CSS text as markup.
 */
export const MemoedDangerousHTMLStyle: FC<
  {
    children: string
  } & React.DetailedHTMLProps<React.StyleHTMLAttributes<HTMLStyleElement>, HTMLStyleElement> &
    Record<string, unknown>
> = memo(({ children, ...rest }) => <style {...rest}>{children}</style>)
