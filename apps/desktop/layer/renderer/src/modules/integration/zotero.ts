import type { EntryModel } from "@follow/store/entry/types"
import { getArticleNoteHtml } from "@follow/utils/html"
import { customAlphabet } from "nanoid"

// Zotero requires a local key to link a child to a parent created in the same POST.
// https://www.zotero.org/support/dev/web_api/v3/write_requests#object_keys
const createItemKey = customAlphabet("23456789ABCDEFGHIJKLMNPQRSTUVWXYZ", 8)

export interface ZoteroWriteResponse {
  successful?: Record<number, unknown>
  success?: Record<number, string>
  failed?: Record<number, { message?: string }>
}

// Zotero indexes each write separately, even for an HTTP 200 response.
export const getZoteroSaveStatus = (response: ZoteroWriteResponse, saveArticle: boolean) => {
  const saved = response.successful ?? response.success
  if (!saved?.[0]) return "failed"
  if (saveArticle && !saved[1]) return "missing-note"
  return "saved"
}

type ZoteroEntry = Pick<
  EntryModel,
  "title" | "author" | "description" | "publishedAt" | "url" | "insertedAt" | "language"
>

export const buildZoteroItems = (entry: ZoteroEntry, article?: string) => {
  const webpage = {
    itemType: "webpage",
    title: entry.title || "",
    creators: [{ creatorType: "author", firstName: entry.author || "", lastName: "" }],
    abstractNote: entry.description || "",
    websiteTitle: entry.title || "",
    websiteType: "",
    date: entry.publishedAt || "",
    shortTitle: "",
    url: entry.url || "",
    accessDate: `${entry.insertedAt.toISOString().slice(0, 19)}Z`,
    language: entry.language || "",
    rights: "",
    extra: "",
    tags: [],
    collections: [],
    relations: {},
  }
  const note = article && getArticleNoteHtml(article, entry.url || undefined)
  if (!note) return [webpage]

  const key = createItemKey()
  return [
    { ...webpage, key, version: 0 },
    { itemType: "note", parentItem: key, note, tags: [], relations: {} },
  ]
}
