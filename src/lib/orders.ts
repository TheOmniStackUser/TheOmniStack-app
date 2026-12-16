import { get2LetterCountryCode } from './countries'
import { calculateGrossAnchoredTotals } from './invoice-totals'

/**
 * Checks whether an order is an Amazon order destined for Switzerland (CH).
 * 
 * Under Amazon VCS / Marketplace Facilitator regulations, Amazon directly handles
 * VAT and customer invoicing for Swiss shipments. Sellers must not generate, upload,
 * or send merchant invoices for these orders.
 */
export function isAmazonSwitzerlandOrder(order: {
  marketplace?: string | null
  shippingCountry?: string | null
  shipping_country?: string | null
  recipientCountry?: string | null
  recipient_country?: string | null
  rawPayload?: any
  raw_payload?: any
} | null | undefined): boolean {
  if (!order) return false

  const mp = (order.marketplace || '').toLowerCase().trim()
  if (mp !== 'amazon') return false

  const payload = order.rawPayload || order.raw_payload
  const rawCountry = (
    order.shippingCountry ||
    order.shipping_country ||
    order.recipientCountry ||
    order.recipient_country ||
    payload?.rawOrder?.ShippingAddress?.CountryCode ||
    payload?.ShippingAddress?.CountryCode ||
    ''
  )

  const code = get2LetterCountryCode(rawCountry)
  return code === 'CH'
}

/**
 * Pure helper to detect and normalize stale eBay multi-quantity item pricing
 * (where lineItemCost was mistakenly stored as unitPrice instead of lineItemCost / qty).
 * Returns normalized items + subtotal/tax if a mismatch is mathematically confirmed
 * against rawPayload.pricingSummary.total, otherwise returns null.
 */
export type OrderLikeForFlags = {
  marketplace?: string | null
  shippingCountry?: string | null
  shipping_country?: string | null
  recipientCountry?: string | null
  recipient_country?: string | null
  totalAmount?: string | number | null
  total_amount?: string | number | null
  rawPayload?: unknown
  raw_payload?: unknown
}

export type OrderReplacementDetails = {
  isReplacement: boolean
  orderType: string
  noInvoice: boolean
  excludedFromRevenue: boolean
  replacementForOrderId: string | null
  replacementForOrderNumber: string | null
}

/**
 * Safely parses `orders.rawPayload` whether it arrives as a JSON object or string.
 */
export function parseOrderRawPayload(rawPayload: unknown): Record<string, unknown> | null {
  if (!rawPayload) return null
  if (typeof rawPayload === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawPayload)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  return typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : null
}

/**
 * Extracts normalized replacement / no-invoice / revenue-exclusion metadata from an order.
 */
export function getOrderReplacementDetails(
  order: OrderLikeForFlags | null | undefined
): OrderReplacementDetails {
  const raw = parseOrderRawPayload(order?.rawPayload ?? order?.raw_payload)
  const meta =
    raw?.manualMetadata && typeof raw.manualMetadata === 'object'
      ? (raw.manualMetadata as Record<string, unknown>)
      : null

  const rawType = raw?.orderType ?? meta?.orderType
  const orderType =
    typeof rawType === 'string' && rawType.trim() !== ''
      ? rawType.trim().toLowerCase()
      : 'standard'

  const isReplacement =
    raw?.isReplacement === true ||
    meta?.isReplacement === true ||
    orderType === 'replacement'

  const rawTotal = order?.totalAmount ?? order?.total_amount
  const numericTotal =
    rawTotal !== undefined && rawTotal !== null && String(rawTotal).trim() !== ''
      ? Number(rawTotal)
      : null
  const isZeroOrNegative =
    numericTotal !== null && Number.isFinite(numericTotal) && numericTotal <= 0

  const noInvoice =
    isReplacement ||
    raw?.noInvoice === true ||
    meta?.noInvoice === true ||
    isZeroOrNegative

  const excludedFromRevenue =
    isReplacement ||
    raw?.excludedFromRevenue === true ||
    meta?.excludedFromRevenue === true ||
    isZeroOrNegative

  const replacementForOrderId =
    (typeof raw?.replacementForOrderId === 'string' && raw.replacementForOrderId) ||
    (typeof meta?.replacementForOrderId === 'string' && meta.replacementForOrderId) ||
    null

  const replacementForOrderNumber =
    (typeof raw?.replacementForOrderNumber === 'string' && raw.replacementForOrderNumber) ||
    (typeof meta?.replacementForOrderNumber === 'string' && meta.replacementForOrderNumber) ||
    null

  return {
    isReplacement,
    orderType: isReplacement ? 'replacement' : orderType,
    noInvoice,
    excludedFromRevenue,
    replacementForOrderId,
    replacementForOrderNumber,
  }
}

