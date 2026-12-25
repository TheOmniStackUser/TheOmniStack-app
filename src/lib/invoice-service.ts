import { db } from '@/db/client'
import { invoices, invoiceItems } from '@/db/schema/invoices'
import { orders, orderItems } from '@/db/schema/orders'
import { companies } from '@/db/schema/companies'
import { vatSettings } from '@/db/schema/vat-settings'
import { products, productMappings } from '@/db/schema/products'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { eq, and, desc, inArray, or } from 'drizzle-orm'
import React from 'react'
import { uploadDocument, buildInvoiceKey } from '@/lib/storage'
import { resolveBillingAddress } from '@/lib/order-address'
import { getOrderDisplayNumber } from '@/lib/order-number'
import { get2LetterCountryCode } from '@/lib/countries'
import { isAmazonSwitzerlandOrder, getOrderNoInvoiceReason, computeReconciledEbayOrderItems } from '@/lib/orders'
import { computeReconciledShopifyOrderItems, isAuxiliaryOrderItemSku } from '@/lib/shopify-orders'
import { computeReconciledAmazonOrderItems } from '@/lib/amazon-orders'
import { calculateGrossAnchoredTotals } from '@/lib/invoice-totals'

function getCalendarWeek(d: Date): number {
  const target = new Date(d.valueOf())
  const dayNr = (d.getDay() + 6) % 7
  target.setDate(target.getDate() - dayNr + 3)
  const firstThursday = target.valueOf()
  target.setMonth(0, 1)
  if (target.getDay() !== 4) {
    target.setMonth(0, 1 + ((4 - target.getDay()) + 7) % 7)
  }
  return 1 + Math.ceil((firstThursday - target.valueOf()) / 604800000)
}

export function formatDocumentNumber(
  formatTemplate: string,
  nextNum: number,
  padding: number,
  customerNumber?: string,
  supplierNumber?: string,
  date: Date = new Date()
): string {
  const year = date.getFullYear().toString()
  const yearShort = year.substring(2)
  const month = (date.getMonth() + 1).toString().padStart(2, '0')
  const day = date.getDate().toString().padStart(2, '0')
  const week = getCalendarWeek(date).toString().padStart(2, '0')
  const numStr = nextNum.toString().padStart(padding || 1, '0')

  return formatTemplate
    .replace(/%jahr%/g, year)
    .replace(/%jahr_kurz%/g, yearShort)
    .replace(/%monat%/g, month)
    .replace(/%woche%/g, week)
    .replace(/%tag%/g, day)
    .replace(/%kunde%/g, customerNumber || '')
    .replace(/%lieferant%/g, supplierNumber || '')
    .replace(/%nummer%/g, numStr)
}

/**
 * Generates a GoBD-compliant, unique Storno document number from the company's
 * creditNote number range (never reusing the original document's number).
 * Must be called inside a DB transaction (`tx`).
 */
export async function generateNextStornoNumber(
  tx: any,
  companyId: string,
  originalInvoiceNumber: string
): Promise<string> {
  const [company] = await tx
    .select()
    .from(companies)
    .where(eq(companies.id, companyId))
    .for('update')

  if (!company) {
    throw new Error('Mandant nicht gefunden')
  }

  const dbSettings = (company.documentNumberSettings as any) || {}
  const config = dbSettings.creditNote || getDefaultSettings('creditNote', company)

  const numberExists = async (candidate: string): Promise<boolean> => {
    if (candidate === originalInvoiceNumber) return true
    const existing = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), eq(invoices.invoiceNumber, candidate)))
      .limit(1)
    return existing.length > 0
  }

  if (config && config.auto) {
    let nextNum = parseInt(config.next, 10) || 1
    const padding = config.padding || 5
    let candidate = formatDocumentNumber(config.format, nextNum, padding, '', '')

    while (await numberExists(candidate)) {
      nextNum++
      candidate = formatDocumentNumber(config.format, nextNum, padding, '', '')
    }

    const updatedSettings = {
      ...dbSettings,
      creditNote: {
        ...config,
        next: (nextNum + 1).toString(),
      },
    }
    await tx
      .update(companies)
      .set({ documentNumberSettings: updatedSettings, updatedAt: new Date() })
      .where(eq(companies.id, companyId))

    return candidate
  }

  let candidate = `STO-${originalInvoiceNumber}`
  let suffix = 2
  while (await numberExists(candidate)) {
    candidate = `STO-${originalInvoiceNumber}-${suffix++}`
  }
  return candidate
}

export function getDefaultSettings(
  settingsKey: 'invoice' | 'quote' | 'creditNote' | 'deliveryNote' | 'purchaseOrder',
  company: { nextInvoiceNumber?: string; nextDeliveryNoteNumber?: string }
) {
  const defaults = {
    invoice: {
      auto: true,
      next: company.nextInvoiceNumber || '1',
      format: '%jahr%%nummer%',
      padding: 5,
      perContact: false
    },
    quote: {
      auto: true,
      next: '10001',
      format: 'ANG-%nummer%',
      padding: 5,
      perContact: false
    },
    creditNote: {
      auto: true,
      next: '10001',
      format: 'GS-%nummer%',
      padding: 5,
      perContact: false
    },
    deliveryNote: {
      auto: true,
      next: company.nextDeliveryNoteNumber || '1',
      format: 'LS-%nummer%',
      padding: 5,
      perContact: false
    },
    purchaseOrder: {
      auto: true,
      next: '10001',
      format: 'B-%nummer%',
      padding: 5,
      perContact: false
    }
  }
  return defaults[settingsKey]
}

/**
 * Defensive safeguard for eBay multi-quantity orders:
 * Ensures order item unit prices reflect per-unit net prices (lineItemCost / quantity)
 * rather than un-divided line totals before rendering PDFs or persisting invoices.
 * Only triggers when DB item totals diverge from eBay's raw pricingSummary.total by > 0.05
 * AND rawPayload line items mathematically reconcile to rawTotal within 0.05.
 */
