import { UserRole } from "@follow/constants"
import type { UpgradeRequirement } from "@follow/utils/upgrade"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { apiContext } from "../../context"
import type { FollowAPI } from "../../types"
import { useEntryStore } from "../entry/store"
import type { EntryModel } from "../entry/types"
import { useUserStore } from "../user/store"
import {
  setFreeTranslationAllowance,
  setTranslationRefusalHandler,
  translationSyncService,
  useTranslationStore,
} from "./store"

vi.mock("@follow/database/services/translation", () => ({
  TranslationService: {
    getTranslationToHydrate: vi.fn(),
    insertTranslation: vi.fn(),
    reset: vi.fn(),
  },
}))

const createEntry = (id: string): EntryModel => ({
  id,
  guid: `${id}-guid`,
  title: `Release notes for the spring update of ${id}`,
  content: `<p>The first paragraph of ${id} explains how feeds are refreshed every hour.</p>`,
  insertedAt: new Date("2026-01-01T00:00:00.000Z"),
  publishedAt: new Date("2026-01-01T00:00:00.000Z"),
})

const ndjson = (...lines: object[]) =>
  new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""))

// What the server writes for an entry the day's quota had no room left for
const refusal = (id: string) => ({
  id,
  error: {
    code: 11007,
    action: "upgrade",
    feature: "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
    attemptedValue: 3,
    limitValue: 2,
    role: UserRole.Free,
    reason: "Daily AI translation quota exceeded",
  },
})

describe("translationSyncService", () => {
  const translationBatch =
    vi.fn<(request: { ids: string[]; fields: string }) => Promise<Response>>()
  const onRefusal = vi.fn<(requirement: UpgradeRequirement) => void>()

  beforeEach(() => {
    vi.clearAllMocks()
    useEntryStore.setState({
      data: Object.fromEntries(["a", "b", "c"].map((id) => [id, createEntry(id)])),
    })
    useTranslationStore.setState({ data: {} })
    useUserStore.setState({ role: UserRole.Free })
    setFreeTranslationAllowance(2)
    setTranslationRefusalHandler(onRefusal)
    apiContext.provide({ ai: { translationBatch } } as unknown as FollowAPI)
  })

  afterEach(() => {
    setTranslationRefusalHandler(null)
    setFreeTranslationAllowance(0)
  })

  const translate = (entryId: string, withContent = true) =>
    translationSyncService.generateTranslation({
      entryId,
      language: "zh-CN",
      withContent,
      target: "content",
    })

  test("translates only the article being read for a free account in the experiment", async () => {
    await expect(translate("a", false)).resolves.toBeNull()

    setFreeTranslationAllowance(0)
    await expect(translate("a")).resolves.toBeNull()

    expect(translationBatch).not.toHaveBeenCalled()
  })

  test("tells the app once a day that the plan refused a translation", async () => {
    translationBatch.mockImplementation(async (request) =>
      ndjson(...request.ids.map((id) => refusal(id))),
    )

    await expect(translate("b")).resolves.toBeNull()
    await expect(translate("c")).resolves.toBeNull()

    expect(translationBatch).toHaveBeenCalledTimes(2)
    expect(onRefusal).toHaveBeenCalledTimes(1)
    expect(onRefusal).toHaveBeenCalledWith({
      feature: "MAX_AI_ENTRY_TRANSLATION_PER_DAY",
      code: 11007,
      limitValue: 2,
      attemptedValue: 3,
      role: UserRole.Free,
    })
    expect(useTranslationStore.getState().data).toEqual({})
  })
})
