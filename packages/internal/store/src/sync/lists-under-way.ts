/**
 * What the device has learned about entries since a list of them was asked for. The list says how
 * they were before that, however late it comes, and no row of the change log would come to mend what
 * it undoes.
 */
export interface ListUnderWay {
  reads: Map<string, boolean>
  /** The entries whose star was given or taken away, or is known to be as it was */
  stars: Set<string>
}

/** In the order in which they were asked for. */
const listsUnderWay = new Set<ListUnderWay>()

export const withListUnderWay = async <T>(load: (list: ListUnderWay) => Promise<T>) => {
  const list: ListUnderWay = { reads: new Map(), stars: new Set() }
  listsUnderWay.add(list)
  try {
    return await load(list)
  } finally {
    listsUnderWay.delete(list)
  }
}

/** A row of the change log is newer than all lists, and a list than those asked for before it. */
const getOlderLists = (source?: ListUnderWay) => {
  const lists = [...listsUnderWay]
  return source ? lists.slice(0, lists.indexOf(source)) : lists
}

export const noteReads = (entryIds: string[], read: boolean, source?: ListUnderWay) => {
  for (const { reads } of getOlderLists(source)) for (const id of entryIds) reads.set(id, read)
}

export const noteStars = (entryIds: string[], source?: ListUnderWay) => {
  for (const { stars } of getOlderLists(source)) for (const id of entryIds) stars.add(id)
}
