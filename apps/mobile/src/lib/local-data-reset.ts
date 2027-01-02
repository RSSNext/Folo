import { SQLITE_DB_NAME } from "@follow/database/constant"
import type { MeModel } from "@follow/store/user/store"
import { File, Paths } from "expo-file-system"
import Storage from "expo-sqlite/kv-store"

const RESET_SCHEDULED_KEY = "localDataResetScheduled"
const SIGNED_IN_AS_KEY = "localDataResetSignedInAs"

// SQLite keeps an open database's write-ahead log and shared memory next to it. A log left
// behind would be replayed into the next database of that name.
const DATABASE_FILE_NAMES = ["", "-wal", "-shm", "-journal"].map(
  (suffix) => `${SQLITE_DB_NAME}${suffix}`,
)

/**
 * Have the next launch delete the local database, before anything opens it. Deleting it from
 * under the running app would fail every write still under way until the app reloads: SQLite
 * refuses writes to a database file that was deleted while open.
 *
 * @param signedInAs who has signed in, if it is deleted because it belongs to another account
 */
export const scheduleLocalDataReset = (signedInAs?: MeModel | null) => {
  if (signedInAs) Storage.setItemSync(SIGNED_IN_AS_KEY, JSON.stringify(signedInAs))
  else Storage.removeItemSync(SIGNED_IN_AS_KEY)
  Storage.setItemSync(RESET_SCHEDULED_KEY, "1")
}

/** Deletes the local database when a reset was scheduled. Runs before the database is opened. */
export const applyScheduledLocalDataReset = () => {
  if (Storage.getItemSync(RESET_SCHEDULED_KEY) !== "1") return

  try {
    for (const name of DATABASE_FILE_NAMES) {
      const file = new File(Paths.document, "SQLite", name)
      if (file.exists) file.delete()
    }
  } catch (error) {
    // The reset stays scheduled, so the next launch tries again
    console.error("[local-data-reset] failed to delete the local database", error)
    return
  }
  Storage.removeItemSync(RESET_SCHEDULED_KEY)
}

/** Whose the database is that is there instead of the deleted one. The server has said so before. */
export const getSignedInAfterReset = (): MeModel | null => {
  if (Storage.getItemSync(RESET_SCHEDULED_KEY) === "1") return null
  try {
    return JSON.parse(Storage.getItemSync(SIGNED_IN_AS_KEY) ?? "null") as MeModel | null
  } catch {
    return null
  }
}

/** The database says it from now on. */
export const forgetSignedInAfterReset = () => {
  Storage.removeItemSync(SIGNED_IN_AS_KEY)
}