async function reconcileEbayOrderItemsIfNeeded(
  order: any,
  companyId: string,
  dbClient: any
): Promise<void> {
  const reconciled = computeReconciledEbayOrderItems(order)
  if (!reconciled) return

  const {
    updates,
    rawDeliveryCost,
    rawOrderDiscount,
    rawTotal,
    existingShippingItem,
    existingDiscountItem,
    shippingTaxRate,
    shippingNetUnit,
    discountTaxRate,
    discountNetUnit,
    subtotalAmount,
    taxAmount,
    currentItemsGross,
  } = reconciled

  console.warn(
    `[InvoiceService] Auto-reconciling eBay order ${order.marketplaceOrderId}: items gross ${currentItemsGross.toFixed(2)} -> ${rawTotal.toFixed(2)}`
  )

  for (const u of updates) {
    const fixedUnitStr = u.netUnit.toFixed(4)
    await dbClient
      .update(orderItems)
      .set({ unitPrice: fixedUnitStr })
      .where(eq(orderItems.id, u.item.id))
    u.item.unitPrice = fixedUnitStr
  }

  if (rawDeliveryCost > 0) {
    const fixedShipStr = shippingNetUnit.toFixed(4)
    if (existingShippingItem) {
      await dbClient
        .update(orderItems)
        .set({ unitPrice: fixedShipStr })
        .where(eq(orderItems.id, existingShippingItem.id))
      existingShippingItem.unitPrice = fixedShipStr
    } else {
      const [insertedShipping] = await dbClient
        .insert(orderItems)
        .values({
          orderId: order.id,
          companyId,
          position: String((order.items || []).length),
          sku: 'SHIPPING',
          title: 'Versandkosten',
          quantity: '1.00',
          unitPrice: fixedShipStr,
          taxRate: shippingTaxRate.toFixed(4),
        })
        .returning()
      if (insertedShipping) {
        order.items.push(insertedShipping)
      }
    }
  } else if (existingShippingItem) {
    await dbClient
      .delete(orderItems)
      .where(eq(orderItems.id, existingShippingItem.id))
    order.items = (order.items || []).filter((i: any) => i.id !== existingShippingItem.id)
  }

  if (rawOrderDiscount < -0.001) {
    const fixedDiscStr = discountNetUnit.toFixed(4)
    if (existingDiscountItem) {
      await dbClient
        .update(orderItems)
        .set({ unitPrice: fixedDiscStr })
        .where(eq(orderItems.id, existingDiscountItem.id))
      existingDiscountItem.unitPrice = fixedDiscStr
    } else {
      const [insertedDiscount] = await dbClient
        .insert(orderItems)
        .values({
          orderId: order.id,
          companyId,
          position: String((order.items || []).length),
          sku: 'DISCOUNT',
          title: 'Rabatt',
          quantity: '1.00',
          unitPrice: fixedDiscStr,
          taxRate: discountTaxRate.toFixed(4),
        })
        .returning()
      if (insertedDiscount) {
        order.items.push(insertedDiscount)
      }
    }
  } else if (existingDiscountItem) {
    await dbClient
      .delete(orderItems)
      .where(eq(orderItems.id, existingDiscountItem.id))
    order.items = (order.items || []).filter((i: any) => i.id !== existingDiscountItem.id)
  }

  await dbClient
    .update(orders)
    .set({
      subtotalAmount: subtotalAmount.toFixed(2),
      taxAmount: taxAmount.toFixed(2),
      totalAmount: rawTotal.toFixed(2),
    })
    .where(eq(orders.id, order.id))

  order.subtotalAmount = subtotalAmount.toFixed(2)
  order.taxAmount = taxAmount.toFixed(2)
  order.totalAmount = rawTotal.toFixed(2)
}

function normalizeSkuCandidates(rawSku: string): string[] {
  const skus = new Set<string>()
  const trimmed = rawSku.trim()
  if (!trimmed) return []
  skus.add(trimmed)
  const prefixMatch = trimmed.match(/^(?:AZ|AMZ|FBA|EB|OT)[-_](.+)$/i)
  if (prefixMatch?.[1]) skus.add(prefixMatch[1])
  const suffixMatch = trimmed.match(/^(.+)[-_](?:MP|FBA|MV|DE)$/i)
  if (suffixMatch?.[1]) skus.add(suffixMatch[1])
  if (prefixMatch?.[1]) {
    const combined = prefixMatch[1].match(/^(.+)[-_](?:MP|FBA|MV|DE)$/i)
    if (combined?.[1]) skus.add(combined[1])
  }
  return Array.from(skus)
}

/**
 * Defensive safeguard for Shopify orders:
 * Ensures order items include all automatic + code discounts, charged shipping lines,
 * correct tax-excluded gross prices, and valid VAT rates (never blindly taking 0% tax
 * from Shopify shops that record 0.00 tax like tinyloaders.de).
 * Triggers whenever DB item gross or order totals diverge from rawPayload.total_price.
 */
