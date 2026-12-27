import type { TransactionRecord } from "./transaction-queue"
import { transactionQueue } from "./transaction-queue"

interface HeldRowsOptions<T> {
  /** Which own changes override the rows, and the ids of what each is about */
  getIds: (record: TransactionRecord) => string[]
  overlayKey: (id: string) => string
  /** Nothing overrides these any more: they are how it is on the server */
  release: (rows: ReadonlyMap<string, T>) => void
}

/**
 * What the change log says about something that a change of this device overrides: a mark or a
 * star that was not sent yet, or that the log has not reached.
 *
 * It is shown once the own change is over. When the log has reached that change, its own row or
 * whatever came after it was the last to be held, so a newer change of another device is not
 * lost, also when the log brings both at once or is faster than the answer to the own change.
 * When the server refuses the own change, what others did meanwhile is there.
 */
export const createHeldRows = <T>({ getIds, overlayKey, release }: HeldRowsOptions<T>) => {
  const rows = new Map<string, T>()

  const releaseRows = ({ records }: { records: TransactionRecord[] }) => {
    if (rows.size === 0) return
    const overlays = transactionQueue.getOverlays()
    const released = new Map<string, T>()
    for (const id of records.flatMap((record) => getIds(record))) {
      if (!rows.has(id) || overlays.has(overlayKey(id))) continue
      released.set(id, rows.get(id)!)
      rows.delete(id)
    }
    if (released.size > 0) release(released)
  }
  transactionQueue.onSettled(releaseRows)
  transactionQueue.onFailure(releaseRows)

  return {
    /** Keep a row back if an own change overrides it. Returns whether that is so. */
    hold(id: string, row: T) {
      if (!transactionQueue.getOverlays().has(overlayKey(id))) return false
      rows.set(id, row)
      return true
    },
    clear() {
      rows.clear()
    },
  }
}
