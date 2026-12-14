import type { SummarySchema } from "@follow/database/schemas/types"
import { summaryService } from "@follow/database/services/summary"
import type { SupportedActionLanguage } from "@follow/shared"
import { toApiSupportedActionLanguage } from "@follow/shared"
import type { UpgradeRequirement } from "@follow/utils/upgrade"
import { AI_NO_ACCESS_ERROR_CODE, getUpgradeRequirement } from "@follow/utils/upgrade"
import { FollowAPIError } from "@follow-app/client-sdk"

import { api } from "../../context"
import type { Hydratable, Resetable } from "../../lib/base"
import { createImmerSetter, createTransaction, createZustandStore } from "../../lib/helper"
import { getEntry } from "../entry/getter"
import { useUserStore } from "../user/store"
import { SummaryGeneratingStatus } from "./enum"
import type { StatusID } from "./utils"
import { getGenerateSummaryStatusId } from "./utils"

type SummaryModel = Omit<SummarySchema, "createdAt">

const SUMMARY_DAILY_LIMIT = "MAX_AI_ENTRY_SUMMARY_PER_DAY"

/**
 * The day an account's daily summary quota ran out, and the plan it ran out on. The server counts
 * summaries per UTC day, so until the day ends every summary the account asks for is refused too:
 * the desktop's AI panel asks for one for each article opened.
 */
export interface SummaryLimit {
  /** The UTC day, such as 2026-12-14 */
  day: string
  role: string | null
  requirement: UpgradeRequirement
}

const utcDay = (now = new Date()) => now.toISOString().slice(0, 10)

/**
 * The daily quota a refused summary ran into. The summary route refuses only for it, and the SDK
 * keeps only the body's `data`, so the limit's name is often missing from the error.
 */
const getSummaryQuotaRefusal = (error: unknown): UpgradeRequirement | null => {
  const requirement = getUpgradeRequirement(error)
  if (!requirement || requirement.code === AI_NO_ACCESS_ERROR_CODE) return null
  if (requirement.feature && requirement.feature !== SUMMARY_DAILY_LIMIT) return null
  return { ...requirement, feature: SUMMARY_DAILY_LIMIT }
}

interface SummaryData {
  summary: string
  readabilitySummary: string | null
  lastAccessed: number
}

interface SummaryState {
  /**
   * Key: entryId
   * Value: language -> SummaryData
   */
  data: Record<string, Partial<Record<SupportedActionLanguage, SummaryData>>>

  generatingStatus: Record<StatusID, SummaryGeneratingStatus>

  limit: SummaryLimit | null
}
const emptyDataSet: Record<string, Partial<Record<SupportedActionLanguage, SummaryData>>> = {}

export const useSummaryStore = createZustandStore<SummaryState>("summary")(() => ({
  data: emptyDataSet,
  generatingStatus: {},
  limit: null,
}))

const get = useSummaryStore.getState
const set = useSummaryStore.setState
const immerSet = createImmerSetter(useSummaryStore)
class SummaryActions implements Resetable, Hydratable {
  async hydrate() {
    const summaries = await summaryService.getAllSummaries()
    this.upsertManyInSession(summaries)
  }

  upsertManyInSession(summaries: SummaryModel[]) {
    const now = Date.now()
    immerSet((state) => {
      summaries.forEach((summary) => {
        if (!summary.language) return

        if (!state.data[summary.entryId]) {
          state.data[summary.entryId] = {}
        }
        if (!state.data[summary.entryId]![summary.language]) {
          state.data[summary.entryId]![summary.language] = {
            summary: "",
            readabilitySummary: null,
            lastAccessed: now,
          }
        }

        state.data[summary.entryId]![summary.language] = {
          summary: summary.summary || state.data[summary.entryId]![summary.language]!.summary || "",
          readabilitySummary:
            summary.readabilitySummary ||
            state.data[summary.entryId]![summary.language]!.readabilitySummary ||
            null,
          lastAccessed: now,
        }
      })
    })
  }