export async function reconcileShopifyOrderItemsIfNeeded(
  order: any,
  companyId: string,
  dbClient: any,
  force = false
): Promise<boolean> {
  if (order.marketplace !== 'shopify') return false
  const raw = order.rawPayload as any
  if (!raw || !Array.isArray(raw.line_items) || raw.line_items.length === 0) return false

  // Fast pre-check so already-reconciled Shopify orders incur zero extra DB queries
  if (!force) {
    const quickCheck = computeReconciledShopifyOrderItems(order)
    if (!quickCheck) return false
  }

  // Load company taxRateSource, integration override, country VAT settings, and product catalog tax rates
  const [comp] = await dbClient
    .select({ taxRateSource: companies.taxRateSource })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1)

  let effectiveTaxRateSource: 'platform' | 'product' =
    (comp?.taxRateSource as 'platform' | 'product') || 'platform'

  if (raw._integrationId || raw._shopDomain) {
    const integ = raw._integrationId
      ? await dbClient
          .select({ metadata: marketplaceIntegrations.metadata })
          .from(marketplaceIntegrations)
          .where(
            and(
              eq(marketplaceIntegrations.id, raw._integrationId),
              eq(marketplaceIntegrations.companyId, companyId)
            )
          )
          .limit(1)
      : await dbClient
          .select({ metadata: marketplaceIntegrations.metadata })
          .from(marketplaceIntegrations)
          .where(
            and(
              eq(marketplaceIntegrations.environment, raw._shopDomain),
              eq(marketplaceIntegrations.companyId, companyId),
              eq(marketplaceIntegrations.type, 'shopify')
            )
          )
          .limit(1)

    const metaSource = (integ?.[0]?.metadata as any)?.taxRateSource
    if (metaSource && metaSource !== 'default') {
      effectiveTaxRateSource = metaSource
    }
  }

  const shippingCountryCode = get2LetterCountryCode(
    order.shippingCountry || raw.shipping_address?.country_code || 'DE'
  )

  const [countryVat] = await dbClient
    .select()
    .from(vatSettings)
    .where(
      and(
        eq(vatSettings.companyId, companyId),
        eq(vatSettings.countryCode, shippingCountryCode)
      )
    )
    .limit(1)

  let defaultVatRate = 0.19
  const isThirdCountry = countryVat?.vatType === 'third_country'
  const isOssCountry = countryVat?.vatType === 'oss'
  if (countryVat) {
    if (countryVat.vatType === 'below_threshold') {
      defaultVatRate = 0.19
    } else if (countryVat.vatType === 'third_country') {
      defaultVatRate = 0.0
    } else {
      const parsed = parseFloat(countryVat.vatRate)
      if (Number.isFinite(parsed)) defaultVatRate = parsed
    }
  }

  // Lookup catalog product tax rates for raw Shopify line item SKUs
  const rawSkus: string[] = (raw.line_items || [])
    .map((li: any) =>
      li.sku && String(li.sku).trim().length > 0
        ? String(li.sku).trim()
        : li.variant_id
          ? String(li.variant_id)
          : String(li.id)
    )
    .filter((s: string) => Boolean(s && !isAuxiliaryOrderItemSku(s)))

  const allCandidateSkus = Array.from(new Set(rawSkus.flatMap((s) => normalizeSkuCandidates(s))))
  const productTaxRatesBySku: Record<string, number> = {}

  if (allCandidateSkus.length > 0) {
    const catalogRows = await dbClient
      .select({
        sku: products.sku,
        taxRate: products.taxRate,
        mappingSku: productMappings.marketplaceSku,
        mappingProductId: productMappings.marketplaceProductId,
      })
      .from(products)
      .leftJoin(productMappings, eq(products.id, productMappings.productId))
      .where(
        and(
          eq(products.companyId, companyId),
          or(
            inArray(products.sku, allCandidateSkus),
            inArray(productMappings.marketplaceSku, allCandidateSkus),
            inArray(productMappings.marketplaceProductId, allCandidateSkus)
          )
        )
      )

    for (const p of catalogRows) {
      if (p.taxRate !== null && p.taxRate !== undefined) {
        const parsed = parseFloat(p.taxRate)
        if (Number.isFinite(parsed)) {
          if (p.sku) productTaxRatesBySku[p.sku] = parsed
          if (p.mappingSku) productTaxRatesBySku[p.mappingSku] = parsed
          if (p.mappingProductId) productTaxRatesBySku[p.mappingProductId] = parsed
        }
      }
    }
  }

  const reconciled = computeReconciledShopifyOrderItems(order, {
    defaultVatRate,
    isThirdCountry,
    isOssCountry,
    effectiveTaxRateSource,
    productTaxRatesBySku,
    normalizeSku: normalizeSkuCandidates,
    force,
  })
  if (!reconciled) return false

  console.warn(
    `[InvoiceService] Auto-reconciling Shopify order ${raw.name || order.marketplaceOrderId}: items gross ${reconciled.currentItemsGross.toFixed(2)} -> ${reconciled.totalAmount.toFixed(2)}`
  )

  const persistReconciliation = async (tx: any) => {
    await tx.delete(orderItems).where(eq(orderItems.orderId, order.id))
    const insertedItems = await tx
      .insert(orderItems)
      .values(
        reconciled.items.map((item, idx) => ({
          orderId: order.id,
          companyId,
          position: String(idx),
          sku: item.sku,
          title: item.title,
          quantity: item.quantity.toFixed(2),
          unitPrice: item.netUnit.toFixed(4),
          taxRate: item.taxRate.toFixed(4),
        }))
      )
      .returning()

    await tx
      .update(orders)
      .set({
        subtotalAmount: reconciled.subtotalAmount.toFixed(2),
        taxAmount: reconciled.taxAmount.toFixed(2),
        totalAmount: reconciled.totalAmount.toFixed(2),
      })
      .where(eq(orders.id, order.id))

    return insertedItems
  }

  const insertedItems = dbClient === db
    ? await db.transaction(persistReconciliation)
    : await persistReconciliation(dbClient)

  order.items = insertedItems
  order.subtotalAmount = reconciled.subtotalAmount.toFixed(2)
  order.taxAmount = reconciled.taxAmount.toFixed(2)
  order.totalAmount = reconciled.totalAmount.toFixed(2)
  return true
}

/**
 * Defensive safeguard for Amazon orders:
 * Ensures order items include charged shipping, shipping discounts, promotion
 * discounts, and gift wrap from rawPayload.rawItems so invoice gross matches
 * rawPayload.rawOrder.OrderTotal.
 */
