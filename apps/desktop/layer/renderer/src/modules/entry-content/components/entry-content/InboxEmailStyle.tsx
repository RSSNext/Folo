import { MemoedDangerousHTMLStyle } from "@follow/components/common/MemoedDangerousHTMLStyle.js"

/**
 * Inbox emails render without the host styles, so the classes that keep media and tables inside
 * the reading column do nothing. These rules do only that job. `:where()` keeps their specificity
 * at zero, so the styles of the email and the custom CSS of the user win over them.
 */
export const inboxEmailCSS = `
:where(article) {
  container-type: inline-size;
  max-width: 100%;
  overflow-wrap: anywhere;
  /* Last resort for what cannot shrink, such as an inline min-width */
  overflow-x: auto;
}
:where(article) :where(div, section, center, blockquote, figure, table, pre, img, video, iframe, svg) {
  max-width: 100%;
}
/* A table cell ignores a percentage max-width when it sizes itself to its content */
:where(article) :where(td, th) :where(div, section) {
  max-width: 100cqi;
}
:where(article) :where(div, section):where([style*="width"]) {
  box-sizing: border-box;
}
/* An inline max-width, as in "width: 600px; max-width: 600px", replaces the limit above. Filling
   the column up to that max-width gives the same size where there is room. */
:where(article) :where(div, section, table):where([style*="max-width"]:not([style*="%"])):where([style^="width"], [style*=" width"], [width]:not([width*="%"])) {
  width: 100% !important;
}
:where(article) :where(pre) {
  overflow-x: auto;
}

/* The wrapper that parse-html puts around a table. The zero minimum of the grid track keeps a
   nested table from widening the cell around it. A floated table keeps its plain wrapper, or
   columns built from floats would stack. */
:where(article div.overflow-x-auto:has(> table):not(:has(> table:is([align="left" i], [align="right" i], [style*="float"])))) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-items: start;
  overflow-x: auto;
}

/* Media sizes this box inline from the width of the column, which is too wide in a table cell.
   The image keeps its own size and ratio instead. */
:where(article span[data-state^="load"] > div[style*="relative"]) {
  width: auto !important;
  height: auto !important;
}
:where(article img) {
  object-fit: contain;
}
/* Take the ratio from the attributes: the file may differ, as with a stretched 1x1 spacer */
@supports (aspect-ratio: attr(width type(<number>)) / attr(height type(<number>))) {
  :where(article img[width][height]) {
    height: auto;
    object-fit: fill;
    aspect-ratio: attr(width type(<number>)) / attr(height type(<number>));
  }
}
`

export const InboxEmailStyle = () => (
  <MemoedDangerousHTMLStyle>{inboxEmailCSS}</MemoedDangerousHTMLStyle>
)
