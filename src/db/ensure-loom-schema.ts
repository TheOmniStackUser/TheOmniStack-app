import { db } from '@/db/client'
import { sql } from 'drizzle-orm'

let loomSchemaEnsured = false

export async function ensureLoomSchemaReady() {
  if (loomSchemaEnsured) return

  try {
    await db.execute(sql`ALTER TYPE "public"."integration_type" ADD VALUE IF NOT EXISTS 'loom'`)
    await db.execute(sql`ALTER TYPE "public"."marketplace" ADD VALUE IF NOT EXISTS 'loom'`)
    await db.execute(sql`ALTER TYPE "public"."system_service" ADD VALUE IF NOT EXISTS 'loom'`)
    loomSchemaEnsured = true
  } catch (error) {
    console.error('[ensureLoomSchemaReady] Failed to ensure Loom enum values:', error)
  }
}