export function isReplacementOrder(order: OrderLikeForFlags | null | undefined): boolean {
  return getOrderReplacementDetails(order).isReplacement
}

export function isZeroAmountOrder(order: OrderLikeForFlags | null | undefined): boolean {
  const rawTotal = order?.totalAmount ?? order?.total_amount
  if (rawTotal === undefined || rawTotal === null || String(rawTotal).trim() === '') return false
  const n = Number(rawTotal)
  return Number.isFinite(n) && n <= 0
}

/**
 * Returns a human-readable German/English reason why an order must not receive an invoice,
 * or null if normal invoicing rules apply.
 */
export function getOrderNoInvoiceReason(order: OrderLikeForFlags | null | undefined): string | null {
  if (!order) return null

  if (isAmazonSwitzerlandOrder(order)) {
    return 'Für Amazon-Bestellungen in die Schweiz darf keine Rechnung erstellt werden.'
  }

  const details = getOrderReplacementDetails(order)
  if (details.isReplacement) {
    return 'Für Ersatzlieferungen (Replacement Orders) wird keine Rechnung erstellt.'
  }

  const raw = parseOrderRawPayload(order.rawPayload ?? order.raw_payload)
  const meta =
    raw?.manualMetadata && typeof raw.manualMetadata === 'object'
      ? (raw.manualMetadata as Record<string, unknown>)
      : null
  if (raw?.noInvoice === true || meta?.noInvoice === true) {
    return 'Für diese Bestellung wurde die Rechnungserstellung deaktiviert (noInvoice).'
  }

  if (isZeroAmountOrder(order)) {
    return 'Für Bestellungen mit einem Gesamtbetrag von 0,00 EUR wird keine Rechnung erstellt.'
  }

  return null
}

export function isOrderExcludedFromInvoicing(order: OrderLikeForFlags | null | undefined): boolean {
  return getOrderNoInvoiceReason(order) !== null
}

export function isOrderExcludedFromRevenue(order: OrderLikeForFlags | null | undefined): boolean {
  if (!order) return false
  return getOrderReplacementDetails(order).excludedFromRevenue
}

/**
 * Computes the actual net shipping cost paid by the buyer for an eBay Fulfillment API order.
 * eBay's `pricingSummary.deliveryCost` reports the un-discounted shipping sum (e.g. 4 x 9.99 = 39.96)
 * while `pricingSummary.deliveryDiscount` carries the combined-shipping discount as a negative value
 * (e.g. -29.97). Applying the discount yields the true shipping charge (9.99).
 */
export function computeEbayNetDeliveryCost(rawOrder: any): number {
  const ps = rawOrder?.pricingSummary
  if (ps?.deliveryCost?.value !== undefined && ps?.deliveryCost?.value !== null) {
    const grossDelivery = parseFloat(String(ps.deliveryCost.value))
    if (Number.isFinite(grossDelivery)) {
      const rawDiscount = parseFloat(String(ps.deliveryDiscount?.value ?? '0'))
      const validDiscount = Number.isFinite(rawDiscount) ? rawDiscount : 0
      const signedDiscount = validDiscount > 0 ? -validDiscount : validDiscount
      return Math.max(0, Math.round((grossDelivery + signedDiscount) * 100) / 100)
    }
  }

  // Fallback: sum per-line-item shippingCost (already net of line-item shipping discount)
  if (Array.isArray(rawOrder?.lineItems)) {
    const summed = rawOrder.lineItems.reduce((sum: number, li: any) => {
      const sc = parseFloat(String(li?.deliveryCost?.shippingCost?.value ?? '0'))
      return sum + (Number.isFinite(sc) ? sc : 0)
    }, 0)
    return Math.max(0, Math.round(summed * 100) / 100)
  }

  return 0
}

