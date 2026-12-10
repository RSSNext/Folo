import { Button } from "@follow/components/ui/button/index.js"
import { Checkbox } from "@follow/components/ui/checkbox/index.jsx"
import { Input } from "@follow/components/ui/input/index.js"
import { ScrollArea } from "@follow/components/ui/scroll-area/index.js"
import { Tooltip, TooltipContent, TooltipTrigger } from "@follow/components/ui/tooltip/index.jsx"
import { getFeedById } from "@follow/store/feed/getter"
import { getAllFeedSubscription } from "@follow/store/subscription/getter"
import { subscriptionSyncService } from "@follow/store/subscription/store"
import { cn } from "@follow/utils/utils"
import type { ExtractResponseData, SubscriptionParseOpmlResponse } from "@follow-app/client-sdk"
import { useMutation } from "@tanstack/react-query"
import Fuse from "fuse.js"
import { useCallback, useMemo, useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import { toast } from "sonner"

import { useIsPaymentEnabled } from "~/atoms/server-configs"
import { useCurrentModal } from "~/components/ui/modal/stacked/hooks"
import { followClient } from "~/lib/api-client"
import { toastFetchError } from "~/lib/error-parser"
import { openPlanPage } from "~/modules/plan-upgrade/plan-selection"

import type { OpmlImportResult } from "./opml-import"
import { addFollowedToImportResult, splitFollowedOpmlItems } from "./opml-import"
import type { ParsedFeedItem } from "./types"

const getFollowedFeedIdByUrl = () => {
  const feedIdByUrl = new Map<string, string>()
  for (const { feedId } of getAllFeedSubscription()) {
    const url = getFeedById(feedId)?.url
    if (feedId && url) feedIdByUrl.set(url, feedId)
  }
  return feedIdByUrl
}

export const OpmlSelectionModal = ({
  parsedData,

  file,
}: {
  parsedData: ExtractResponseData<SubscriptionParseOpmlResponse>

  file: File
}) => {
  const { dismiss } = useCurrentModal()

  const importMutation = useMutation({
    mutationFn: async (selectedItems: ParsedFeedItem[]): Promise<OpmlImportResult> => {
      const { followed, rest } = splitFollowedOpmlItems(selectedItems, getFollowedFeedIdByUrl())
      // Nothing new to import, and the server fails on an import without a new feed
      if (rest.length === 0) {
        return { successfulItems: [], conflictItems: followed, parsedErrorItems: [] }
      }

      const formData = new FormData()

      formData.append("file", file)
      formData.append("items", JSON.stringify(selectedItems.map((i) => i.url)))

      const { data } = await followClient.api.subscriptions.import(formData)

      return addFollowedToImportResult(data, followed)
    },
    onSuccess: (data) => {
      // The import is logged per feed, so the delta feed delivers exactly what was added.
      void subscriptionSyncService.refresh(undefined, { afterServerChange: true })

      const { successfulItems, conflictItems, parsedErrorItems } = data

      if (parsedErrorItems.length > 0) {
        toast.warning(t("discover.import.import_completed_with_issues"), {
          description: (
            <Trans
              ns="app"
              i18nKey="discover.import.result"
              components={{
                SuccessfulNum: <NumberDisplay value={successfulItems.length} />,
                ConflictNum: <NumberDisplay value={conflictItems.length} />,
                ErrorNum: <NumberDisplay value={parsedErrorItems.length} />,
                br: <br />,
              }}
            />
          ),
          duration: 5000,
        })
      } else {
        dismiss()
        // Show success if everything went well
        toast.success(t("discover.import.import_successful"), {
          description: (
            <Trans
              ns="app"
              i18nKey="discover.import.result"
              components={{
                SuccessfulNum: <NumberDisplay value={successfulItems.length} />,
                ConflictNum: <NumberDisplay value={conflictItems.length} />,
                ErrorNum: <NumberDisplay value={parsedErrorItems.length} />,
                br: <br />,
              }}
            />
          ),
          duration: 5000,
        })
      }
    },
    async onError(err) {
      toastFetchError(err)
    },
  })

  const { t } = useTranslation()
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedItems, setSelectedItems] = useState<Set<string>>(
    () => new Set(parsedData.subscriptions.map((_, index) => index.toString())),
  )

  const fuse = useMemo(() => {
    return new Fuse(parsedData.subscriptions, {
      keys: [
        { name: "title", weight: 0.7 },
        { name: "url", weight: 0.2 },
        { name: "category", weight: 0.1 },
      ],
      threshold: 0.3,
      includeMatches: true,
      minMatchCharLength: 2,
    })
  }, [parsedData.subscriptions])

  const filteredSubscriptions = useMemo(() => {
    if (!searchQuery.trim()) {
      return parsedData.subscriptions.map((item, index) => ({ item, refIndex: index }))
    }

    return fuse.search(searchQuery).map((result) => ({
      item: result.item,
      refIndex: result.refIndex,
    }))
  }, [fuse, searchQuery, parsedData.subscriptions])

  const selectedCount = selectedItems.size
  const isQuotaExceeded = selectedCount > parsedData.remaining
  const isPaymentEnabled = useIsPaymentEnabled()
  const quotaWarningThreshold = Math.max(1, Math.floor(parsedData.remaining * 0.8)) // 80% of quota

  const toggleItem = useCallback((index: string) => {
    setSelectedItems((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(index)) {
        newSet.delete(index)
      } else {
        newSet.add(index)
      }
      return newSet
    })
  }, [])

  const toggleAll = useCallback(
    (checked: boolean) => {
      if (checked) {
        // Select all filtered items, but respect quota
        const filteredIndices = filteredSubscriptions.map(({ refIndex }) => refIndex.toString())
        setSelectedItems((prev) => {
          const newSet = new Set(prev)

          // If we would exceed quota, only select up to the remaining limit
          let addedCount = 0
          for (const index of filteredIndices) {
            if (newSet.size + addedCount >= parsedData.remaining) {
              break
            }
            if (!newSet.has(index)) {
              addedCount++
            }
            newSet.add(index)
          }
          return newSet
        })
      } else {
        // Deselect all filtered items - no quota restrictions for deselection
        const filteredIndices = new Set(
          filteredSubscriptions.map(({ refIndex }) => refIndex.toString()),
        )
        setSelectedItems((prev) => {
          const newSet = new Set(prev)
          filteredIndices.forEach((index) => newSet.delete(index))
          return newSet
        })
      }
    },
    [filteredSubscriptions, parsedData.remaining],
  )

  const handleImport = useCallback(() => {
    const selected = parsedData.subscriptions.filter((_, index) =>
      selectedItems.has(index.toString()),
    )
    importMutation.mutate(selected)
  }, [parsedData.subscriptions, selectedItems, importMutation])

  // Calculate selection states for filtered items
  const filteredSelectedCount = filteredSubscriptions.filter(({ refIndex }) =>
    selectedItems.has(refIndex.toString()),
  ).length

  const allFilteredSelected =
    filteredSelectedCount === filteredSubscriptions.length && filteredSubscriptions.length > 0
  const someFilteredSelected =
    filteredSelectedCount > 0 && filteredSelectedCount < filteredSubscriptions.length

  return (
    <div className="flex h-full max-w-full flex-col">
      <div className="mb-4">
        <h3 className="mb-2 text-lg font-semibold">
          {t("discover.import.select_feeds_to_import")}
        </h3>
        <p className="text-sm text-text-secondary">
          {t("discover.import.select_feeds_description")}
        </p>
      </div>

      {/* Quota Status */}
      <div
        className={cn(
          "mb-4 flex items-center justify-between rounded-lg border border-border bg-background px-3 py-2",
          isQuotaExceeded
            ? "border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950"
            : selectedCount >= quotaWarningThreshold
              ? "border-yellow-200 bg-yellow-50 dark:border-yellow-800 dark:bg-yellow-950"
              : "border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-950",
        )}
      >
        <div className="flex items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <div
                className={cn(
                  "flex size-4 items-center justify-center rounded-full",
                  isQuotaExceeded
                    ? "text-red"
                    : selectedCount >= quotaWarningThreshold
                      ? "text-yellow"
                      : "text-green",
                )}
              >
                <i
                  className={cn(
                    isQuotaExceeded
                      ? "i-mgc-close-cute-re"
                      : selectedCount >= quotaWarningThreshold
                        ? "i-mgc-warning-cute-re"
                        : "i-mgc-check-circle-cute-re",
                  )}
                />
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {isQuotaExceeded ? (
                <p>{t("discover.import.quota_exceeded_warning")}</p>
              ) : selectedCount >= quotaWarningThreshold ? (
                <p>
                  {t("discover.import.quota_warning", {
                    remaining: parsedData.remaining - selectedCount,
                  })}
                </p>
              ) : (
                <p>
                  {t("discover.import.remaining_quota", {
                    remaining: parsedData.remaining - selectedCount,
                  })}
                </p>
              )}
            </TooltipContent>
          </Tooltip>
          <span className="text-sm font-medium">
            {t("discover.import.quota_status")} {selectedCount}/{parsedData.remaining}
          </span>
        </div>
      </div>

      {/* Search Input */}
      <div className="mb-4">
        <Input
          placeholder={t("discover.import.search_feeds_placeholder")}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="w-full"
        />
      </div>

      <label
        className="mb-4 flex items-center gap-3 rounded-lg px-1 py-2"
        htmlFor="select-all-filtered-feeds"
      >
        <Checkbox
          id="select-all-filtered-feeds"
          checked={allFilteredSelected}
          onCheckedChange={toggleAll}
          indeterminate={someFilteredSelected}
        />
        <span className="font-medium">
          {searchQuery.trim() ? (
            <>
              {t("discover.import.select_all_filtered")} ({filteredSelectedCount}/
              {filteredSubscriptions.length})
              {filteredSubscriptions.length < parsedData.subscriptions.length && (
                <span className="ml-1 text-text-secondary">
                  {t("discover.import.total_count", { total: parsedData.subscriptions.length })}
                </span>
              )}
            </>
          ) : (
            <>
              {t("discover.import.select_all_feeds")} ({selectedItems.size}/
              {parsedData.subscriptions.length})
            </>
          )}
        </span>
      </label>

      <ScrollArea.ScrollArea rootClassName="-mx-4 flex-1 px-2">
        <div className="space-y-2">
          {filteredSubscriptions.length === 0 && searchQuery.trim() ? (
            <div className="py-8 text-center text-text-secondary">
              {t("discover.import.no_feeds_found")}
            </div>
          ) : (
            filteredSubscriptions.map(({ item, refIndex }) => {
              const isSelected = selectedItems.has(refIndex.toString())

              const wouldExceedQuota = !isSelected && selectedCount >= parsedData.remaining

              return (
                <div
                  key={`${item.url}-${refIndex}`}
                  className={cn(
                    "flex cursor-button items-center gap-3 rounded-lg border p-3 transition-colors hover:bg-material-medium",
                    isSelected ? "border-material-thick bg-material-thick" : "border-background",
                    wouldExceedQuota && "cursor-not-allowed opacity-50",
                  )}
                  onClick={() => !wouldExceedQuota && toggleItem(refIndex.toString())}
                >
                  <Checkbox checked={isSelected} disabled={wouldExceedQuota} />
                  <div className="min-w-0 flex-1 shrink">
                    <div className="truncate font-medium">
                      {item.title || t("discover.import.untitled_feed")}
                    </div>
                    <div className="truncate text-sm text-text-secondary">{item.url}</div>
                    {item.category && (
                      <div className="mt-1 text-xs text-text-secondary opacity-80">
                        {item.category}
                      </div>
                    )}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </ScrollArea.ScrollArea>

      <div className="mt-4 flex justify-end gap-3">
        <Button variant="outline" onClick={dismiss} disabled={importMutation.isPending}>
          {t("words.cancel", { ns: "common" })}
        </Button>
        {isQuotaExceeded && isPaymentEnabled && (
          <Button
            variant="outline"
            onClick={() => {
              dismiss()
              openPlanPage({ source: "opml_import" })
            }}
          >
            {t("upgrade.cta.more_room", { ns: "settings" })}
          </Button>
        )}
        <Button
          onClick={handleImport}
          disabled={selectedItems.size === 0 || isQuotaExceeded || importMutation.isPending}
          isLoading={importMutation.isPending}
        >
          {t("words.import")} ({selectedItems.size})
          {isQuotaExceeded && (
            <span className="ml-1 text-xs">- {t("discover.import.quota_exceeded")}</span>
          )}
        </Button>
      </div>
    </div>
  )
}

const NumberDisplay = ({ value }) => <span className="font-bold text-text">{value ?? 0}</span>
