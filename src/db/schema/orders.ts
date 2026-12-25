import {
  pgTable,
  text,
  uuid,
  timestamp,
  pgEnum,
  jsonb,
  numeric,
  unique,
  boolean,
  index,
} from 'drizzle-orm/pg-core'
import { relations } from 'drizzle-orm'
import { companies } from './companies'
import { invoices } from './invoices'

// ─── Enums ────────────────────────────────────────────────────────────────────
export const orderStatusEnum = pgEnum('order_status', [
  'draft',      // manual entry draft
  'pending',    // fetched, not yet processed
  'processing', // invoice/label being generated
  'invoiced',   // invoice created
  'shipped',    // label created + shipped
  'cancelled',
  'later_shipment',
])

export const shippingStatusEnum = pgEnum('shipping_status', [
  'in_preparation',
  'in_transit',
  'delivered',
  'ready_for_pickup',
  'delayed',
  'not_possible',
  'returned',
])

export const marketplaceEnum = pgEnum('marketplace', [
  'amazon',
  'otto',
  'etsy',
  'mirakl_decathlon',
  'mirakl_decathlon_eu',
  'mirakl_mediamarkt',
  'manual',
  'shopify',
  'aboutyou',
  'kaufland',
  'ebay',
  'woocommerce',
  'shopware',
  'mirakl_custom',
  'galaxus',
  'loom',
])

// ─── Orders ───────────────────────────────────────────────────────────────────
export const orders = pgTable('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id')
    .notNull()
    .references(() => companies.id, { onDelete: 'cascade' }),
  // Raw marketplace identifiers
  marketplace: text('marketplace').notNull(),
  marketplaceOrderId: text('marketplace_order_id').notNull(),
  marketplacePurchaseDate: timestamp('marketplace_purchase_date', { withTimezone: true }),
  // Buyer information
  buyerName: text('buyer_name'),
  buyerCompany: text('buyer_company'),
  buyerEmail: text('buyer_email'),
  buyerPhone: text('buyer_phone'),
  shippingName: text('shipping_name'),
  shippingCompany: text('shipping_company'),
  shippingAddressAddition: text('shipping_address_addition'),
  shippingPhone: text('shipping_phone'),
  shippingStreet: text('shipping_street'),
  shippingCity: text('shipping_city'),
  shippingZip: text('shipping_zip'),
  shippingCountry: text('shipping_country'),
  // Financials
  currency: text('currency').notNull().default('EUR'),
  subtotalAmount: numeric('subtotal_amount', { precision: 12, scale: 2 }),
  taxAmount: numeric('tax_amount', { precision: 12, scale: 2 }),
  totalAmount: numeric('total_amount', { precision: 12, scale: 2 }),
  // Raw payload preserved for audit / reconciliation
  rawPayload: jsonb('raw_payload'),
  // Status
  status: orderStatusEnum('status').notNull().default('pending'),
  shippingStatus: shippingStatusEnum('shipping_status').default('in_preparation'),
  // Linked invoice (once created)
  invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'cascade' }),
  isArchived: boolean('is_archived').notNull().default(false),
  customerNumber: text('customer_number'),
  deliveryNoteNumber: text('delivery_note_number'),
  trackingNumber: text('tracking_number'),
  labelUrl: text('label_url'),
  returnTrackingNumber: text('return_tracking_number'),
  returnLabelUrl: text('return_label_url'),
  parcelClass: text('parcel_class'),
  carrier: text('carrier'),
  totalWeight: numeric('total_weight', { precision: 8, scale: 3 }),
  notes: text('notes'),
  scheduledShipmentDate: timestamp('scheduled_shipment_date', { withTimezone: true }),
  marketplaceConfirmationStatus: text('marketplace_confirmation_status'),
  marketplaceConfirmationError: text('marketplace_confirmation_error'),
  marketplaceConfirmedAt: timestamp('marketplace_confirmed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  unqOrder: unique('unq_company_marketplace_order').on(t.companyId, t.marketplaceOrderId),
  companyActiveOrdersIdx: index('orders_company_active_idx').on(t.companyId, t.isArchived, t.status, t.marketplacePurchaseDate),
  companyOrdersCreatedAtIdx: index('orders_company_created_at_idx').on(t.companyId, t.createdAt),
  ordersInvoiceIdIdx: index('orders_invoice_id_idx').on(t.invoiceId),
}))

// ─── Order Items ──────────────────────────────────────────────────────────────
export const orderItems = pgTable('order_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id, { onDelete: 'cascade' }),
  companyId: uuid('company_id').notNull(), // denormalised for RLS
  position: numeric('position', { precision: 4, scale: 0 }).notNull().default('0'),
  sku: text('sku'),
  asin: text('asin'),
  title: text('title').notNull(),
  quantity: numeric('quantity', { precision: 10, scale: 2 }).notNull().default('1'),
  unitPrice: numeric('unit_price', { precision: 12, scale: 4 }).notNull(),
  taxRate: numeric('tax_rate', { precision: 5, scale: 4 }).notNull().default('0.19'),
}, (t) => ({
  orderItemsOrderIdIdx: index('order_items_order_id_idx').on(t.orderId),
}))

// ─── Relations ────────────────────────────────────────────────────────────────
export const ordersRelations = relations(orders, ({ one, many }) => ({
  company: one(companies, { fields: [orders.companyId], references: [companies.id] }),
  invoice: one(invoices, { fields: [orders.invoiceId], references: [invoices.id] }),
  items: many(orderItems),
}))

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
}))

// ─── Types ────────────────────────────────────────────────────────────────────
export type Order = typeof orders.$inferSelect
export type NewOrder = typeof orders.$inferInsert
export type OrderItem = typeof orderItems.$inferSelect
export type NewOrderItem = typeof orderItems.$inferInsert