export async function reconcileAmazonOrderItemsIfNeeded(
  order: any,
  companyId: string,
  dbClient: any,
  force = false
): Promise<boolean> {
  if (order.marketplace !== 'amazon') return false
  const raw = order.rawPayload as any
  if (!raw || !Array.isArray(raw.rawItems) || raw.rawItems.length === 0) return false

  if (!force) {
    const quickCheck = computeReconciledAmazonOrderItems(order)
    if (!quickCheck) return false
  }

  const [comp] = await dbClient
    .select({ taxRateSource: companies.taxRateSource })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1)

  let effectiveTaxRateSource: 'platform' | 'product' =
    (comp?.taxRateSource as 'platform' | 'product') || 'platform'

  const [amazonInteg] = await dbClient
    .select({ metadata: marketplaceIntegrations.metadata })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, companyId),
        eq(marketplaceIntegrations.type, 'amazon'),
        eq(marketplaceIntegrations.isActive, true)
      )
    )
    .limit(1)

  const metaSource = (amazonInteg?.metadata as any)?.taxRateSource
  if (metaSource && metaSource !== 'default') {
    effectiveTaxRateSource = metaSource
  }

  const shippingCountryCode = get2LetterCountryCode(
    order.shippingCountry || raw.rawOrder?.ShippingAddress?.CountryCode || 'DE'
  )

  const [countryVat] = await dbClient
    .select()
    .from(vatSettings)
    .where(
      and(
        eq(vatSettings.companyId, companyId),
        eq(vatSettings.countryCode, shippingCountryCode)
      )
    )
    .limit(1)

  let defaultVatRate = 0.19
  const isThirdCountry = countryVat?.vatType === 'third_country'
  const isOssCountry = countryVat?.vatType === 'oss'
  if (countryVat) {
    if (countryVat.vatType === 'below_threshold') {
      defaultVatRate = 0.19
    } else if (countryVat.vatType === 'third_country') {
      defaultVatRate = 0.0
    } else {
      const parsed = parseFloat(countryVat.vatRate)
      if (Number.isFinite(parsed)) defaultVatRate = parsed
    }
  }

  const rawSkus: string[] = (raw.rawItems || [])
    .flatMap((ri: any) => [ri.SellerSKU, ri.ASIN])
    .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
  const allCandidateSkus = Array.from(new Set(rawSkus.flatMap((s) => normalizeSkuCandidates(s))))
  const productTaxRatesBySku: Record<string, number> = {}

  if (allCandidateSkus.length > 0) {
    const catalogRows = await dbClient
      .select({
        sku: products.sku,
        taxRate: products.taxRate,
        mappingSku: productMappings.marketplaceSku,
        mappingProductId: productMappings.marketplaceProductId,
      })
      .from(products)
      .leftJoin(productMappings, eq(products.id, productMappings.productId))
      .where(
        and(
          eq(products.companyId, companyId),
          or(
            inArray(products.sku, allCandidateSkus),
            inArray(productMappings.marketplaceSku, allCandidateSkus),
            inArray(productMappings.marketplaceProductId, allCandidateSkus)
          )
        )
      )

    for (const p of catalogRows) {
      if (p.taxRate !== null && p.taxRate !== undefined) {
        const parsed = parseFloat(p.taxRate)
        if (Number.isFinite(parsed)) {
          if (p.sku) productTaxRatesBySku[p.sku] = parsed
          if (p.mappingSku) productTaxRatesBySku[p.mappingSku] = parsed
          if (p.mappingProductId) productTaxRatesBySku[p.mappingProductId] = parsed
        }
      }
    }
  }

  const reconciled = computeReconciledAmazonOrderItems(order, {
    defaultVatRate,
    isThirdCountry,
    isOssCountry,
    effectiveTaxRateSource,
    productTaxRatesBySku,
    normalizeSku: normalizeSkuCandidates,
    force,
  })
  if (!reconciled) return false

  console.warn(
    `[InvoiceService] Auto-reconciling Amazon order ${order.marketplaceOrderId}: items gross ${reconciled.currentItemsGross.toFixed(2)} -> ${reconciled.totalAmount.toFixed(2)}`
  )

  const persistReconciliation = async (tx: any) => {
    await tx.delete(orderItems).where(eq(orderItems.orderId, order.id))
    const insertedItems = await tx
      .insert(orderItems)
      .values(
        reconciled.items.map((item, idx) => ({
          orderId: order.id,
          companyId,
          position: String(idx),
          sku: item.sku,
          asin: item.asin || null,
          title: item.title,
          quantity: item.quantity.toFixed(2),
          unitPrice: item.netUnit.toFixed(4),
          taxRate: item.taxRate.toFixed(4),
        }))
      )
      .returning()

    await tx
      .update(orders)
      .set({
        subtotalAmount: reconciled.subtotalAmount.toFixed(2),
        taxAmount: reconciled.taxAmount.toFixed(2),
        totalAmount: reconciled.totalAmount.toFixed(2),
      })
      .where(eq(orders.id, order.id))

    return insertedItems
  }

  const insertedItems = dbClient === db
    ? await db.transaction(persistReconciliation)
    : await persistReconciliation(dbClient)

  order.items = insertedItems
  order.subtotalAmount = reconciled.subtotalAmount.toFixed(2)
  order.taxAmount = reconciled.taxAmount.toFixed(2)
  order.totalAmount = reconciled.totalAmount.toFixed(2)
  return true
}

/**
 * Automatically creates an invoice for a given order if one doesn't exist yet.
 * Returns the created invoice ID and the storage key of the generated PDF.
 * 
 * DESIGN: We perform PDF generation and upload BEFORE the DB transaction 
 * to avoid holding locks during expensive I/O and CPU tasks.
 */
