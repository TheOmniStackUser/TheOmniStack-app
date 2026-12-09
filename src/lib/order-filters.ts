import { sql } from 'drizzle-orm'
import { orders } from '@/db/schema/orders'
import { invoices } from '@/db/schema/invoices'

/**
 * Matches orders explicitly flagged as replacement, non-invoiceable, or excluded from revenue
 * in `rawPayload` or `rawPayload.manualMetadata`.
 */
export const SQL_IS_REPLACEMENT_OR_EXCLUDED_ORDER = sql`(
  COALESCE(${orders.rawPayload}->>'isReplacement', '') = 'true'
  OR COALESCE(${orders.rawPayload}->>'orderType', '') = 'replacement'
  OR COALESCE(${orders.rawPayload}->>'noInvoice', '') = 'true'
  OR COALESCE(${orders.rawPayload}->>'excludedFromRevenue', '') = 'true'
  OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'isReplacement', '') = 'true'
  OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'orderType', '') = 'replacement'
  OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'noInvoice', '') = 'true'
  OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'excludedFromRevenue', '') = 'true'
)`

/**
 * Matches orders explicitly marked as replacement (`isReplacement` / `orderType = 'replacement'`).
 */
export const SQL_IS_REPLACEMENT_ORDER = sql`(
  COALESCE(${orders.rawPayload}->>'isReplacement', '') = 'true'
  OR COALESCE(${orders.rawPayload}->>'orderType', '') = 'replacement'
  OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'isReplacement', '') = 'true'
  OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'orderType', '') = 'replacement'
)`

/**
 * Orders eligible for invoice generation / "missing invoice" detection:
 * must NOT be a replacement/noInvoice order and must have totalAmount > 0.
 */
export const SQL_ORDER_IS_BILLABLE = sql`(
  NOT (
    COALESCE(${orders.rawPayload}->>'isReplacement', '') = 'true'
    OR COALESCE(${orders.rawPayload}->>'orderType', '') = 'replacement'
    OR COALESCE(${orders.rawPayload}->>'noInvoice', '') = 'true'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'isReplacement', '') = 'true'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'orderType', '') = 'replacement'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'noInvoice', '') = 'true'
  )
  AND COALESCE(${orders.totalAmount}::numeric, 0) > 0
)`

/**
 * Orders that count toward sales revenue, AOV, and order-based performance analytics:
 * excludes replacement orders, revenue-excluded orders, and 0 EUR orders.
 */
export const SQL_ORDER_COUNTS_AS_REVENUE = sql`(
  NOT (
    COALESCE(${orders.rawPayload}->>'isReplacement', '') = 'true'
    OR COALESCE(${orders.rawPayload}->>'orderType', '') = 'replacement'
    OR COALESCE(${orders.rawPayload}->>'excludedFromRevenue', '') = 'true'
    OR COALESCE(${orders.rawPayload}->>'noInvoice', '') = 'true'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'isReplacement', '') = 'true'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'orderType', '') = 'replacement'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'excludedFromRevenue', '') = 'true'
    OR COALESCE(${orders.rawPayload}->'manualMetadata'->>'noInvoice', '') = 'true'
  )
  AND COALESCE(${orders.totalAmount}::numeric, 0) > 0
)`

/**
 * Invoices eligible for revenue / open-invoice KPIs on the dashboard:
 * excludes non-credit-note invoices with totalAmount <= 0 and any invoice linked
 * to a replacement or revenue-excluded order.
 */
export const SQL_INVOICE_IS_REVENUE_ELIGIBLE = sql`(
  (${invoices.isCreditNote} = true OR COALESCE(${invoices.totalAmount}::numeric, 0) > 0)
  AND NOT EXISTS (
    SELECT 1 FROM ${orders} o
    WHERE (o.invoice_id = ${invoices.id} OR o.invoice_id = ${invoices.cancelsInvoiceId})
      AND (
        COALESCE(o.raw_payload->>'isReplacement', '') = 'true'
        OR COALESCE(o.raw_payload->>'orderType', '') = 'replacement'
        OR COALESCE(o.raw_payload->>'excludedFromRevenue', '') = 'true'
        OR COALESCE(o.raw_payload->>'noInvoice', '') = 'true'
        OR COALESCE(o.raw_payload->'manualMetadata'->>'isReplacement', '') = 'true'
        OR COALESCE(o.raw_payload->'manualMetadata'->>'orderType', '') = 'replacement'
        OR COALESCE(o.raw_payload->'manualMetadata'->>'excludedFromRevenue', '') = 'true'
        OR COALESCE(o.raw_payload->'manualMetadata'->>'noInvoice', '') = 'true'
      )
  )
)`
