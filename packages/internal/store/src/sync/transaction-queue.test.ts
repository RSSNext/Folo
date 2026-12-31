import { FollowAPIError } from "@follow-app/client-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { syncApiContext } from "../context"
import {
  clearAccountInSession,
  getLocalDataOwner,
  invalidateSessionUser,
  registerSessionVerifier,
  startSessionCheck,
} from "./account"
import { trackServerTime } from "./server-clock"
import type { SyncEngineHandle } from "./sync-status"
import { registerSyncEngine, setSyncEngineActive } from "./sync-status"
import type { TransactionKind, TransactionPersistContext } from "./transaction-queue"
import { classifyTransactionError, transactionQueue } from "./transaction-queue"
import type { SyncAction, SyncAPI } from "./types"

const {
  outboxRows,
  outboxInsertMock,
  outboxDeleteManyMock,
  outboxGetAllMock,
  outboxResetMock,
  outboxSetPayloadMock,
  syncMeta,
} = vi.hoisted(() => {
  const outboxRows: Array<{
    id: string
    kind: string
    payload: unknown
    createdAt: Date
    userId?: string | null
  }> = []
  return {
    outboxRows,
    outboxInsertMock: vi.fn(async (row: (typeof outboxRows)[number]) => {
      outboxRows.push(row)
    }),
    outboxDeleteManyMock: vi.fn(async (ids: string[]) => {
      for (const id of ids) {
        const index = outboxRows.findIndex((row) => row.id === id)
        if (index !== -1) outboxRows.splice(index, 1)
      }
    }),
    outboxGetAllMock: vi.fn(async () => [...outboxRows]),
    outboxResetMock: vi.fn(async () => {
      outboxRows.length = 0
    }),
    outboxSetPayloadMock: vi.fn(async (id: string, payload: unknown) => {
      const row = outboxRows.find((row) => row.id === id)
      if (row) row.payload = payload
    }),
    syncMeta: new Map<string, string>(),
  }
})

vi.mock("@follow/database/services/sync-meta", () => ({
  SyncMetaService: {
    get: vi.fn(async (key: string) => syncMeta.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      syncMeta.set(key, value)
    }),
    delete: vi.fn(async (key: string) => {
      syncMeta.delete(key)
    }),
    reset: vi.fn(async () => {}),
  },
}))

vi.mock("@follow/database/services/sync-transaction", () => ({
  SyncTransactionService: {
    insert: outboxInsertMock,
    deleteMany: outboxDeleteManyMock,
    getAll: outboxGetAllMock,
    reset: outboxResetMock,
    setPayload: outboxSetPayloadMock,
  },
}))

type CounterPayload = { key: string; delta: number }

const counters: Record<string, number> = {}
const persisted: Record<string, number> = {}

const createCounterKind = (
  overrides: Partial<TransactionKind<CounterPayload, unknown>> = {},
): TransactionKind<CounterPayload, unknown> => ({
  kind: "test.counter",
  apply: ({ key, delta }) => {
    counters[key] = (counters[key] ?? 0) + delta
  },
  rollback: ({ key, delta }) => {
    counters[key] = (counters[key] ?? 0) - delta
  },
  execute: vi.fn(async () => {}),
  persist: async (payloads) => {
    for (const { key, delta } of payloads) {
      persisted[key] = (persisted[key] ?? 0) + delta
    }
  },
  batchKey: ({ key }) => key,
  overlays: ({ key, delta }) => [{ key: `counter:${key}`, value: delta }],
  rebaseUnread: ({ key, delta }, counts) => {
    counts[key] = (counts[key] ?? 0) + delta
  },
  ...overrides,
})

const flushMicrotasks = () => vi.advanceTimersByTimeAsync(0)

/** What expo/fetch rejects with on a device without a connection. */
const offlineError = () =>
  new Error("fetch failed: UnexpectedException: The Internet connection appears to be offline.")

/** The session endpoint answered for the current credentials. */
const signInAs = (userId: string | null) => startSessionCheck().confirm(userId)

/** A fresh launch: nobody owns the local data and the session is unknown. */
const launch = () => {
  clearAccountInSession()
  registerSessionVerifier(async () => {})
}

// Stands in for the window: the queue attaches its listeners once, on the first restore.
const windowEvents = new EventTarget()
beforeAll(() => {
  vi.stubGlobal("addEventListener", windowEvents.addEventListener.bind(windowEvents))
})
afterAll(() => {
  vi.unstubAllGlobals()
})

const setNavigatorOnline = (online: boolean | undefined) => {
  if (online === undefined) {
    delete (navigator as { onLine?: boolean }).onLine
    return
  }
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => online,
  })
}

