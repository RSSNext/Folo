import { asc, eq, inArray, sql } from "drizzle-orm"

import { db } from "../db"
import { syncTransactionsTable } from "../schemas"
import type { SyncTransactionSchema } from "../schemas/types"
import type { Resetable } from "./internal/base"

class SyncTransactionServiceStatic implements Resetable {
  async reset() {
    await db.delete(syncTransactionsTable).execute()
  }

  /** In the order they were made in. Not by the time: somebody may have set the clock back. */
  getAll() {
    return db.query.syncTransactionsTable.findMany({ orderBy: asc(sql`rowid`) })
  }

  async insert(transaction: SyncTransactionSchema) {
    await db.insert(syncTransactionsTable).values(transaction).onConflictDoNothing()
  }

  async setPayload(id: string, payload: unknown) {
    await db.update(syncTransactionsTable).set({ payload }).where(eq(syncTransactionsTable.id, id))
  }

  async deleteMany(ids: string[]) {
    if (ids.length === 0) return
    await db.delete(syncTransactionsTable).where(inArray(syncTransactionsTable.id, ids))
  }
}

export const SyncTransactionService = new SyncTransactionServiceStatic()