export async function createInvoiceForOrder(orderId: string, companyId: string, options: { 
  txContext?: any, 
  isCreditNote?: boolean, 
  cancelsInvoiceId?: string,
  customText?: string, 
  taxOption?: string, 
  recipientVatId?: string,
  dueDate?: Date, 
  status?: 'issued' | 'draft', 
  draftName?: string,
  shippingCountry?: string,
  destinationCountry?: string,
  taxCountry?: string,
  orderNumber?: string,
  buyerReference?: string,
  externalId?: string,
  orderDate?: Date,
  documentType?: 'invoice' | 'quote' | 'delivery_note',
  allowReplaceCancelledInvoice?: boolean,
  skipReconciliation?: boolean,
} = {}) {
  const { 
    txContext, 
    isCreditNote = false, 
    cancelsInvoiceId,
    customText, 
    taxOption, 
    recipientVatId,
    dueDate: customDueDate, 
    status = 'issued', 
    draftName,
    shippingCountry,
    destinationCountry,
    taxCountry,
    orderNumber: customOrderNumber,
    buyerReference,
    externalId,
    orderDate: customOrderDate,
    documentType = 'invoice',
    allowReplaceCancelledInvoice = false,
    skipReconciliation = false,
  } = options
  // 1. Fetch data needed for PDF (outside transaction for better performance)
  const dbClient = txContext || db
  
  let cancelsInvoiceNumber: string | undefined
  let cancelsInvoiceDate: Date | undefined

  if (cancelsInvoiceId) {
    const originalInvoice = await dbClient.query.invoices.findFirst({
      where: eq(invoices.id, cancelsInvoiceId)
    })
    if (originalInvoice) {
      cancelsInvoiceNumber = originalInvoice.invoiceNumber
      cancelsInvoiceDate = originalInvoice.createdAt
    }
  }

  const order = await dbClient.query.orders.findFirst({
    where: and(eq(orders.id, orderId), eq(orders.companyId, companyId)),
    with: { 
      items: {
        orderBy: (items: any, { asc }: any) => [asc(items.position)]
      } 
    }
  })

  if (!order) throw new Error('Order not found')
  if (order.invoiceId && documentType === 'invoice') {
    if (!allowReplaceCancelledInvoice) {
      return { skipped: true, reason: 'Invoice already exists' }
    }
    const existingInv = await dbClient.query.invoices.findFirst({
      where: and(eq(invoices.id, order.invoiceId), eq(invoices.companyId, companyId)),
      columns: { status: true }
    })
    if (existingInv && existingInv.status !== 'cancelled') {
      return { skipped: true, reason: 'Bestehende Rechnung ist nicht storniert' }
    }
  }

  // Replacement, noInvoice, 0 EUR, or Amazon Switzerland orders: do not permit formal invoice creation
  if ((documentType === 'invoice' || !documentType) && !isCreditNote) {
    const noInvoiceReason = getOrderNoInvoiceReason(order)
    if (noInvoiceReason) {
      console.log(`[InvoiceService] Skipping invoice creation for Order ${order.marketplaceOrderId}: ${noInvoiceReason}`)
      return { skipped: true, reason: noInvoiceReason }
    }
  }

  const hasManualTaxOverride = Boolean(skipReconciliation || (order.rawPayload as any)?.manualTaxOverride)

  if (!hasManualTaxOverride) {
    // Self-heal stale eBay multi-quantity unit prices before generating PDF or persisting invoice
    try {
      await reconcileEbayOrderItemsIfNeeded(order, companyId, dbClient)
    } catch (reconcileErr) {
      console.warn(`[InvoiceService] eBay order reconciliation warning for ${order.marketplaceOrderId}:`, reconcileErr)
    }

    // Self-heal stale Shopify orders (missing discounts, shipping, or tax-excluded pricing)
    try {
      await reconcileShopifyOrderItemsIfNeeded(order, companyId, dbClient)
    } catch (reconcileErr) {
      console.warn(`[InvoiceService] Shopify order reconciliation warning for ${order.marketplaceOrderId}:`, reconcileErr)
    }

    // Self-heal stale Amazon orders (missing shipping, shipping discounts, or promotions)
    try {
      await reconcileAmazonOrderItemsIfNeeded(order, companyId, dbClient)
    } catch (reconcileErr) {
      console.warn(`[InvoiceService] Amazon order reconciliation warning for ${order.marketplaceOrderId}:`, reconcileErr)
    }
  }

  const [company] = await dbClient.select().from(companies).where(eq(companies.id, companyId)).limit(1)
  if (!company) throw new Error('Company not found')

  // 2. Generate Invoice Number
  let settingsKey: 'invoice' | 'quote' | 'creditNote' | 'deliveryNote' | 'purchaseOrder' = 'invoice'
  if (isCreditNote) {
    settingsKey = 'creditNote'
  } else if (documentType === 'quote') {
    settingsKey = 'quote'
  } else if (documentType === 'delivery_note') {
    settingsKey = 'deliveryNote'
  }

  const dbSettings = company.documentNumberSettings as any
  const config = dbSettings?.[settingsKey] || getDefaultSettings(settingsKey, company)

  let invoiceNumber = ''
  if (config && config.auto) {
    const nextNum = parseInt(config.next, 10) || 1
    const padding = config.padding || 5
    const customerNumber = order.customerNumber || ''
    
    invoiceNumber = formatDocumentNumber(
      config.format,
      nextNum,
      padding,
      customerNumber,
      ''
    )
  } else if (config && !config.auto) {
    invoiceNumber = customOrderNumber || `MAN-${Date.now()}`
  } else {
    // Fallback to legacy sequence generation
    const [lastInvoice] = await dbClient
      .select({ invoiceNumber: invoices.invoiceNumber })
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), eq(invoices.documentType, documentType)))
      .orderBy(desc(invoices.invoiceNumber))
      .limit(1)

    let nextNumber = 1
    if (lastInvoice) {
      const match = lastInvoice.invoiceNumber.match(/(\d+)$/)
      if (match) nextNumber = parseInt(match[1]) + 1
    }
    const prefix = documentType === 'quote' ? 'ANG' : (documentType === 'delivery_note' ? 'LS' : 'INV')
    invoiceNumber = `${prefix}-${new Date().getFullYear()}-${nextNumber.toString().padStart(5, '0')}`
  }

  // 3. Generate PDF Buffer (CPU intensive)
  // Dynamic imports required to avoid ESM/CJS module conflict
  const { renderToBuffer } = await import('@react-pdf/renderer')
  const { fetchImageAsBase64 } = await import('@/lib/image-fetcher')
  const logoBase64 = await fetchImageAsBase64(company.logoUrl || undefined)

  const { paymentMethod, isPaid } = extractPaymentInfo(order)
  const metadata = (order.rawPayload as any)?.manualMetadata || {}

  const resolvedBilling = resolveBillingAddress(order)

  let billingName = resolvedBilling?.name || order.buyerName || order.shippingName || ''
  let billingCompany = resolvedBilling?.company || ''
  let billingAddressAddition = resolvedBilling?.addressAddition || ''
  let billingPhone = resolvedBilling?.phone || order.buyerPhone || ''
  let billingStreet = resolvedBilling?.street || order.shippingStreet || ''
  let billingZip = resolvedBilling?.zip || order.shippingZip || ''
  let billingCity = resolvedBilling?.city || order.shippingCity || ''
  let billingCountry = resolvedBilling?.country || order.shippingCountry || 'DE'

  let pdfBuffer;
  if (documentType === 'delivery_note') {
    const { DeliveryNoteDocument } = await import('@/components/pdf/delivery-note')
    const mappedOrder = {
      ...order,
      shippingName: order.shippingName || order.buyerName || '',
      shippingCompany: order.shippingCompany || '',
      shippingAddressAddition: order.shippingAddressAddition || '',
      shippingPhone: order.buyerPhone || '',
      shippingStreet: order.shippingStreet || '',
      shippingZip: order.shippingZip || '',
      shippingCity: order.shippingCity || '',
      shippingCountry: order.shippingCountry || 'DE',
      customerNumber: order.customerNumber || '–',
      deliveryNoteNumber: invoiceNumber,
      marketplace: order.marketplace,
      rawPayload: order.rawPayload,
      marketplaceOrderId: order.marketplaceOrderId,
      marketplacePurchaseDate: order.marketplacePurchaseDate || new Date(),
      items: order.items.map((i: typeof orderItems.$inferSelect) => ({
        quantity: Number(i.quantity),
        sku: i.sku,
        title: i.title || 'Produkt',
      }))
    }
    pdfBuffer = await renderToBuffer(
      React.createElement(DeliveryNoteDocument, {
        order: mappedOrder,
        company: company,
      }) as any
    )
  } else {
    const { InvoiceDocument } = await import('@/components/pdf/invoice')
    const displayOrderNum = getOrderDisplayNumber(order)
    pdfBuffer = await renderToBuffer(
      React.createElement(InvoiceDocument, {
        invoiceNumber,
        date: new Date(),
        dueDate: customDueDate || new Date(),
        orderNumber: customOrderNumber || metadata.orderNumber || (order.marketplace === 'manual' ? undefined : displayOrderNum),
        orderDate: customOrderDate || order.marketplacePurchaseDate || undefined,
        buyerReference: buyerReference || metadata.buyerReference,
        externalId: externalId || metadata.externalId,
        customerNumber: order.customerNumber || '–',
        customText: customText || metadata.customText,
        taxOption: taxOption || metadata.taxOption,
        company: {
          name: company.legalName || company.name,
          street: company.street || undefined,
          zip: company.zip || undefined,
          city: company.city || undefined,
          country: company.country,
          email: company.email || undefined,
          phone: company.phone || undefined,
          website: company.website || undefined,
          vatId: company.vatId || undefined,
          taxId: company.taxId || undefined,
          bankName: company.bankName || undefined,
          bankIban: company.iban || undefined,
          bankBic: company.bic || undefined,
          logoUrl: logoBase64 || undefined,
          paymentRecipient: company.paymentRecipient || undefined,
          management: company.management || undefined,
          registrationCourt: company.registrationCourt || undefined,
          internationalLanguage: company.internationalLanguage || undefined,
          footerText: documentType === 'quote' ? (company.offerFooter || undefined) : (company.invoiceFooter || undefined),
          footerTextEn: documentType === 'quote' ? (company.offerFooterEn || undefined) : (company.invoiceFooterEn || undefined),
        },
        recipient: {
          name: billingName,
          company: billingCompany,
          addressAddition: billingAddressAddition,
          phone: billingPhone,
          street: billingStreet,
          zip: billingZip,
          city: billingCity,
          country: billingCountry,
          vatId: recipientVatId || metadata.recipientVatId || (order.rawPayload as any)?.manualBillingAddress?.vatId || undefined,
        },
        items: order.items.map((i: typeof orderItems.$inferSelect) => ({
          sku: i.sku,
          title: i.title || 'Produkt',
          quantity: Number(i.quantity),
          unitPrice: parseFloat(i.unitPrice),
          taxRate: parseFloat(i.taxRate),
        })),
        currency: order.currency,
        paymentMethod,
        isCreditNote,
        documentType,
        cancelsInvoiceNumber,
        cancelsInvoiceDate,
        discountRate: metadata.discountRate,
        skontoRate: metadata.skontoRate,
        skontoDays: metadata.skontoDays,
        showServiceDateNote: metadata.showServiceDateNote,
        serviceDate: metadata.serviceDate,
        targetGrossTotal:
          !metadata.discountRate && order.totalAmount && parseFloat(order.totalAmount) > 0
            ? parseFloat(order.totalAmount)
            : undefined,
      }) as any
    )
  }

  // 4. Upload to Storage (I/O intensive)
  const storageKey = buildInvoiceKey(companyId, invoiceNumber)
  await uploadDocument(storageKey, pdfBuffer)

  // 5. Save to Database (Fast Transaction)
  const runDbAction = async (tx: any) => {
    // Double check inside transaction for invoice duplicates
    if (documentType === 'invoice') {
      const currentOrder = await tx.query.orders.findFirst({
        where: and(eq(orders.id, orderId), eq(orders.companyId, companyId)),
        columns: { invoiceId: true }
      })
      if (currentOrder?.invoiceId) {
        if (!allowReplaceCancelledInvoice) {
          return { skipped: true, reason: 'Invoice already exists' }
        }
        const existingInv = await tx.query.invoices.findFirst({
          where: and(eq(invoices.id, currentOrder.invoiceId), eq(invoices.companyId, companyId)),
          columns: { status: true }
        })
        if (existingInv && existingInv.status !== 'cancelled') {
          return { skipped: true, reason: 'Bestehende Rechnung ist nicht storniert' }
        }
      }
    }

    // Increment document next number if auto-numbering is enabled
    const [dbCompany] = await tx
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .for('update')

    if (dbCompany) {
      const currentSettings = dbCompany.documentNumberSettings as any || {}
      const config = currentSettings[settingsKey] || getDefaultSettings(settingsKey, dbCompany)
      if (config && config.auto) {
        const nextNum = parseInt(config.next, 10) || 1
        const updatedSettings = {
          ...currentSettings,
          [settingsKey]: {
            ...config,
            next: (nextNum + 1).toString()
          }
        }
        
        const updateData: any = {
          documentNumberSettings: updatedSettings,
          updatedAt: new Date()
        }
        
        if (settingsKey === 'invoice') {
          updateData.nextInvoiceNumber = (nextNum + 1).toString()
        } else if (settingsKey === 'deliveryNote') {
          updateData.nextDeliveryNoteNumber = (nextNum + 1).toString()
        }

        await tx.update(companies)
          .set(updateData)
          .where(eq(companies.id, companyId))
      }
    }

    const targetOrderGross =
      !metadata.discountRate && order.totalAmount && parseFloat(order.totalAmount) > 0
        ? parseFloat(order.totalAmount)
        : undefined
    const anchoredTotals = calculateGrossAnchoredTotals(order.items, {
      targetGrossTotal: targetOrderGross,
    })
    const calculatedSubtotal = anchoredTotals.subtotalAmount
    const calculatedTax = anchoredTotals.taxAmount
    const calculatedTotal = anchoredTotals.totalAmount

    const [newInvoice] = await tx
      .insert(invoices)
      .values({
        companyId,
        invoiceNumber,
        status,
        draftName,
        documentType,
        recipientName: billingName,
        recipientCompany: billingCompany,
        recipientAddressAddition: billingAddressAddition,
        recipientPhone: billingPhone,
        recipientStreet: billingStreet,
        recipientZip: billingZip,
        recipientCity: billingCity,
        recipientCountry: billingCountry,
        recipientEmail: order.buyerEmail || null,
        currency: order.currency || 'EUR',
        subtotalAmount: calculatedSubtotal.toFixed(2),
        taxAmount: calculatedTax.toFixed(2),
        totalAmount: calculatedTotal.toFixed(2),
        taxRate: (calculatedTax / calculatedSubtotal || 0).toFixed(4),
        isCreditNote,
        cancelsInvoiceId: cancelsInvoiceId || null,
        dueAt: customDueDate || new Date(),
        pdfStorageKey: storageKey,
        pdfGeneratedAt: new Date(),
        issuedAt: status === 'issued' ? new Date() : null,
        paidAt: isPaid && status === 'issued' ? (order.marketplacePurchaseDate || new Date()) : null,
      })
      .returning({ id: invoices.id })

    // Create Items
    if (order.items.length > 0) {
      await tx.insert(invoiceItems).values(
        order.items.map((item: typeof orderItems.$inferSelect, index: number) => ({
          invoiceId: newInvoice.id,
          companyId,
          position: (index + 1).toString(),
          sku: item.sku,
          description: item.title || 'Produkt',
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          taxRate: item.taxRate,
          lineTotal: (parseFloat(item.unitPrice) * parseFloat(item.quantity)).toFixed(2),
        }))
      )
    }

    // Link to Order and update status if it is a standard invoice
    const newStatus = order.status
    await tx.update(orders)
      .set({ 
        invoiceId: newInvoice.id,
        status: documentType === 'invoice' ? newStatus : order.status
      })
      .where(eq(orders.id, orderId))

    return { 
      invoiceId: newInvoice.id, 
      invoiceNumber, 
      storageKey, 
      pdfBuffer 
    }
  }

  let result;
  if (txContext) {
    result = await runDbAction(txContext)
  } else {
    result = await db.transaction(async (tx) => await runDbAction(tx))
  }

  // Trigger Lexoffice auto-export if enabled
  if (
    result &&
    result.invoiceId &&
    company.lexofficeAutoExport &&
    company.lexofficeApiKey &&
    status === 'issued' &&
    documentType === 'invoice'
  ) {
    import('@/lib/lexoffice').then(({ exportInvoiceToLexoffice }) => {
      // Delay slightly to ensure transaction is committed if txContext was used
      setTimeout(() => {
        exportInvoiceToLexoffice(result.invoiceId!, companyId).catch(err => {
          console.error(`[Lexoffice Auto-Export] Failed for invoice ${result.invoiceId}:`, err)
        })
      }, 2000)
    }).catch(console.error)
  }

  return result
}

