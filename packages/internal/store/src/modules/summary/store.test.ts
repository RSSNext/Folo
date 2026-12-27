import { UserRole } from "@follow/constants"
import { getUpgradeRequirement } from "@follow/utils/upgrade"
import { FollowAPIError } from "@follow-app/client-sdk"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { apiContext } from "../../context"
import type { FollowAPI } from "../../types"
import { useEntryStore } from "../entry/store"
import type { EntryModel } from "../entry/types"
import { useUserStore } from "../user/store"
import { SummaryGeneratingStatus } from "./enum"
import { getActiveSummaryLimit, summarySyncService, useSummaryStore } from "./store"
import { getGenerateSummaryStatusId } from "./utils"

const { insertSummaryMock } = vi.hoisted(() => ({
  insertSummaryMock: vi.fn(),
}))

vi.mock("@follow/database/services/summary", () => ({
  summaryService: {
    getAllSummaries: vi.fn(),
    insertSummary: insertSummaryMock,
    reset: vi.fn(),
  },
}))

const createEntry = (id: string): EntryModel => ({
  id,
  guid: `${id}-guid`,
  insertedAt: new Date("2026-01-01T00:00:00.000Z"),
  publishedAt: new Date("2026-01-01T00:00:00.000Z"),
})

describe("summarySyncService", () => {
  const entryId = "entry-1"
  const actionLanguage = "en"
  const target = "content"
  const summaryApiMock = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()

    useEntryStore.setState({
      data: {
        [entryId]: createEntry(entryId),
        "entry-2": createEntry("entry-2"),
      },
    })
    useSummaryStore.setState({
      data: {},
      generatingStatus: {},
      limit: null,
    })
    useUserStore.setState({ role: UserRole.Free })
    apiContext.provide({
      ai: {
        summary: summaryApiMock,
      },
    } as unknown as FollowAPI)
  })

  test.each([
    { apiData: null, expected: null },
    { apiData: "", expected: null },
  ])(
    "treats empty API summary data as unavailable instead of payment failure",
    async ({ apiData, expected }) => {
      summaryApiMock.mockResolvedValue({ data: apiData })

      await expect(
        summarySyncService.generateSummary({
          entryId,
          target,
          actionLanguage,
        }),
      ).resolves.toBe(expected)

      expect(insertSummaryMock).not.toHaveBeenCalled()
      expect(
        useSummaryStore.getState().generatingStatus[
          getGenerateSummaryStatusId(entryId, actionLanguage, target)
        ],
      ).toBe(SummaryGeneratingStatus.Success)
    },
  )

  test("keeps real API payment errors for the upgrade prompt", async () => {
    const paymentError = new FollowAPIError("Payment required", 402)
    summaryApiMock.mockRejectedValue(paymentError)

    await expect(
      summarySyncService.generateSummary({
        entryId,
        target,
        actionLanguage,
      }),
    ).rejects.toBe(paymentError)

    expect(
      useSummaryStore.getState().generatingStatus[
        getGenerateSummaryStatusId(entryId, actionLanguage, target)
      ],
    ).toBe(SummaryGeneratingStatus.Error)
  })

  describe("daily quota", () => {
    // As the SDK builds it: the server's body has no `data`, so the limit's name is lost
    const quotaError = () =>
      new FollowAPIError("Daily AI summary quota exceeded", 402, "12004", undefined, {
        serverCode: 12004,
      })
    const generate = (id: string) =>
      summarySyncService.generateSummary({ entryId: id, target, actionLanguage })

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-12-14T15:00:00.000Z"))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    test("stops asking once the day's quota is used up, and answers with the same refusal", async () => {
      summaryApiMock.mockRejectedValueOnce(quotaError())
      await expect(generate(entryId)).rejects.toBeInstanceOf(FollowAPIError)

      const refusal = await generate("entry-2").catch((error: unknown) => error)

      expect(summaryApiMock).toHaveBeenCalledTimes(1)
      expect(refusal).toBeInstanceOf(FollowAPIError)
      expect((refusal as FollowAPIError).status).toBe(402)
      expect(getUpgradeRequirement(refusal)).toMatchObject({
        feature: "MAX_AI_ENTRY_SUMMARY_PER_DAY",
        code: 12004,
      })
    })

    test("keeps showing summaries it already has", async () => {
      summaryApiMock.mockRejectedValueOnce(quotaError())
      await expect(generate("entry-2")).rejects.toBeInstanceOf(FollowAPIError)
      useSummaryStore.setState((state) => ({
        data: {
          ...state.data,
          [entryId]: { en: { summary: "Kept", readabilitySummary: null, lastAccessed: 0 } },
        },
      }))

      await expect(generate(entryId)).resolves.toBe("Kept")
      expect(summaryApiMock).toHaveBeenCalledTimes(1)
    })

    test("asks again on the next UTC day", async () => {
      summaryApiMock.mockRejectedValueOnce(quotaError()).mockResolvedValueOnce({ data: "Fresh" })
      await expect(generate(entryId)).rejects.toBeInstanceOf(FollowAPIError)

      vi.setSystemTime(new Date("2026-12-15T00:00:01.000Z"))

      expect(getActiveSummaryLimit()).toBeNull()
      await expect(generate("entry-2")).resolves.toBe("Fresh")
      expect(summaryApiMock).toHaveBeenCalledTimes(2)
    })

    test("asks again after the account's plan changes", async () => {
      summaryApiMock.mockRejectedValueOnce(quotaError()).mockResolvedValueOnce({ data: "Fresh" })
      await expect(generate(entryId)).rejects.toBeInstanceOf(FollowAPIError)

      useUserStore.setState({ role: UserRole.Basic })

      await expect(generate("entry-2")).resolves.toBe("Fresh")
      expect(summaryApiMock).toHaveBeenCalledTimes(2)
    })

    test("keeps asking after a refusal that is not the daily quota", async () => {
      summaryApiMock
        .mockRejectedValueOnce(
          new FollowAPIError("No AI access", 402, "15001", undefined, { serverCode: 15001 }),
        )
        .mockResolvedValueOnce({ data: "Fresh" })
      await expect(generate(entryId)).rejects.toBeInstanceOf(FollowAPIError)

      expect(useSummaryStore.getState().limit).toBeNull()
      await expect(generate("entry-2")).resolves.toBe("Fresh")
    })
  })
})
