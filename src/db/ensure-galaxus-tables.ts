import { db } from '@/db/client'
import { sql } from 'drizzle-orm'

let galaxusSchemaEnsured = false

export async function ensureGalaxusTablesExist() {
  if (galaxusSchemaEnsured) return

  try {
    await db.execute(sql`ALTER TYPE "public"."integration_type" ADD VALUE IF NOT EXISTS 'galaxus'`)
    await db.execute(sql`ALTER TYPE "public"."marketplace" ADD VALUE IF NOT EXISTS 'galaxus'`)
    await db.execute(sql`ALTER TYPE "public"."system_service" ADD VALUE IF NOT EXISTS 'galaxus'`)

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "galaxus_product_profiles" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade ON UPDATE no action,
        "product_id" uuid NOT NULL REFERENCES "products"("id") ON DELETE cascade ON UPDATE no action,
        "is_eol" boolean DEFAULT false NOT NULL,
        "manufacturer_key" text,
        "category_group_1" text,
        "category_group_2" text,
        "category_group_3" text,
        "product_category" text,
        "variant_name" text,
        "length_cm" numeric(8, 2),
        "width_cm" numeric(8, 2),
        "height_cm" numeric(8, 2),
        "weee_number" text,
        "main_image_url" text,
        "image_urls" jsonb DEFAULT '[]'::jsonb NOT NULL,
        "energy_label_url" text,
        "specifications" jsonb DEFAULT '[]'::jsonb NOT NULL,
        "accessory_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
        "lead_time_days" integer,
        "restock_time_days" integer,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "unq_galaxus_profile_company_product" UNIQUE("company_id", "product_id")
      );
    `)

    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS "galaxus_profiles_company_idx" ON "galaxus_product_profiles" ("company_id");
    `)

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "galaxus_processed_edi_files" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade ON UPDATE no action,
        "integration_id" uuid NOT NULL REFERENCES "marketplace_integrations"("id") ON DELETE cascade ON UPDATE no action,
        "file_name" text NOT NULL,
        "message_type" text NOT NULL,
        "direction" text DEFAULT 'inbound' NOT NULL,
        "marketplace_order_id" text,
        "status" text DEFAULT 'processed' NOT NULL,
        "error_message" text,
        "deleted_from_sftp" boolean DEFAULT false NOT NULL,
        "processed_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "unq_galaxus_edi_integration_file" UNIQUE("integration_id", "file_name")
      );
    `)

    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS "galaxus_edi_company_idx" ON "galaxus_processed_edi_files" ("company_id");
      CREATE INDEX IF NOT EXISTS "galaxus_edi_order_idx" ON "galaxus_processed_edi_files" ("company_id", "marketplace_order_id");
    `)

    galaxusSchemaEnsured = true
  } catch (error) {
    console.error('[ensureGalaxusTablesExist] Failed to ensure Galaxus schema:', error)
  }
}