describe("transactionQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    transactionQueue.clearInSession()
    launch()
    signInAs("user-1")
    outboxRows.length = 0
    syncMeta.clear()
    for (const key of Object.keys(counters)) delete counters[key]
    for (const key of Object.keys(persisted)) delete persisted[key]
    vi.clearAllMocks()
  })

  afterEach(() => {
    transactionQueue.clearInSession()
    setSyncEngineActive(false)
    vi.useRealTimers()
  })

  it("applies optimistically, records the intent, then sends and persists it", async () => {
    const kind = createCounterKind()

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })

    expect(counters.a).toBe(1)
    expect(outboxRows).toHaveLength(1)
    expect(kind.execute).not.toHaveBeenCalled()
    expect(persisted.a).toBeUndefined()

    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    expect(kind.execute).toHaveBeenCalledTimes(1)
    expect(persisted.a).toBe(1)
    expect(outboxRows).toHaveLength(0)
  })

  it("batches adjacent transactions with the same batch key and keeps order across keys", async () => {
    const kind = createCounterKind()

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await transactionQueue.enqueue(kind, { key: "a", delta: 2 })
    await transactionQueue.enqueue(kind, { key: "b", delta: 5 })
    await transactionQueue.enqueue(kind, { key: "a", delta: 3 })

    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    const calls = (kind.execute as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])
    expect(calls).toEqual([
      [
        { key: "a", delta: 1 },
        { key: "a", delta: 2 },
      ],
      [{ key: "b", delta: 5 }],
      [{ key: "a", delta: 3 }],
    ])
    expect(persisted).toEqual({ a: 6, b: 5 })
  })

  it("retries transient failures with backoff and keeps the optimistic state", async () => {
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new FollowAPIError("boom", 503))
      .mockResolvedValue(undefined)
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100)
    await flushMicrotasks()

    expect(execute).toHaveBeenCalledTimes(1)
    expect(counters.a).toBe(1)
    expect(transactionQueue.getPendingCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()
    expect(execute).toHaveBeenCalledTimes(2)
    expect(transactionQueue.getPendingCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(2000)
    await transactionQueue.whenIdle()
    expect(execute).toHaveBeenCalledTimes(3)
    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(persisted.a).toBe(1)
  })

  it("rolls back and drops the transaction when the server rejects it", async () => {
    const execute = vi.fn().mockRejectedValue(new FollowAPIError("nope", 422))
    const kind = createCounterKind({ execute })
    const failures: unknown[] = []
    const unsubscribe = transactionQueue.onFailure((event) =>
      failures.push(event.records.map((record) => record.payload)),
    )

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await transactionQueue.enqueue(kind, { key: "a", delta: 2 })
    expect(counters.a).toBe(3)

    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    expect(counters.a).toBe(0)
    expect(persisted.a).toBeUndefined()
    expect(outboxRows).toHaveLength(0)
    // One report for the batch the server rejected.
    expect(failures).toEqual([
      [
        { key: "a", delta: 1 },
        { key: "a", delta: 2 },
      ],
    ])
    unsubscribe()
  })

  it("does not report a rejection that needs no word", async () => {
    const execute = vi.fn().mockRejectedValue(new FollowAPIError("It is gone", 404))
    const isSilentRejection = (error: unknown) => (error as FollowAPIError).status === 404
    const kind = createCounterKind({ execute, isSilentRejection })
    const onFailure = vi.fn()
    const stopListening = transactionQueue.onFailure(onFailure)

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await transactionQueue.flush()
    expect(counters.a).toBe(0)
    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(onFailure).not.toHaveBeenCalled()

    execute.mockRejectedValue(new FollowAPIError("nope", 422))
    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await transactionQueue.flush()
    stopListening()
    expect(onFailure).toHaveBeenCalledTimes(1)
  })

  describe("a transaction that only brings errors of the server", () => {
    const MINUTE = 60_000
    const broken = new FollowAPIError("Internal error", 500)

    it("is given up after an hour, and lets the next one through", async () => {
      const kind = createCounterKind({
        execute: vi.fn().mockRejectedValue(broken),
        canBeGivenUp: true,
      })
      const next = createCounterKind({ kind: "test.next" })
      const onFailure = vi.fn()
      const stopListening = transactionQueue.onFailure(onFailure)
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await transactionQueue.enqueue(next, { key: "b", delta: 1 })

      await vi.advanceTimersByTimeAsync(59 * MINUTE)
      expect(counters.a).toBe(1)
      expect(next.execute).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(3 * MINUTE)
      stopListening()
      expect(counters).toEqual({ a: 0, b: 1 })
      expect(next.execute).toHaveBeenCalledTimes(1)
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: broken }))
      expect(transactionQueue.getPendingCount()).toBe(0)
    })

    it("is given up although the app was started again meanwhile", async () => {
      const kind = createCounterKind({
        execute: vi.fn().mockRejectedValue(broken),
        canBeGivenUp: true,
      })
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await vi.advanceTimersByTimeAsync(40 * MINUTE)

      transactionQueue.clearInSession()
      launch()
      signInAs("user-1")
      await transactionQueue.restore()
      await vi.advanceTimersByTimeAsync(22 * MINUTE)
      expect(transactionQueue.getPendingCount()).toBe(0)
    })

    it.each([
      {
        name: "when it got another answer in between",
        interrupt: async (execute: ReturnType<typeof vi.fn>) => {
          execute.mockRejectedValueOnce(new FollowAPIError("Too many", 429))
        },
      },
      {
        name: "when it got no answer in between",
        interrupt: async (execute: ReturnType<typeof vi.fn>) => {
          execute.mockRejectedValueOnce(offlineError())
        },
      },
      {
        name: "when the change log could not be fetched either",
        interrupt: () => transactionQueue.forgetServerErrors(),
      },
    ])("has a new hour $name", async ({ interrupt }) => {
      const execute = vi.fn().mockRejectedValue(broken)
      const kind = createCounterKind({ execute, canBeGivenUp: true })
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await vi.advanceTimersByTimeAsync(50 * MINUTE)
      await interrupt(execute)

      await vi.advanceTimersByTimeAsync(55 * MINUTE)
      expect(transactionQueue.getPendingCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(10 * MINUTE)
      expect(transactionQueue.getPendingCount()).toBe(0)
    })

    it("is sent for as long as it takes if it must not be given up", async () => {
      const kind = createCounterKind({ execute: vi.fn().mockRejectedValue(broken) })
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE)
      expect(counters.a).toBe(1)
      expect(transactionQueue.getPendingCount()).toBe(1)
    })
  })

  describe("before a request that must not overtake a transaction", () => {
    const isCounter = ({ kind }: { kind: string }) => kind === "test.counter"

    it("sends it at once, also when it was to wait for the next try", async () => {
      const execute = vi.fn().mockRejectedValueOnce(offlineError()).mockResolvedValue(undefined)
      await transactionQueue.enqueue(createCounterKind({ execute }), { key: "a", delta: 1 })
      await transactionQueue.flush()
      expect(transactionQueue.getPendingCount()).toBe(1)

      await transactionQueue.sendFirst(isCounter)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(transactionQueue.getPendingCount()).toBe(0)
    })

    it("fails if it gets no answer, and goes on when it is refused", async () => {
      const execute = vi.fn().mockRejectedValue(offlineError())
      await transactionQueue.enqueue(createCounterKind({ execute }), { key: "a", delta: 1 })
      await expect(transactionQueue.sendFirst(isCounter)).rejects.toThrow("fetch failed")
      expect(transactionQueue.getPendingCount()).toBe(1)

      execute.mockRejectedValue(new FollowAPIError("nope", 422))
      await transactionQueue.sendFirst(isCounter)
      expect(transactionQueue.getPendingCount()).toBe(0)
    })

    it("does not wait for others", async () => {
      const execute = vi.fn().mockRejectedValue(offlineError())
      const kind = createCounterKind({ kind: "test.other", execute })
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await transactionQueue.sendFirst(isCounter)
      expect(execute).not.toHaveBeenCalled()
    })
  })

  it("pauses on 401 and resumes when asked", async () => {
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new FollowAPIError("auth", 401))
      .mockResolvedValue(undefined)
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100)
    await flushMicrotasks()

    expect(execute).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(transactionQueue.getPendingCount()).toBe(1)

    transactionQueue.resume()
    await transactionQueue.whenIdle()
    expect(execute).toHaveBeenCalledTimes(2)
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("does not send while offline and flushes once back online", async () => {
    const kind = createCounterKind()
    setNavigatorOnline(false)

    try {
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await vi.advanceTimersByTimeAsync(100)
      await flushMicrotasks()
      expect(kind.execute).not.toHaveBeenCalled()
      expect(counters.a).toBe(1)

      setNavigatorOnline(true)
      transactionQueue.resume()
      await transactionQueue.whenIdle()
      expect(kind.execute).toHaveBeenCalledTimes(1)
    } finally {
      setNavigatorOnline(undefined)
    }
  })

  it("replays the outbox on restore before sending it", async () => {
    const kind = createCounterKind()
    transactionQueue.register(kind)
    outboxRows.push(
      { id: "t1", kind: kind.kind, payload: { key: "a", delta: 2 }, createdAt: new Date(1) },
      { id: "t2", kind: "test.unknown", payload: {}, createdAt: new Date(2) },
    )

    await transactionQueue.restore()

    expect(counters.a).toBe(2)
    expect(outboxDeleteManyMock).toHaveBeenCalledWith(["t2"])
    expect(transactionQueue.getPendingCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()
    expect(kind.execute).toHaveBeenCalledWith([{ key: "a", delta: 2 }], expect.anything())
    expect(persisted.a).toBe(2)
  })

  it("exposes overlays while pending and during the ack grace window", async () => {
    const kind = createCounterKind({ ackGraceMs: 1000 })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    expect(transactionQueue.getOverlays().get("counter:a")).toBe(1)

    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()
    expect(transactionQueue.getOverlays().get("counter:a")).toBe(1)

    await vi.advanceTimersByTimeAsync(1001)
    expect(transactionQueue.getOverlays().get("counter:a")).toBeUndefined()
  })

  it("releases overlays once the sync engine applied the transaction's sync id", async () => {
    const kind = createCounterKind({
      execute: vi.fn(async () => ({ lastSyncId: 42 })),
      syncIdOf: (result) => (result as { lastSyncId?: number }).lastSyncId,
      ackGraceMs: 60_000,
    })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()
    expect(transactionQueue.getOverlays().get("counter:a")).toBe(1)

    transactionQueue.markSynced(41)
    expect(transactionQueue.getOverlays().get("counter:a")).toBe(1)

    transactionQueue.markSynced(42)
    expect(transactionQueue.getOverlays().get("counter:a")).toBeUndefined()
  })

  it("keeps rebasing an acknowledged transaction until the change log caught up, then reports it settled", async () => {
    setSyncEngineActive(true)
    const persistContexts: TransactionPersistContext[] = []
    const kind = createCounterKind({
      execute: vi.fn(async () => ({ lastSyncId: 42 })),
      syncIdOf: (result) => (result as { lastSyncId?: number }).lastSyncId,
      persist: async (_payloads, _result, context) => {
        persistContexts.push(context)
      },
    })
    const settled = vi.fn()
    const stopListening = transactionQueue.onSettled(settled)

    await transactionQueue.enqueue(kind, { key: "a", delta: -1 })
    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    expect(persistContexts).toEqual([{ awaitsSync: true, isInLog: false, isLogged: true }])
    const beforeSync = { a: 5 }
    transactionQueue.rebaseUnreadCounts(beforeSync)
    expect(beforeSync).toEqual({ a: 4 })
    // The ordinary grace period does not release it: only the change log knows the real effect.
    await vi.advanceTimersByTimeAsync(60_000)
    transactionQueue.rebaseUnreadCounts(beforeSync)
    expect(beforeSync).toEqual({ a: 3 })
    expect(settled).not.toHaveBeenCalled()

    transactionQueue.markSynced(42)

    expect(settled).toHaveBeenCalledTimes(1)
    expect(
      settled.mock.calls[0]![0].records.map((record: { kind: string }) => record.kind),
    ).toEqual(["test.counter"])
    const afterSync = { a: 5 }
    transactionQueue.rebaseUnreadCounts(afterSync)
    expect(afterSync).toEqual({ a: 5 })

    stopListening()
  })

  it("stops rebasing an acknowledged transaction that an unread snapshot already counts", async () => {
    setSyncEngineActive(true)
    const kind = createCounterKind({
      execute: vi.fn(async () => ({ lastSyncId: 42 })),
      syncIdOf: (result) => (result as { lastSyncId?: number }).lastSyncId,
    })

    await transactionQueue.enqueue(kind, { key: "a", delta: -1 })
    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    // A snapshot from before the change does not count it.
    expect(transactionQueue.markUnreadSnapshot(41)).toBe(false)
    const before = { a: 5 }
    transactionQueue.rebaseUnreadCounts(before)
    expect(before).toEqual({ a: 4 })

    // One that reflects its id does: the change is not taken off it again.
    expect(transactionQueue.markUnreadSnapshot(45)).toBe(true)
    const after = { a: 4 }
    transactionQueue.rebaseUnreadCounts(after)
    expect(after).toEqual({ a: 4 })
    // Its overlays wait for the change log as before.
    expect(transactionQueue.getOverlays().get("counter:a")).toBe(-1)
    expect(transactionQueue.markUnreadSnapshot(44)).toBe(false)
  })

  describe("tells whether the change log has brought a transaction when it is answered", () => {
    const createKind = (syncId: number | undefined, meanwhile = () => {}) => {
      const persist = vi.fn()
      const kind = createCounterKind({
        execute: async () => {
          meanwhile()
          return { syncId }
        },
        syncIdOf: (result) => (result as { syncId?: number }).syncId,
        persist,
      })
      return { kind, isInLog: () => persist.mock.lastCall![2].isInLog }
    }

    beforeEach(() => {
      setSyncEngineActive(true)
      transactionQueue.markSynced(40)
    })

    it.each([
      { name: "a pull was faster", syncId: 41, synced: 42, expected: true },
      { name: "the log is still to bring it", syncId: 43, synced: 42, expected: false },
      {
        name: "nothing was logged, and the log went on",
        syncId: 40,
        synced: 41,
        expected: true,
      },
      { name: "nothing was logged, and it did not", syncId: 40, synced: 40, expected: false },
      {
        name: "there is no id, and the log went on",
        syncId: undefined,
        synced: 41,
        expected: true,
      },
      { name: "there is no id, and it did not", syncId: undefined, synced: 40, expected: false },
    ])("$name", async ({ syncId, synced, expected }) => {
      const { kind, isInLog } = createKind(syncId, () => transactionQueue.markSynced(synced))
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await transactionQueue.flush()
      expect(isInLog()).toBe(expected)
    })

    it("going by the last try, as that found nothing to change any more", async () => {
      const execute = vi.fn().mockRejectedValueOnce(offlineError()).mockResolvedValue({})
      const persist = vi.fn()
      const kind = createCounterKind({ execute, syncIdOf: () => undefined, persist })
      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await transactionQueue.flush()
      transactionQueue.markSynced(42)
      transactionQueue.resume()
      await transactionQueue.flush()
      expect(persist.mock.lastCall![2].isInLog).toBe(false)
    })

    it("only once nothing of it is being applied any more", async () => {
      let apply!: () => void
      const applied = new Promise<void>((resolve) => (apply = resolve))
      registerSyncEngine({ whenApplied: () => applied } as unknown as SyncEngineHandle)
      const { kind, isInLog } = createKind(41)
      try {
        await transactionQueue.enqueue(
          { ...kind, rebaseSubscriptions: () => {} },
          { key: "a", delta: 1 },
        )
        const flushed = transactionQueue.flush()
        await flushMicrotasks()
        // It is on its way for as long
        const withdrawn = transactionQueue.withdraw(() => true)
        transactionQueue.markSynced(42)
        const areInLog = Promise.all([transactionQueue.isInLog(43), transactionQueue.isInLog(44)])
        transactionQueue.markSynced(43)
        apply()
        await flushed
        expect(isInLog()).toBe(true)
        expect(await withdrawn).toBe("answered")
        expect(await areInLog).toEqual([true, false])
      } finally {
        registerSyncEngine(null)
      }
    })
  })

  describe("a transaction that is taken back", () => {
    const isConcerned = ({ payload }: { payload: unknown }) =>
      (payload as CounterPayload).key === "a"
    const onFailure = vi.fn()
    let stopListening: () => void
    beforeEach(() => {
      stopListening = transactionQueue.onFailure(onFailure)
      return () => stopListening()
    })

    it("is as if it had never been made, unless the server has it", async () => {
      const execute = vi.fn().mockRejectedValue(offlineError())
      const kind = createCounterKind({ execute })
      expect(await transactionQueue.withdraw(isConcerned)).toBe("answered")

      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      expect(await transactionQueue.withdraw(isConcerned)).toBe("unsent")
      expect(counters).toEqual({ a: 0 })

      await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
      await transactionQueue.enqueue(kind, { key: "b", delta: 1 })
      await transactionQueue.flush()
      // The server may have it all the same, as may one that an earlier session has left
      expect(await transactionQueue.withdraw(isConcerned)).toBe("sent")
      transactionQueue.register(kind)
      outboxRows.unshift({
        id: "left",
        kind: kind.kind,
        payload: { key: "a", delta: 0 },
        createdAt: new Date(),
        userId: "user-1",
      })
      transactionQueue.clearInSession()
      counters.b = 0
      await transactionQueue.restore()
      expect(await transactionQueue.withdraw(isConcerned)).toBe("sent")
      expect(counters).toEqual({ a: 0, b: 1 })
      expect(outboxRows.map(({ payload }) => payload)).toEqual([{ key: "b", delta: 1 }])

      execute.mockReset().mockResolvedValue({})
      await vi.advanceTimersByTimeAsync(5000)
      expect(execute.mock.calls).toEqual([[[{ key: "b", delta: 1 }], expect.anything()]])
      // Nothing was refused
      expect(onFailure).not.toHaveBeenCalled()
    })
  })

  it.each([
    { name: "the engine is already past the acknowledged sync id", lastSyncId: 42 },
    { name: "there is no sync id, as the server logged nothing", lastSyncId: undefined },
  ])("settles at once when $name", async ({ lastSyncId }) => {
    setSyncEngineActive(true)
    transactionQueue.markSynced(50)
    const kind = createCounterKind({
      execute: vi.fn(async () => ({ lastSyncId })),
      syncIdOf: (result) => (result as { lastSyncId?: number }).lastSyncId,
    })
    const settled = vi.fn()
    const stopListening = transactionQueue.onSettled(settled)

    await transactionQueue.enqueue(kind, { key: "a", delta: -1 })
    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    expect(settled).toHaveBeenCalledTimes(1)
    expect(transactionQueue.getOverlays().get("counter:a")).toBeUndefined()
    stopListening()
  })

  it("does not rebase acknowledged transactions when no change log will follow", async () => {
    const persistContexts: TransactionPersistContext[] = []
    const kind = createCounterKind({
      execute: vi.fn(async () => ({ lastSyncId: 42 })),
      syncIdOf: (result) => (result as { lastSyncId?: number }).lastSyncId,
      persist: async (_payloads, _result, context) => {
        persistContexts.push(context)
      },
    })

    await transactionQueue.enqueue(kind, { key: "a", delta: -1 })
    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    // The engine is not running, so the kind commits its prediction itself.
    expect(persistContexts).toEqual([{ awaitsSync: false, isInLog: false, isLogged: true }])
    const counts = { a: 5 }
    transactionQueue.rebaseUnreadCounts(counts)
    expect(counts).toEqual({ a: 5 })
    expect(transactionQueue.getOverlays().get("counter:a")).toBe(-1)
  })

  it("keeps the overlays of a change sent outside the queue until the change log caught up", async () => {
    setSyncEngineActive(true)
    const acknowledged = vi.fn()
    const settled = vi.fn()
    const stopAcknowledged = transactionQueue.onAcknowledged(acknowledged)
    const stopSettled = transactionQueue.onSettled(settled)
    const kind = {
      kind: "test.confirmed",
      overlays: ({ key }: CounterPayload) => [{ key: `confirmed:${key}`, value: key }],
    }

    transactionQueue.trackAcknowledged(kind, { key: "a", delta: 1 }, 42)

    expect(acknowledged).toHaveBeenCalledTimes(1)
    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(outboxRows).toHaveLength(0)
    expect(transactionQueue.getOverlays().get("confirmed:a")).toBe("a")
    // Only the change log ends it, not the ordinary grace period.
    await vi.advanceTimersByTimeAsync(60_000)
    transactionQueue.markSynced(41)
    expect(transactionQueue.getOverlays().get("confirmed:a")).toBe("a")

    transactionQueue.markSynced(42)
    expect(transactionQueue.getOverlays().get("confirmed:a")).toBeUndefined()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled).toHaveBeenLastCalledWith({
      records: [expect.anything()],
      loggedRecords: [expect.anything()],
    })

    // A change the engine already applied is settled at once.
    transactionQueue.trackAcknowledged(kind, { key: "b", delta: 1 }, 40)
    expect(transactionQueue.getOverlays().get("confirmed:b")).toBeUndefined()

    // Without a sync id, the grace period ends it.
    transactionQueue.trackAcknowledged({ ...kind, ackGraceMs: 1000 }, { key: "c", delta: 1 })
    expect(transactionQueue.getOverlays().get("confirmed:c")).toBe("c")
    await vi.advanceTimersByTimeAsync(1001)
    expect(transactionQueue.getOverlays().get("confirmed:c")).toBeUndefined()
    // Nobody knows what came of it then
    expect(settled).toHaveBeenLastCalledWith({ records: [expect.anything()], loggedRecords: [] })

    stopAcknowledged()
    stopSettled()
  })

  it("rebases unread counts with pending transactions only", async () => {
    const execute = vi.fn(() => new Promise<void>(() => {}))
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: -1 })
    await transactionQueue.enqueue(kind, { key: "b", delta: 2 })

    const counts = { a: 5, c: 1 }
    transactionQueue.rebaseUnreadCounts(counts, new Set(["a"]))
    expect(counts).toEqual({ a: 4, c: 1 })

    const allCounts = { a: 5 }
    transactionQueue.rebaseUnreadCounts(allCounts)
    expect(allCounts).toEqual({ a: 4, b: 2 })
  })

  it("clears memory and the outbox on reset", async () => {
    const kind = createCounterKind({ execute: vi.fn(() => new Promise<void>(() => {})) })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await transactionQueue.reset()

    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(outboxResetMock).toHaveBeenCalledTimes(1)
    expect(transactionQueue.getOverlays().size).toBe(0)
  })
})