/**
 * Computes an order-level eBay price discount (negative gross amount) when present in
 * `pricingSummary.priceDiscount` and not already reflected via line-level `discountedLineItemCost`.
 */
export function computeEbayOrderLevelDiscount(rawOrder: any): number {
  const lineItems = Array.isArray(rawOrder?.lineItems) ? rawOrder.lineItems : []
  const hasLineLevelDiscount = lineItems.some(
    (li: any) =>
      li?.discountedLineItemCost?.value !== undefined &&
      li?.discountedLineItemCost?.value !== null
  )
  if (hasLineLevelDiscount) return 0

  const rawDiscount = parseFloat(String(rawOrder?.pricingSummary?.priceDiscount?.value ?? '0'))
  if (!Number.isFinite(rawDiscount) || Math.abs(rawDiscount) <= 0.001) return 0
  const signed = rawDiscount > 0 ? -rawDiscount : rawDiscount
  return Math.round(signed * 100) / 100
}

export function computeReconciledEbayOrderItems<
  T extends {
    id: string
    sku: string | null
    quantity: string
    unitPrice: string
    taxRate: string
  }
>(order: {
  marketplace?: string | null
  totalAmount?: string | null
  subtotalAmount?: string | null
  taxAmount?: string | null
  rawPayload?: any
  items?: T[]
}): {
  updates: Array<{
    item: T
    qty: number
    grossUnit: number
    netUnit: number
    taxRate: number
  }>
  rawDeliveryCost: number
  rawOrderDiscount: number
  rawTotal: number
  existingShippingItem?: T
  existingDiscountItem?: T
  shippingTaxRate: number
  shippingNetUnit: number
  discountTaxRate: number
  discountNetUnit: number
  subtotalAmount: number
  taxAmount: number
  currentItemsGross: number
  dominantTaxRate: number
} | null {
  if (order.marketplace !== 'ebay') return null
  const raw = order.rawPayload as any
  if (!raw || !Array.isArray(raw.lineItems) || raw.lineItems.length === 0) return null

  const rawTotal = parseFloat(raw.pricingSummary?.total?.value || order.totalAmount || '0')
  if (!(rawTotal > 0)) return null

  const items = order.items || []
  const currentItemsGross = items.reduce(
    (sum, i) => sum + parseFloat(i.unitPrice) * parseFloat(i.quantity) * (1 + parseFloat(i.taxRate)),
    0
  )

  const hasOrderSubAndTax =
    order.subtotalAmount !== null &&
    order.subtotalAmount !== undefined &&
    order.taxAmount !== null &&
    order.taxAmount !== undefined
  const orderTotalsDiverge =
    hasOrderSubAndTax &&
    Math.abs(parseFloat(order.subtotalAmount!) + parseFloat(order.taxAmount!) - rawTotal) > 0.03

  if (Math.abs(currentItemsGross - rawTotal) <= 0.05 && !orderTotalsDiverge) return null

  const nonAuxiliaryDbItems = items.filter((i) => {
    const upper = (i.sku || '').trim().toUpperCase()
    return upper !== 'SHIPPING' && upper !== 'DISCOUNT'
  })
  const existingShippingItem = items.find((i) => (i.sku || '').trim().toUpperCase() === 'SHIPPING')
  const existingDiscountItem = items.find((i) => (i.sku || '').trim().toUpperCase() === 'DISCOUNT')

  if (nonAuxiliaryDbItems.length !== raw.lineItems.length) return null

  const usedIds = new Set<string>()
  const updates: Array<{
    item: T
    qty: number
    grossUnit: number
    netUnit: number
    taxRate: number
  }> = []

  for (let idx = 0; idx < raw.lineItems.length; idx++) {
    const li = raw.lineItems[idx]
    const rawSku = String(li.sku || li.legacyItemId || '')
    const matched =
      nonAuxiliaryDbItems.find((ci) => !usedIds.has(ci.id) && ci.sku === rawSku) ||
      nonAuxiliaryDbItems.find((ci, i) => !usedIds.has(ci.id) && i === idx)

    if (!matched) return null
    usedIds.add(matched.id)

    const qty = Math.max(1, parseInt(String(li.quantity || '1'), 10))
    if (Math.abs(parseFloat(matched.quantity) - qty) > 0.001) return null

    const lineCost = parseFloat(li.discountedLineItemCost?.value ?? li.lineItemCost?.value ?? '0')
    if (!(lineCost >= 0)) return null

    const grossUnit = lineCost / qty
    const taxRate = Number.isFinite(parseFloat(matched.taxRate)) ? parseFloat(matched.taxRate) : 0.19
    const netUnit = grossUnit / (1 + taxRate)

    updates.push({ item: matched, qty, grossUnit, netUnit, taxRate })
  }

  const rawDeliveryCost = computeEbayNetDeliveryCost(raw)
  const rawOrderDiscount = computeEbayOrderLevelDiscount(raw)
  const expectedGross =
    updates.reduce((sum, u) => sum + u.grossUnit * u.qty, 0) +
    (rawDeliveryCost > 0 ? rawDeliveryCost : 0) +
    (rawOrderDiscount < -0.001 ? rawOrderDiscount : 0)

  if (Math.abs(expectedGross - rawTotal) > 0.05) return null

  // Determine dominant product tax rate by gross value (German VAT Nebenleistung rule)
  const grossByRate = new Map<number, number>()
  for (const u of updates) {
    grossByRate.set(u.taxRate, (grossByRate.get(u.taxRate) || 0) + Math.max(0, u.grossUnit * u.qty))
  }
  let dominantTaxRate = updates[0]?.taxRate ?? 0.19
  let maxRateGross = -1
  for (const [rate, gross] of grossByRate.entries()) {
    if (gross > maxRateGross) {
      maxRateGross = gross
      dominantTaxRate = rate
    }
  }

  const parsedShipTax = existingShippingItem ? parseFloat(existingShippingItem.taxRate) : NaN
  const shippingTaxRate = Number.isFinite(parsedShipTax) ? parsedShipTax : dominantTaxRate
  const shippingNetUnit = rawDeliveryCost > 0 ? rawDeliveryCost / (1 + shippingTaxRate) : 0

  const parsedDiscTax = existingDiscountItem ? parseFloat(existingDiscountItem.taxRate) : NaN
  const discountTaxRate = Number.isFinite(parsedDiscTax) ? parsedDiscTax : dominantTaxRate
  const discountNetUnit = rawOrderDiscount < -0.001 ? rawOrderDiscount / (1 + discountTaxRate) : 0

  const taxableLines = updates.map((u) => ({
    quantity: u.qty,
    unitPrice: parseFloat(u.netUnit.toFixed(4)),
    taxRate: u.taxRate,
  }))
  if (rawDeliveryCost > 0) {
    taxableLines.push({
      quantity: 1,
      unitPrice: parseFloat(shippingNetUnit.toFixed(4)),
      taxRate: shippingTaxRate,
    })
  }
  if (rawOrderDiscount < -0.001) {
    taxableLines.push({
      quantity: 1,
      unitPrice: parseFloat(discountNetUnit.toFixed(4)),
      taxRate: discountTaxRate,
    })
  }

  const anchored = calculateGrossAnchoredTotals(taxableLines, {
    targetGrossTotal: rawTotal,
  })

  return {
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
    subtotalAmount: anchored.subtotalAmount,
    taxAmount: anchored.taxAmount,
    currentItemsGross,
    dominantTaxRate,
  }
}