  async upsertMany(summaries: SummaryModel[]) {
    this.upsertManyInSession(summaries)

    for (const summary of summaries) {
      summaryService.insertSummary(summary)
    }
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      set({
        data: emptyDataSet,
        generatingStatus: {},
        limit: null,
      })
    })
    tx.persist(() => {
      summaryService.reset()
    })

    await tx.run()
  }
}

export const summaryActions = new SummaryActions()

/** The apps restore an account's limit across reloads, and clear it with null */
export const setSummaryLimit = (limit: SummaryLimit | null) => {
  set({ limit })
}

/** The limit that still holds: the same UTC day, and the plan the account is still on */
export const getActiveSummaryLimit = (now = new Date()) => {
  const { limit } = get()
  if (!limit || limit.day !== utcDay(now)) return null
  return limit.role === useUserStore.getState().role ? limit : null
}

/** The refusal the server would answer, for the upgrade prompts that read it from the error */
const createSummaryLimitError = ({ requirement }: SummaryLimit) =>
  new FollowAPIError("Daily AI summary quota exceeded", 402, undefined, {
    code: requirement.code,
    action: "upgrade",
    feature: SUMMARY_DAILY_LIMIT,
    limitValue: requirement.limitValue,
    role: requirement.role,
  })

class SummarySyncService {
  private pendingPromises: Record<StatusID, Promise<string | null>> = {}

  async generateSummary({
    entryId,
    target,
    actionLanguage,
  }: {
    entryId: string
    target: "content" | "readabilityContent"
    actionLanguage: SupportedActionLanguage
  }): Promise<string | null> {
    const entry = getEntry(entryId)
    if (!entry) return null

    const state = get()
    const existing =
      state.data[entryId]?.[actionLanguage]?.[
        target === "content" ? "summary" : "readabilitySummary"
      ]
    if (existing) {
      return existing
    }

    const statusID = getGenerateSummaryStatusId(entryId, actionLanguage, target)
    if (state.generatingStatus[statusID] === SummaryGeneratingStatus.Pending)
      return this.pendingPromises[statusID] || null

    // The server refuses every summary until the day ends, so asking would only add a refusal
    const limit = getActiveSummaryLimit()
    if (limit) throw createSummaryLimitError(limit)

    immerSet((state) => {
      state.generatingStatus[statusID] = SummaryGeneratingStatus.Pending
    })

    // Use Our AI to generate summary
    const pendingPromise = api()
      .ai.summary({
        id: entryId,
        language: toApiSupportedActionLanguage(actionLanguage),
        target,
      })
      .then((summary) => {
        const generatedSummary = summary.data?.trim() ? summary.data : null

        if (!generatedSummary) {
          immerSet((state) => {
            state.generatingStatus[statusID] = SummaryGeneratingStatus.Success
          })

          return null
        }

        immerSet((state) => {
          if (!state.data[entryId]) {
            state.data[entryId] = {}
          }

          state.data[entryId][actionLanguage] = {
            summary:
              target === "content"
                ? generatedSummary
                : state.data[entryId]?.[actionLanguage]?.summary || "",
            readabilitySummary:
              target === "readabilityContent"
                ? generatedSummary
                : state.data[entryId]?.[actionLanguage]?.readabilitySummary || null,
            lastAccessed: Date.now(),
          }
          state.generatingStatus[statusID] = SummaryGeneratingStatus.Success
        })

        return generatedSummary
      })
      .catch((error) => {
        const requirement = getSummaryQuotaRefusal(error)
        immerSet((state) => {
          state.generatingStatus[statusID] = SummaryGeneratingStatus.Error
          if (requirement) {
            state.limit = { day: utcDay(), role: useUserStore.getState().role, requirement }
          }
        })

        throw error
      })
      .finally(() => {
        delete this.pendingPromises[statusID]
      })

    this.pendingPromises[statusID] = pendingPromise
    const summary = await pendingPromise

    if (summary) {
      summaryActions.upsertMany([
        {
          entryId,
          summary: target === "content" ? summary : "",
          language: actionLanguage ?? null,
          readabilitySummary: target === "readabilityContent" ? summary : null,
        },
      ])
    }

    return summary
  }
}

export const summarySyncService = new SummarySyncService()