export function extractPaymentInfo(order: any) {
  const marketplace = order.marketplace ? order.marketplace.toLowerCase() : 'manual'
  const raw = order.rawPayload || {}
  
  let paymentMethod = 'Marketplace'
  let isPaid = true // Default for marketplace orders that are ready for invoicing
  
  try {
    if (marketplace === 'otto') {
      paymentMethod = 'Otto.de'
    } else if (marketplace === 'aboutyou') {
      paymentMethod = 'About You'
    } else if (marketplace === 'amazon') {
      paymentMethod = 'Amazon'
    } else if (marketplace === 'kaufland') {
      paymentMethod = 'Kaufland'
    } else if (marketplace === 'galaxus') {
      paymentMethod = 'Galaxus'
    } else if (marketplace === 'loom' || marketplace.startsWith('loom_')) {
      paymentMethod = raw.payment_method || 'Secret Sales (Loom)'
    } else if (marketplace === 'ebay') {
      paymentMethod = 'eBay'
    } else if (marketplace === 'etsy') {
      paymentMethod = 'Etsy'
      isPaid = true
    } else if (
      marketplace.startsWith('mirakl_') ||
      marketplace.includes('decathlon') ||
      marketplace.includes('secret sales') ||
      marketplace === 'shop-apotheke'
    ) {
      paymentMethod = raw.payment_type || raw.payment_workflow || 'Marketplace'
    } else if (marketplace === 'shopify') {
      paymentMethod = raw.gateway || 'Shopify'
      isPaid = raw.financial_status === 'paid'
    } else if (marketplace === 'woocommerce') {
      paymentMethod = raw.payment_method_title || 'WooCommerce'
      isPaid = raw.status === 'completed' || raw.status === 'processing'
    } else if (marketplace === 'shopware') {
      paymentMethod = raw.transactions?.[0]?.paymentMethod?.name || 'Shopware'
      isPaid = raw.transactions?.[0]?.stateMachineState?.technicalName === 'paid'
    } else if (marketplace === 'manual') {
      paymentMethod = ''
      isPaid = false
    } else {
      paymentMethod = 'Marketplace'
      isPaid = true
    }
  } catch (err) {
    console.error('[InvoiceService] Error extracting payment info:', err)
  }
  
  return { paymentMethod, isPaid }
}