describe("transactionQueue during outages", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    transactionQueue.clearInSession()
    launch()
    signInAs("user-1")
    outboxRows.length = 0
    syncMeta.clear()
    for (const key of Object.keys(counters)) delete counters[key]
    for (const key of Object.keys(persisted)) delete persisted[key]
    vi.clearAllMocks()
  })

  afterEach(() => {
    transactionQueue.clearInSession()
    vi.useRealTimers()
  })

  it.each([
    ["the connection is gone", offlineError],
    ["the request times out", () => new FollowAPIError("timeout", 408)],
    ["the server is down", () => new FollowAPIError("unavailable", 503)],
  ])("keeps the change and its outbox row while %s, then sends it once", async (_, error) => {
    let reachable = false
    const execute = vi.fn(async () => {
      if (!reachable) throw error()
    })
    const kind = createCounterKind({ execute })
    const failures = vi.fn()
    const stopListening = transactionQueue.onFailure(failures)

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    // Ten minutes is far past the old budget of eight attempts, about two minutes.
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(execute.mock.calls.length).toBeGreaterThan(8)
    expect(counters.a).toBe(1)
    expect(outboxRows).toHaveLength(1)
    expect(transactionQueue.getPendingCount()).toBe(1)
    expect(failures).not.toHaveBeenCalled()

    reachable = true
    const callsBefore = execute.mock.calls.length
    transactionQueue.resume()
    await transactionQueue.whenIdle()

    expect(execute).toHaveBeenCalledTimes(callsBefore + 1)
    expect(persisted.a).toBe(1)
    expect(outboxRows).toHaveLength(0)
    stopListening()
  })

  it("keeps changes through any number of returns to the app while offline", async () => {
    const execute = vi.fn(async () => {
      throw offlineError()
    })
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(200)
    for (let index = 0; index < 20; index++) {
      transactionQueue.resume()
      await vi.advanceTimersByTimeAsync(500)
    }

    expect(execute.mock.calls.length).toBeGreaterThan(8)
    expect(counters.a).toBe(1)
    expect(outboxRows).toHaveLength(1)
  })

  it("does not let a long outage or a rejected batch doom the changes after it", async () => {
    let failure: () => Error = offlineError
    const execute = vi.fn(async () => {
      throw failure()
    })
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(counters.a).toBe(1)

    // The server comes back and rejects that change: only it is rolled back.
    failure = () => new FollowAPIError("nope", 422)
    transactionQueue.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(counters.a).toBe(0)
    expect(outboxRows).toHaveLength(0)

    // The next change made during the next outage is kept, not rolled back after one try.
    failure = offlineError
    await transactionQueue.enqueue(kind, { key: "b", delta: 1 })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(counters.b).toBe(1)
    expect(outboxRows).toHaveLength(1)
  })

  it("lets new changes wait for the scheduled retry and sends them in one batch", async () => {
    let reachable = false
    const execute = vi.fn(async () => {
      if (!reachable) throw offlineError()
    })
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100)
    expect(execute).toHaveBeenCalledTimes(1)

    // Marks made while the retry is pending do not each spend a request.
    await transactionQueue.enqueue(kind, { key: "a", delta: 2 })
    await vi.advanceTimersByTimeAsync(500)
    await transactionQueue.enqueue(kind, { key: "a", delta: 3 })
    await vi.advanceTimersByTimeAsync(300)
    expect(execute).toHaveBeenCalledTimes(1)

    reachable = true
    await vi.advanceTimersByTimeAsync(200)
    await transactionQueue.whenIdle()
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenLastCalledWith(
      [
        { key: "a", delta: 1 },
        { key: "a", delta: 2 },
        { key: "a", delta: 3 },
      ],
      expect.anything(),
    )
    expect(persisted.a).toBe(6)
  })

  it("starts the back-off over when the app or the network comes back", async () => {
    const execute = vi.fn(async () => {
      throw offlineError()
    })
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    // 100 ms flush, then retries after 1, 2, 4, 8 and 16 s: the next one is 32 s away.
    await vi.advanceTimersByTimeAsync(100 + 1000 + 2000 + 4000 + 8000 + 16_000)
    expect(execute).toHaveBeenCalledTimes(6)

    transactionQueue.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(execute).toHaveBeenCalledTimes(7)
    await vi.advanceTimersByTimeAsync(1000)
    expect(execute).toHaveBeenCalledTimes(8)
  })

  it("retries at once when the window gets the focus back", async () => {
    let reachable = false
    const execute = vi.fn(async () => {
      if (!reachable) throw offlineError()
    })
    const kind = createCounterKind({ execute })

    await transactionQueue.restore()
    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100)
    expect(execute).toHaveBeenCalledTimes(1)

    reachable = true
    windowEvents.dispatchEvent(new Event("focus"))
    await transactionQueue.whenIdle()
    expect(execute).toHaveBeenCalledTimes(2)
    expect(persisted.a).toBe(1)
  })
})

