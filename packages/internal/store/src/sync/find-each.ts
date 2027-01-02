import type { SyncAction } from "./types"

/**
 * Look in the change log for each of several things that were changed together, as another device
 * may have done the same to one of them. `lastSyncId` is what the lost answer would have named.
 */
export const findEach = (
  ids: string[],
  actions: SyncAction[],
  isShownBy: (action: SyncAction, id: string) => boolean,
) => {
  const syncIds = new Map<string, number>()
  for (const id of ids) {
    const action = actions.find((action) => isShownBy(action, id))
    if (action) syncIds.set(id, action.id)
  }
  if (syncIds.size === 0) return null
  return {
    doneIds: [...syncIds.keys()],
    restIds: ids.filter((id) => !syncIds.has(id)),
    result: { lastSyncId: Math.max(...syncIds.values()) },
  }
}
