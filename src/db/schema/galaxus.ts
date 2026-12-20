import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  numeric,
  jsonb,
  timestamp,
  unique,
  index,
} from 'drizzle-orm/pg-core'
import { relations } from 'drizzle-orm'
import { companies } from './companies'
import { products } from './products'
import { marketplaceIntegrations } from './integrations'

export type GalaxusSpecificationEntry = {
  key: string
  value: string
}

export const galaxusProductProfiles = pgTable(
  'galaxus_product_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    isEol: boolean('is_eol').notNull().default(false),
    manufacturerKey: text('manufacturer_key'),
    categoryGroup1: text('category_group_1'),
    categoryGroup2: text('category_group_2'),
    categoryGroup3: text('category_group_3'),
    productCategory: text('product_category'),
    variantName: text('variant_name'),
    lengthCm: numeric('length_cm', { precision: 8, scale: 2 }),
    widthCm: numeric('width_cm', { precision: 8, scale: 2 }),
    heightCm: numeric('height_cm', { precision: 8, scale: 2 }),
    weeeNumber: text('weee_number'),
    mainImageUrl: text('main_image_url'),
    imageUrls: jsonb('image_urls').$type<string[]>().notNull().default([]),
    energyLabelUrl: text('energy_label_url'),
    specifications: jsonb('specifications').$type<GalaxusSpecificationEntry[]>().notNull().default([]),
    accessoryKeys: jsonb('accessory_keys').$type<string[]>().notNull().default([]),
    leadTimeDays: integer('lead_time_days'),
    restockTimeDays: integer('restock_time_days'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    unqCompanyProduct: unique('unq_galaxus_profile_company_product').on(t.companyId, t.productId),
    companyIdx: index('galaxus_profiles_company_idx').on(t.companyId),
  })
)

export const galaxusProcessedEdiFiles = pgTable(
  'galaxus_processed_edi_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => marketplaceIntegrations.id, { onDelete: 'cascade' }),
    fileName: text('file_name').notNull(),
    messageType: text('message_type').notNull(), // 'ORDP' | 'CANP' | 'RETP' | 'ORDR' | 'DELR' | 'EOLN' | 'CANR' | 'SURN' | 'EXPINV'
    direction: text('direction').notNull().default('inbound'), // 'inbound' | 'outbound'
    marketplaceOrderId: text('marketplace_order_id'),
    status: text('status').notNull().default('processed'), // 'processed' | 'error'
    errorMessage: text('error_message'),
    deletedFromSftp: boolean('deleted_from_sftp').notNull().default(false),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    unqIntegrationFile: unique('unq_galaxus_edi_integration_file').on(t.integrationId, t.fileName),
    companyIdx: index('galaxus_edi_company_idx').on(t.companyId),
    orderIdx: index('galaxus_edi_order_idx').on(t.companyId, t.marketplaceOrderId),
  })
)

export const galaxusProductProfilesRelations = relations(galaxusProductProfiles, ({ one }) => ({
  company: one(companies, { fields: [galaxusProductProfiles.companyId], references: [companies.id] }),
  product: one(products, { fields: [galaxusProductProfiles.productId], references: [products.id] }),
}))

export type GalaxusProductProfile = typeof galaxusProductProfiles.$inferSelect
export type NewGalaxusProductProfile = typeof galaxusProductProfiles.$inferInsert
export type GalaxusProcessedEdiFile = typeof galaxusProcessedEdiFiles.$inferSelect