describe("transactionQueue and the account of the session", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    transactionQueue.clearInSession()
    launch()
    outboxRows.length = 0
    syncMeta.clear()
    for (const key of Object.keys(counters)) delete counters[key]
    for (const key of Object.keys(persisted)) delete persisted[key]
    vi.clearAllMocks()
  })

  afterEach(() => {
    transactionQueue.clearInSession()
    launch()
    vi.useRealTimers()
  })

  it("records which account made a change, in memory and in the outbox", async () => {
    signInAs("user-a")
    const kind = createCounterKind({ execute: vi.fn(() => new Promise<void>(() => {})) })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })

    expect(getLocalDataOwner()).toBe("user-a")
    expect(outboxRows).toEqual([expect.objectContaining({ userId: "user-a" })])
  })

  it("never sends a change with another account's session, and sends it once its own is back", async () => {
    signInAs("user-a")
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new FollowAPIError("session revoked", 401))
      .mockResolvedValue(undefined)
    const kind = createCounterKind({ execute })

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100)
    expect(execute).toHaveBeenCalledTimes(1)

    // The dead session is replaced by a sign-in to another account.
    invalidateSessionUser()
    signInAs("user-b")
    transactionQueue.resume()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(counters.a).toBe(1)
    expect(outboxRows).toHaveLength(1)

    // Signing in as the account that made the change sends it at once.
    invalidateSessionUser()
    signInAs("user-a")
    await transactionQueue.whenIdle()

    expect(execute).toHaveBeenCalledTimes(2)
    expect(persisted.a).toBe(1)
    expect(outboxRows).toHaveLength(0)
  })

  it("drops a restored change of an account whose data is not here, without sending it", async () => {
    signInAs("user-a")
    const kind = createCounterKind()
    transactionQueue.register(kind)
    outboxRows.push(
      {
        id: "t1",
        kind: kind.kind,
        payload: { key: "b", delta: 1 },
        createdAt: new Date(1),
        userId: "user-b",
      },
      {
        id: "t2",
        kind: kind.kind,
        payload: { key: "a", delta: 1 },
        createdAt: new Date(2),
        userId: "user-a",
      },
    )

    await transactionQueue.restore()
    await vi.advanceTimersByTimeAsync(100)
    await transactionQueue.whenIdle()

    expect(kind.execute).toHaveBeenCalledTimes(1)
    expect(kind.execute).toHaveBeenCalledWith([{ key: "a", delta: 1 }], expect.anything())
    expect(outboxRows).toHaveLength(0)
  })

  it("asks the session endpoint first after a launch, then sends", async () => {
    let answer: (userId: string) => void = () => {}
    const verify = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          answer = (userId) => {
            signInAs(userId)
            resolve()
          }
        }),
    )
    registerSessionVerifier(verify)
    const kind = createCounterKind()
    transactionQueue.register(kind)
    outboxRows.push({
      id: "t1",
      kind: kind.kind,
      payload: { key: "a", delta: 1 },
      createdAt: new Date(1),
      userId: "user-a",
    })

    await transactionQueue.restore()
    await vi.advanceTimersByTimeAsync(100)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(kind.execute).not.toHaveBeenCalled()

    answer("user-a")
    await transactionQueue.whenIdle()
    expect(kind.execute).toHaveBeenCalledTimes(1)
  })

  it("waits with back-off while the session endpoint cannot be reached either", async () => {
    let reachable = false
    const verify = vi.fn(async () => {
      if (!reachable) throw new Error("fetch failed: offline")
      signInAs("user-a")
    })
    registerSessionVerifier(verify)
    // The local data belongs to user-a from an earlier session.
    signInAs("user-a")
    invalidateSessionUser()
    const kind = createCounterKind()

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(100 + 1000 + 2000)
    expect(verify).toHaveBeenCalledTimes(3)
    expect(kind.execute).not.toHaveBeenCalled()
    expect(counters.a).toBe(1)

    reachable = true
    transactionQueue.resume()
    await transactionQueue.whenIdle()
    expect(kind.execute).toHaveBeenCalledTimes(1)
  })

  it("keeps a change made while signed out for the account that owns the local data", async () => {
    signInAs("user-a")
    signInAs(null)
    const kind = createCounterKind()

    await transactionQueue.enqueue(kind, { key: "a", delta: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(kind.execute).not.toHaveBeenCalled()
    expect(outboxRows).toEqual([expect.objectContaining({ userId: "user-a" })])
    // It waits for the sign-in without polling.
    expect(vi.getTimerCount()).toBe(0)

    invalidateSessionUser()
    signInAs("user-a")
    await transactionQueue.whenIdle()
    expect(kind.execute).toHaveBeenCalledTimes(1)
  })
})