/**
 * Regenerates the PDF for an existing invoice.
 * Useful when the template or company details have changed.
 */
export async function regenerateInvoicePdf(invoiceId: string, companyId: string) {
  const invoice = await db.query.invoices.findFirst({
    where: and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)),
    with: {
      items: {
        orderBy: (items: any, { asc }: any) => [asc(items.position)]
      },
      originalInvoice: true,
    }
  })

  if (!invoice) throw new Error('Invoice not found')

  const [company] = await db.select().from(companies).where(eq(companies.id, companyId)).limit(1)
  if (!company) throw new Error('Company not found')

  // Find associated order to get order number and payment info (walking cancellation chain if needed)
  let order = await db.query.orders.findFirst({
    where: eq(orders.invoiceId, invoiceId)
  })
  if (!order && invoice.cancelsInvoiceId) {
    let currentCancelId: string | null = invoice.cancelsInvoiceId
    for (let depth = 0; depth < 3 && !order && currentCancelId; depth++) {
      order = await db.query.orders.findFirst({
        where: eq(orders.invoiceId, currentCancelId)
      })
      if (!order) {
        const parentInv: { cancelsInvoiceId: string | null } | undefined =
          await db.query.invoices.findFirst({
            where: eq(invoices.id, currentCancelId),
            columns: { cancelsInvoiceId: true }
          })
        currentCancelId = parentInv?.cancelsInvoiceId || null
      }
    }
  }

  // Dynamic imports for PDF generation
  const { renderToBuffer } = await import('@react-pdf/renderer')
  const { InvoiceDocument } = await import('@/components/pdf/invoice')
  const { fetchImageAsBase64 } = await import('@/lib/image-fetcher')
  
  const logoBase64 = await fetchImageAsBase64(company.logoUrl || undefined)

  const paymentInfo = order ? extractPaymentInfo(order) : { paymentMethod: 'Marketplace', isPaid: true }
  const metadata = (order?.rawPayload as any)?.manualMetadata || {}

  let pdfBuffer;
  if (invoice.documentType === 'delivery_note') {
    const { DeliveryNoteDocument } = await import('@/components/pdf/delivery-note')
    const mappedOrder = {
      ...(order || {}),
      shippingName: invoice.recipientName || '',
      shippingCompany: invoice.recipientCompany || '',
      shippingAddressAddition: invoice.recipientAddressAddition || '',
      shippingPhone: invoice.recipientPhone || '',
      shippingStreet: invoice.recipientStreet || '',
      shippingZip: invoice.recipientZip || '',
      shippingCity: invoice.recipientCity || '',
      shippingCountry: invoice.recipientCountry || 'DE',
      customerNumber: order?.customerNumber || '–',
      deliveryNoteNumber: invoice.invoiceNumber,
      marketplace: order?.marketplace,
      rawPayload: order?.rawPayload,
      marketplaceOrderId: order?.marketplaceOrderId || '–',
      marketplacePurchaseDate: order?.marketplacePurchaseDate || invoice.createdAt,
      items: invoice.items.map((i: any) => ({
        quantity: Number(i.quantity),
        sku: i.sku,
        title: i.description || 'Produkt',
      }))
    }
    pdfBuffer = await renderToBuffer(
      React.createElement(DeliveryNoteDocument, {
        order: mappedOrder,
        company: company,
      }) as any
    )
  } else {
    const { InvoiceDocument } = await import('@/components/pdf/invoice')
    const displayOrderNum = order ? getOrderDisplayNumber(order) : undefined
    pdfBuffer = await renderToBuffer(
      React.createElement(InvoiceDocument, {
        invoiceNumber: invoice.invoiceNumber,
        date: invoice.createdAt,
        dueDate: invoice.dueAt || invoice.createdAt,
        orderNumber: (order?.marketplace === 'manual' ? (metadata.orderNumber || undefined) : displayOrderNum) || undefined,
        orderDate: order?.marketplacePurchaseDate || undefined,
        customerNumber: order?.customerNumber || '–',
        customText: metadata.customText || undefined,
        taxOption: metadata.taxOption || undefined,
        buyerReference: metadata.buyerReference || undefined,
        externalId: metadata.externalId || undefined,
        company: {
          name: company.legalName || company.name,
          street: company.street || undefined,
          zip: company.zip || undefined,
          city: company.city || undefined,
          country: company.country,
          email: company.email || undefined,
          phone: company.phone || undefined,
          website: company.website || undefined,
          vatId: company.vatId || undefined,
          taxId: company.taxId || undefined,
          bankName: company.bankName || undefined,
          bankIban: company.iban || undefined,
          bankBic: company.bic || undefined,
          logoUrl: logoBase64 || undefined,
          paymentRecipient: company.paymentRecipient || undefined,
          management: company.management || undefined,
          registrationCourt: company.registrationCourt || undefined,
          internationalLanguage: company.internationalLanguage || undefined,
          footerText: invoice.documentType === 'quote' ? (company.offerFooter || undefined) : (company.invoiceFooter || undefined),
          footerTextEn: invoice.documentType === 'quote' ? (company.offerFooterEn || undefined) : (company.invoiceFooterEn || undefined),
        },
        recipient: {
          name: invoice.recipientName || '',
          company: invoice.recipientCompany || '',
          addressAddition: invoice.recipientAddressAddition || '',
          phone: invoice.recipientPhone || '',
          street: invoice.recipientStreet || '',
          zip: invoice.recipientZip || '',
          city: invoice.recipientCity || '',
          country: invoice.recipientCountry || 'DE',
          vatId: metadata.recipientVatId || (order?.rawPayload as any)?.manualBillingAddress?.vatId || undefined,
        },
        items: invoice.items.map((i: any) => ({
          sku: i.sku,
          title: i.description,
          quantity: Number(i.quantity),
          unitPrice: parseFloat(i.unitPrice),
          taxRate: parseFloat(i.taxRate),
        })),
        currency: invoice.currency,
        paymentMethod: paymentInfo.paymentMethod,
        isCreditNote: invoice.isCreditNote || false,
        isStorno: Boolean(
          invoice.cancelsInvoiceId &&
          invoice.originalInvoice &&
          (invoice.invoiceNumber === invoice.originalInvoice.invoiceNumber ||
            !invoice.isCreditNote ||
            (invoice.originalInvoice.status === 'cancelled' &&
              Math.abs(
                Math.abs(Number(invoice.totalAmount)) -
                  Math.abs(Number(invoice.originalInvoice.totalAmount))
              ) < 0.01))
        ),
        documentType: invoice.documentType || 'invoice',
        cancelsInvoiceNumber: invoice.originalInvoice?.invoiceNumber || undefined,
        cancelsInvoiceDate: invoice.originalInvoice?.createdAt || undefined,
        discountRate: metadata.discountRate,
        skontoRate: metadata.skontoRate,
        skontoDays: metadata.skontoDays,
        showServiceDateNote: metadata.showServiceDateNote,
        serviceDate: metadata.serviceDate,
        targetGrossTotal:
          !metadata.discountRate && invoice.totalAmount && parseFloat(invoice.totalAmount) > 0
            ? parseFloat(invoice.totalAmount)
            : undefined,
      }) as any
    )
  }

  const storageKey = invoice.pdfStorageKey || buildInvoiceKey(companyId, invoice.invoiceNumber)
  await uploadDocument(storageKey, pdfBuffer)

  // Update generated timestamp
  await db.update(invoices)
    .set({ pdfGeneratedAt: new Date(), pdfStorageKey: storageKey })
    .where(eq(invoices.id, invoiceId))

  return { storageKey }
}

