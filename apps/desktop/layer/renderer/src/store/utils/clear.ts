import { deleteDB } from "@follow/database/db"
import { IN_ELECTRON } from "@follow/shared/constants"
import { whoami } from "@follow/store/user/getters"
import type { MeModel } from "@follow/store/user/store"
import { clearStorage, getStorageNS } from "@follow/utils/ns"

import { getAuthSessionToken, setAuthSessionToken } from "~/lib/client-session"
import { reloadAtAppRoot } from "~/lib/reload-at-app-root"
import { notionLocalClient } from "~/modules/integration/notion-local"

import { clearImageDimensionsDb } from "../image/db"

const SIGNED_IN_AS_KEY = getStorageNS("signed_in_after_clear")

let localDataChannel: BroadcastChannel | undefined
// One channel object both sends and receives: it does not receive its own messages, so the tab
// that deleted the data reloads only the way its caller asks
const getLocalDataChannel = () => {
  if (typeof BroadcastChannel === "undefined") return
  localDataChannel ??= new BroadcastChannel(getStorageNS("local-data-cleared"))
  return localDataChannel
}

export const clearLocalPersistStoreData = async () => {
  await Promise.all([deleteDB(), clearImageDimensionsDb()])
  // The deletion waits until every tab has closed the database, and the reload that follows
  // opens it only after the deletion. Another tab keeping it open would leave this one on the
  // skeleton until that tab was closed, so the other tabs reload as well.
  getLocalDataChannel()?.postMessage(null)
}

/**
 * Reload when another tab deleted the local database (see clearLocalPersistStoreData), on the
 * start page: the data of the page that was open is gone, and it may belong to the account
 * before.
 */
export const reloadWhenAnotherTabClearsLocalData = () => {
  const channel = getLocalDataChannel()
  if (!channel) return
  channel.onmessage = () => reloadAtAppRoot()
}

/**
 * Signed in to another account than the one whose data is in the local database, after that
 * one's session ended without a sign-out. The data on screen, the changes still queued and the
 * settings belong to the account before, so start over as a sign-out does, keeping the new
 * session. Settings left in place would be uploaded to the new account on its first sync, AI
 * provider keys included, and its integrations would save to the other account's services.
 */
export const clearLocalDataOfAnotherAccount = async () => {
  // Known from the answer that said so
  const signedInAs = whoami()
  await clearLocalPersistStoreData()
  const authSessionToken = getAuthSessionToken()
  // The query cache and every setting of the account before, as a sign-out clears them
  if (IN_ELECTRON) await notionLocalClient.clearForAccountChange().catch(() => {})
  clearStorage()
  if (authSessionToken) setAuthSessionToken(authSessionToken)
  if (signedInAs) localStorage.setItem(SIGNED_IN_AS_KEY, JSON.stringify(signedInAs))
  reloadAtAppRoot()
}

/** Whose the empty database is after that. The server has said so before. */
export const getSignedInAfterClear = (): MeModel | null => {
  try {
    return JSON.parse(localStorage.getItem(SIGNED_IN_AS_KEY) ?? "null") as MeModel | null
  } catch {
    return null
  }
}

/** The database says it from now on. */
export const forgetSignedInAfterClear = () => {
  localStorage.removeItem(SIGNED_IN_AS_KEY)
}

const storedUserId = getStorageNS("user_id")
export const clearDataIfLoginOtherAccount = (newUserId: string) => {
  const oldUserId = localStorage.getItem(storedUserId)
  localStorage.setItem(storedUserId, newUserId)
  if (oldUserId !== newUserId) {
    return clearLocalPersistStoreData()
  }
}