describe("transactionQueue and a change whose answer was lost", () => {
  interface TagsPayload {
    ids: string[]
    tag: string
  }
  const execute = vi.fn<(payloads: TagsPayload[]) => Promise<{ lastSyncId?: number }>>()
  const replay = vi.fn()
  const persist = vi.fn()
  /** Sets a tag. A row names what got it, and each of them counts by itself. */
  const tags: TransactionKind<TagsPayload, { lastSyncId?: number }> = {
    kind: "test.tags",
    apply: vi.fn(),
    rollback: vi.fn(),
    execute,
    persist,
    replay,
    batchKey: ({ tag }) => tag,
    overlays: ({ ids, tag }) => ids.map((id) => ({ key: `tag:${id}`, value: tag })),
    syncIdOf: ({ lastSyncId }) => lastSyncId,
    findAnswer({ ids, tag }, { actions }) {
      const rowOf = (id: string) =>
        actions.find(({ modelId, data }) => modelId === id && data === tag)
      const done = ids.filter((id) => rowOf(id))
      if (done.length === 0) return null
      const rest = ids.filter((id) => !rowOf(id))
      return {
        result: { lastSyncId: Math.max(...done.map((id) => rowOf(id)!.id)) },
        done: { ids: done, tag },
        rest: rest.length > 0 ? { ids: rest, tag } : null,
      }
    },
  }
  const FIRST_TRIES_KEY = "transactionFirstTries"

  /** The change log of the server, and how far the engine is in it. */
  let log: SyncAction[] = []
  const delta = vi.fn<SyncAPI["delta"]>()
  const row = (id: number, modelId: string, data: string, createdAt = new Date()): SyncAction => ({
    id,
    model: "test",
    modelId,
    action: "U",
    data,
    createdAt: createdAt.toISOString(),
  })
  const catchUp = vi.fn<(delayMs?: number) => Promise<boolean>>()
  const answerLog: SyncAPI["delta"] = async ({ lastSyncId }) => {
    const actions = log.filter(({ id }) => id > lastSyncId)
    return {
      code: 0,
      data: {
        actions,
        lastSyncId: actions.at(-1)?.id ?? lastSyncId,
        hasMore: false,
        reset: false,
      },
    }
  }

  /** Every answer names the time of the server, which is an hour ahead of this device. */
  let answered: ((time?: number) => void) | undefined
  trackServerTime({
    addResponseInterceptor: (interceptor) => {
      answered = (time = Date.now() + 3_600_000) =>
        void interceptor({
          response: new Response(null, { headers: { date: new Date(time).toUTCString() } }),
        })
    },
  })
  const serverDate = (offset = 0) => new Date(Date.now() + 3_600_000 + offset)

  const lose = () => execute.mockRejectedValueOnce(new TypeError("fetch failed"))
  const sentIds = () => execute.mock.calls.map(([payloads]) => payloads.flatMap(({ ids }) => ids))
  /** Ends the app and starts it again, with what is in the database. */
  const restart = async () => {
    transactionQueue.clearInSession()
    vi.clearAllTimers()
    signInAs("user-1")
    transactionQueue.markSynced(Number(syncMeta.get("lastSyncId") ?? 0))
    await transactionQueue.restore()
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-28T00:00:00.000Z") })
    transactionQueue.clearInSession()
    launch()
    signInAs("user-1")
    outboxRows.length = 0
    syncMeta.clear()
    syncMeta.set("lastSyncId", "100")
    vi.clearAllMocks()
    execute.mockReset().mockResolvedValue({ lastSyncId: 200 })
    log = []
    delta.mockReset().mockImplementation(answerLog)
    syncApiContext.provide({ delta, state: vi.fn() })
    catchUp.mockReset().mockImplementation(async () => {
      const newest = log.at(-1)?.id ?? 0
      syncMeta.set("lastSyncId", String(newest))
      transactionQueue.markSynced(newest)
      return true
    })
    registerSyncEngine({ catchUp, whenApplied: async () => {} } as unknown as SyncEngineHandle)
    setSyncEngineActive(true)
    transactionQueue.register(tags)
    transactionQueue.markSynced(100)
    answered!()
  })

  afterEach(() => {
    transactionQueue.clearInSession()
    registerSyncEngine(null)
    setSyncEngineActive(false)
    vi.useRealTimers()
  })

  it("is sent again within a minute without asking anybody", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(5000)

    expect(sentIds()).toEqual([["a"], ["a"]])
    expect(delta).not.toHaveBeenCalled()
  })

  it("is not sent again later if the log has it, although it is different by now", async () => {
    lose()
    execute.mockRejectedValue(new TypeError("fetch failed"))
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate()), row(102, "a", "y", serverDate(20_000))]
    await vi.advanceTimersByTimeAsync(59_000)
    const tries = execute.mock.calls.length
    expect(tries).toBeGreaterThan(3)
    await vi.advanceTimersByTimeAsync(120_000)

    expect(execute).toHaveBeenCalledTimes(tries)
    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(outboxRows).toEqual([])
    // As if the answer had come, and the log had brought all of this after it
    expect(persist).toHaveBeenCalledWith(
      [{ ids: ["a"], tag: "x" }],
      { lastSyncId: 101 },
      { awaitsSync: true, isInLog: true, isLogged: true },
    )
    expect(replay).toHaveBeenCalledWith({ ids: ["a"], tag: "x" }, log)
    expect(transactionQueue.getOverlays().size).toBe(0)
  })

  it("is found also if the clock of the device was set shortly before", async () => {
    const sentAt = serverDate(1000)
    vi.setSystemTime(Date.now() + 24 * 3_600_000)
    execute.mockRejectedValue(new TypeError("fetch failed"))
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(59_000)
    log = [row(101, "a", "x", sentAt), row(102, "a", "y", sentAt)]
    delta.mockImplementation((query) => {
      answered!(sentAt.getTime() + performance.now() - startedAt)
      return answerLog(query)
    })
    const startedAt = performance.now() - 59_000
    const tries = execute.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)

    expect(execute).toHaveBeenCalledTimes(tries)
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("is looked up after a restart in any case", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate())]
    await restart()
    await vi.advanceTimersByTimeAsync(1000)

    expect(sentIds()).toEqual([["a"]])
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("is sent if the log does not have it, and looked up again before the next try", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    await restart()
    lose()
    await vi.advanceTimersByTimeAsync(500)
    expect(sentIds()).toEqual([["a"], ["a"]])

    // This time it has arrived
    log = [row(101, "a", "x", serverDate())]
    await vi.advanceTimersByTimeAsync(5000)
    expect(sentIds()).toHaveLength(2)
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("is not taken for what somebody did before it, be it by the id or by the time", async () => {
    // The device does not know of the second one yet when it makes its first try
    log = [row(100, "a", "x", serverDate()), row(101, "a", "x", serverDate(-3_600_000))]
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    await restart()
    await vi.advanceTimersByTimeAsync(1000)

    expect(sentIds()).toEqual([["a"], ["a"]])
  })

  it("is not taken for an own change just before it that was answered", async () => {
    execute.mockResolvedValueOnce({ lastSyncId: 101 })
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate())]
    execute.mockRejectedValue(new TypeError("fetch failed"))
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(70_000)
    execute.mockReset().mockResolvedValue({ lastSyncId: 102 })
    await vi.advanceTimersByTimeAsync(70_000)

    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("is not taken for what the device knew of when it was made, unlike an earlier one", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "b", "x", serverDate())]
    await catchUp()
    execute.mockRejectedValue(new TypeError("fetch failed"))
    await transactionQueue.enqueue(tags, { ids: ["b"], tag: "x" })
    await vi.advanceTimersByTimeAsync(3000)
    execute.mockReset().mockResolvedValue({ lastSyncId: 200 })
    await restart()
    await vi.advanceTimersByTimeAsync(1000)

    expect(sentIds()).toEqual([["a", "b"]])
  })

  it("is sent in part if the log has the rest of it, with what waits behind it", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a", "b"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate())]
    const { id } = outboxRows[0]!
    await restart()
    await transactionQueue.enqueue(tags, { ids: ["c"], tag: "x" })
    lose()
    await vi.advanceTimersByTimeAsync(500)

    expect(sentIds()).toEqual([
      ["a", "b"],
      ["b", "c"],
    ])
    expect(persist).toHaveBeenCalledTimes(1)
    expect(outboxRows[0]).toMatchObject({ id, payload: { ids: ["b"], tag: "x" } })
    // What was not there yet is still looked up after another restart, and what is new is not
    expect(Object.keys(JSON.parse(syncMeta.get(FIRST_TRIES_KEY)!))).toHaveLength(2)
  })

  it("waits as long as the log does not answer, as without a connection", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    await restart()
    delta.mockRejectedValue(new FollowAPIError("Internal error", 500))
    await vi.advanceTimersByTimeAsync(300_000)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(transactionQueue.getPendingCount()).toBe(1)
    expect(tags.rollback).not.toHaveBeenCalled()

    delta.mockReset().mockImplementation(answerLog)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sentIds()).toEqual([["a"], ["a"]])
  })

  it("does not wait for an engine that has given up, as after a 404", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate()), row(102, "a", "y", serverDate())]
    await restart()
    catchUp.mockResolvedValue(false)
    setSyncEngineActive(false)
    await transactionQueue.enqueue(tags, { ids: ["b"], tag: "z" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(sentIds()).toEqual([["a"], ["b"]])
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("is not looked up from the beginning with every try", async () => {
    execute.mockRejectedValue(new FollowAPIError("Internal error", 500))
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(61_000)
    log = Array.from({ length: 50 }, (_, index) => row(101 + index, "b", "x", serverDate()))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const asked = delta.mock.calls.map(([{ lastSyncId }]) => lastSyncId)
    expect(asked.length).toBeGreaterThan(8)
    expect(asked.filter((id) => id < 150)).toHaveLength(1)

    // What comes later is found all the same, with what was fetched before
    log = [...log, row(151, "a", "x", serverDate())]
    await vi.advanceTimersByTimeAsync(61_000)
    expect(transactionQueue.getPendingCount()).toBe(0)
    expect(replay).toHaveBeenLastCalledWith({ ids: ["a"], tag: "x" }, log)
  })

  it("is looked up in all of the log that it can be in, whatever was fetched before", async () => {
    const ask = async (after: number) =>
      (await transactionQueue.fetchChangeLog(after))?.map(({ id }) => id)
    log = [101, 102, 103].map((id) => row(id, "a", "x", serverDate()))
    expect(await ask(102)).toEqual([103])
    expect(await ask(100)).toEqual([101, 102, 103])
    expect(await ask(101)).toEqual([102, 103])

    // It starts over: what is there by now may have the same ids
    delta.mockResolvedValueOnce({
      code: 0,
      data: { actions: [], lastSyncId: 103, hasMore: false, reset: true },
    })
    expect(await ask(100)).toBeUndefined()
    delta.mockClear()
    await ask(100)
    expect(delta.mock.calls[0]![0].lastSyncId).toBe(100)
  })

  it("keeps what another browser tab has noted, as long as that waits there", async () => {
    const others = { waiting: { after: 90 }, sent: { after: 80 } }
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    outboxRows.push({ ...outboxRows[0]!, id: "waiting" })
    syncMeta.set(FIRST_TRIES_KEY, JSON.stringify(others))
    lose()
    await vi.advanceTimersByTimeAsync(150)
    const { id } = outboxRows[0]!
    const stored = JSON.parse(syncMeta.get(FIRST_TRIES_KEY)!)
    expect(Object.keys(stored).sort()).toEqual([id, "waiting"].sort())
    expect(stored.waiting).toEqual(others.waiting)
  })

  it("waits until the stores have what it was looked up in", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate())]
    await restart()
    catchUp.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(transactionQueue.getPendingCount()).toBe(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("goes by what came while the log was asked as well", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate())]
    await restart()
    delta.mockImplementationOnce(async (query) => {
      const answer = await answerLog(query)
      log = [...log, row(102, "a", "y", serverDate())]
      await catchUp()
      return answer
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(replay).toHaveBeenCalledWith({ ids: ["a"], tag: "x" }, log)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("goes by what came while another one was taken out as well", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await transactionQueue.enqueue(tags, { ids: ["b"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate()), row(102, "b", "x", serverDate())]
    await restart()
    persist.mockImplementationOnce(async () => {
      log = [...log, row(103, "b", "y", serverDate())]
      await catchUp()
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(replay).toHaveBeenLastCalledWith({ ids: ["b"], tag: "x" }, log)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("is sent if a row cannot be read", async () => {
    lose()
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(100)
    log = [row(101, "a", "x", serverDate())]
    await restart()
    replay.mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of null")
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(sentIds()).toEqual([["a"], ["a"]])
    expect(transactionQueue.getPendingCount()).toBe(0)
  })

  it("is sent if the log starts over or is not there at all, as nobody can tell then", async () => {
    for (const mock of [
      () =>
        delta.mockResolvedValueOnce({
          code: 0,
          data: { actions: [], lastSyncId: 100, hasMore: false, reset: true },
        }),
      () => delta.mockRejectedValueOnce(new FollowAPIError("Not found", 404)),
    ]) {
      execute.mockClear()
      lose()
      await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
      await vi.advanceTimersByTimeAsync(100)
      await restart()
      mock()
      await vi.advanceTimersByTimeAsync(1000)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(transactionQueue.getPendingCount()).toBe(0)
    }
    // The engine has to find out whether it has lost its place, too
    expect(catchUp).toHaveBeenCalledTimes(1)
  })

  it.each([[undefined], ["{"], ["[]"], ['{"other":{"after":1}}']])(
    "is sent without asking if nothing says that it was tried, as after an update: %s",
    async (stored) => {
      if (stored) syncMeta.set(FIRST_TRIES_KEY, stored)
      outboxRows.push({
        id: "from-before",
        kind: "test.tags",
        payload: { ids: ["a"], tag: "x" },
        createdAt: new Date(),
        userId: "user-1",
      })
      await restart()
      await vi.advanceTimersByTimeAsync(1000)
      expect(delta).not.toHaveBeenCalled()
      expect(sentIds()).toEqual([["a"]])
    },
  )

  it("is sent all the same if that cannot be written down", async () => {
    const { SyncMetaService } = await import("@follow/database/services/sync-meta")
    vi.mocked(SyncMetaService.set).mockRejectedValueOnce(new Error("disk full"))
    await transactionQueue.enqueue(tags, { ids: ["a"], tag: "x" })
    await vi.advanceTimersByTimeAsync(200)
    expect(sentIds()).toEqual([["a"]])
    expect(transactionQueue.getPendingCount()).toBe(0)
  })
})

describe("classifyTransactionError", () => {
  it("retries what got no answer or a 'not now', fails on rejections, pauses on auth errors", () => {
    expect(classifyTransactionError(new TypeError("Failed to fetch"))).toBe("retry")
    expect(classifyTransactionError(new Error("fetch failed: offline"))).toBe("retry")
    expect(classifyTransactionError(new FollowAPIError("x", 500))).toBe("retry")
    expect(classifyTransactionError(new FollowAPIError("x", 503))).toBe("retry")
    expect(classifyTransactionError(new FollowAPIError("x", 408))).toBe("retry")
    expect(classifyTransactionError(new FollowAPIError("x", 425))).toBe("retry")
    expect(classifyTransactionError(new FollowAPIError("x", 429))).toBe("retry")
    expect(classifyTransactionError(new FollowAPIError("x", 400))).toBe("fail")
    expect(classifyTransactionError(new FollowAPIError("x", 403))).toBe("fail")
    expect(classifyTransactionError(new FollowAPIError("x", 404))).toBe("fail")
    expect(classifyTransactionError(new FollowAPIError("x", 422))).toBe("fail")
    expect(classifyTransactionError(new FollowAPIError("x", 401))).toBe("pause")
  })
})
