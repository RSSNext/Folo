/**
 * Whether the incremental sync engine is driving user-owned models. Kept in its own module,
 * without imports, so hooks can read it without pulling in the engine and its stores.
 *
 * While it is active the delta feed keeps subscriptions, unread counts and read state fresh,
 * so the legacy "refetch when things look wrong" heuristics stand down. They stay in place
 * as the fallback for servers that do not expose the sync endpoints yet.
 */
let active = false
let bootstrapping = false

export const isSyncEngineActive = () => active

export const setSyncEngineActive = (next: boolean) => {
  active = next
}

/**
 * The engine took its first cursor from the server and is loading the snapshots. Once done, it
 * reads the change log from that cursor, which was taken before anything acknowledged now.
 */
export const setSyncEngineBootstrapping = (next: boolean) => {
  bootstrapping = next
}

/** The snapshots replace what the change log would have said up to the new cursor. */
export const isSyncEngineBootstrapping = () => bootstrapping

/**
 * Whether the change log will report what a batch the server numbered really changed: the
 * engine is running, or bootstrapping from a cursor taken before the batch was acknowledged.
 */
export const willSyncEngineDeliver = () => active || bootstrapping

/**
 * The parts of the sync engine that hooks and services need. They are reached through this
 * module for the same reason: no imports, so nothing ends up in an import cycle.
 */
export interface SyncEngineHandle {
  ensureSynced: () => Promise<boolean>
  catchUp: (delayMs?: number) => Promise<boolean>
  /** The app has lost what it had of a registered model, so the next pull loads it in full. */
  reloadModel: (model: string) => Promise<void>
  requestUnreadCalibration: (options?: { isByHand?: boolean }) => Promise<void>
  /** A full unread snapshot was taken; the counters logged up to this id are inside it. */
  recordUnreadSnapshot: (lastSyncId: number) => Promise<void>
  /** Something that the server has said could not be stored. */
  noteFailedWrite: (error: unknown) => void
  /** Resolves when no page of the change log is applied in part. */
  whenPageApplied: () => Promise<void>
  /** The same, also if everything is being loaded anew. */
  whenApplied: () => Promise<void>
}

let engine: SyncEngineHandle | null = null

export const registerSyncEngine = (next: SyncEngineHandle | null) => {
  engine = next
}

/**
 * Bring the stores up to date through the delta feed. Resolves to `false` when that is not
 * possible, in which case the caller falls back to its full request.
 */
export const ensureSyncedThroughEngine = () => engine?.ensureSynced() ?? Promise.resolve(false)

/** Pick up a change the server made outside the transaction queue. `false`: use a full request. */
export const catchUpThroughEngine = (delayMs?: number) =>
  engine?.catchUp(delayMs) ?? Promise.resolve(false)

export const reloadModelThroughEngine = (model: string) =>
  engine?.reloadModel(model) ?? Promise.resolve()

export const requestUnreadCalibration = (options?: { isByHand?: boolean }) =>
  engine?.requestUnreadCalibration(options) ?? Promise.resolve()

export const recordUnreadSnapshotThroughEngine = (lastSyncId: number) =>
  engine?.recordUnreadSnapshot(lastSyncId) ?? Promise.resolve()

export const noteFailedWriteInEngine = (error: unknown) => engine?.noteFailedWrite(error)

export const whenChangeLogPageApplied = () => engine?.whenPageApplied() ?? Promise.resolve()

export const whenChangeLogApplied = () => engine?.whenApplied() ?? Promise.resolve()

/** The change log hides what is younger than a second. */
const FRESH_ROW_DELAY_MS = 1500

/**
 * Whether something is there that a form asked for and got no answer to. If the server has done
 * it, the change log brings it. That is asked after each of the delays, but not again once it
 * cannot be fetched.
 */
export const isInChangeLog = async (isThere: () => boolean, delays = [0, FRESH_ROW_DELAY_MS]) => {
  for (const delay of delays) {
    if (!(await catchUpThroughEngine(delay))) return false
    if (isThere()) return true
  }
  return false
}
