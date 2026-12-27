import { jotaiStore } from "@follow/utils"
import { atom, useAtomValue, useSetAtom } from "jotai"
import { useEffect, useMemo, useState } from "react"

interface EntryListSnap {
  /** The entries of the list in its order */
  entryIds: string[]
  /** When the list was asked for, see `UseEntriesReturn` */
  fetchedTime?: number
}

/**
 * This is a global atom to store the current entry column's entry list snapshot.
 * It used to get current entry id list(keep sorted) in other components, and by what marks the
 * list as read.
 */
const globalEntryListSnapAtom = atom<EntryListSnap>({ entryIds: [] })
export const useSnapEntryList = (entryIds: string[], fetchedTime: number | undefined) => {
  const set = useSetAtom(globalEntryListSnapAtom)
  useEffect(() => {
    set({ entryIds, fetchedTime })
  }, [entryIds, fetchedTime, set])
}

export const getEntryListSnap = () => jotaiStore.get(globalEntryListSnapAtom)

export const useGetEntryIdInRange = (id: string, range: [number, number]) => {
  const { entryIds: snap } = useAtomValue(globalEntryListSnapAtom)
  const [stableRange] = useState(range)
  return useMemo(() => {
    const index = snap.indexOf(id)

    return snap.slice(
      Math.max(0, index - stableRange[0]),
      Math.min(snap.length, index + stableRange[1]),
    )
  }, [id, snap, stableRange])
}