export async function addDunningFeeToInvoice(
  invoiceId: string,
  companyId: string,
  feeAmount: string,
  stageLabel: string
) {
  const fee = parseFloat(feeAmount)
  if (isNaN(fee) || fee <= 0) return

  await db.transaction(async (tx) => {
    // 1. Fetch current invoice with items
    const invoice = await tx.query.invoices.findFirst({
      where: and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)),
      with: { items: true }
    })
    if (!invoice) throw new Error('Rechnung nicht gefunden')

    // 2. Prevent duplicate fee additions for the same stage
    const alreadyExists = invoice.items.some(
      (item: any) => item.sku === 'MAHNGEBUEHR' && item.description.includes(stageLabel)
    )
    if (alreadyExists) {
      console.log(`[DunningFee] Fee for ${stageLabel} already added to invoice ${invoice.invoiceNumber}.`)
      return
    }

    // Find the next position for the item list
    let maxPosition = 0
    for (const item of invoice.items) {
      const pos = parseInt(item.position)
      if (!isNaN(pos) && pos > maxPosition) {
        maxPosition = pos
      }
    }
    const nextPosition = (maxPosition + 1).toString()

    // 3. Insert invoice item for Mahngebühr (0% VAT damage compensation)
    await tx.insert(invoiceItems).values({
      invoiceId,
      companyId,
      position: nextPosition,
      sku: 'MAHNGEBUEHR',
      description: `Mahngebühr (${stageLabel})`,
      quantity: '1',
      unitPrice: fee.toFixed(2),
      taxRate: '0.0000',
      lineTotal: fee.toFixed(2)
    })

    // 4. Recalculate totals
    const newSubtotal = parseFloat(invoice.subtotalAmount) + fee
    const newTotal = parseFloat(invoice.totalAmount) + fee
    const taxVal = parseFloat(invoice.taxAmount)
    const newTaxRate = (newSubtotal > 0 ? taxVal / newSubtotal : 0).toFixed(4)

    // 5. Update invoice totals in DB
    await tx.update(invoices)
      .set({
        subtotalAmount: newSubtotal.toFixed(2),
        totalAmount: newTotal.toFixed(2),
        taxRate: newTaxRate,
      })
      .where(eq(invoices.id, invoiceId))
  })

  // 6. Regenerate PDF
  await regenerateInvoicePdf(invoiceId, companyId)
}
