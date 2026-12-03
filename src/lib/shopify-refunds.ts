import { calculateGrossAnchoredTotals, type GrossAnchoredTotals } from './invoice-totals'
import { extractPositiveShopifyTaxRate, isAuxiliaryOrderItemSku } from './shopify-orders'

export interface CreditNoteLineItem {
  sku: string
  title: string
  quantity: number
  /** Net unit price (stored with 4-decimal precision in DB) */
  unitPrice: number
  /** Tax rate as decimal (e.g. 0.19, 0.07, 0) */
  taxRate: number
  description: string
  /** Authoritative gross line total (unitPrice * (1 + taxRate) * quantity) */
  grossTotal: number
}

export interface BuiltShopifyCreditNote {
  items: CreditNoteLineItem[]
  totals: GrossAnchoredTotals
  shopifyRefundTotal: number
  lineItemsGross: number
  shippingRefundGross: number
  manualAdjustmentGross: number
  refundedProductQuantities: Array<{ sku: string; title: string; quantity: number }>
}

export interface OrderItemRateLike {
  sku?: string | null
  title?: string | null
  quantity: string | number
  unitPrice: string | number
  taxRate: string | number
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

function toNumber(val: unknown, fallback = 0): number {
  if (val === null || val === undefined || val === '') return fallback
  const n = typeof val === 'number' ? val : parseFloat(String(val))
  return Number.isFinite(n) ? n : fallback
}

function getDominantRate(
  weightedItems: Array<{ gross: number; taxRate: number }>,
  fallbackRate: number
): number {
  const grossByRate = new Map<number, number>()
  for (const item of weightedItems) {
    const rate = Math.round(item.taxRate * 10000) / 10000
    grossByRate.set(rate, (grossByRate.get(rate) || 0) + Math.abs(item.gross))
  }
  let dominant = fallbackRate
  let maxGross = -1
  for (const [rate, gross] of grossByRate.entries()) {
    if (gross > maxGross) {
      maxGross = gross
      dominant = rate
    }
  }
  return dominant
}

/**
 * Splits a gross adjustment amount proportionally across VAT rates based on
 * the gross amounts of reference items (e.g., refunded items or order items).
 * Ensures the allocated chunks sum to `amount` to the exact cent.
 */
function allocateAmountByVatRate(
  amount: number,
  referenceItems: Array<{ gross: number; taxRate: number }>,
  fallbackRate: number
): Array<{ taxRate: number; grossAmount: number }> {
  const roundedTotal = round2(amount)
  if (Math.abs(roundedTotal) < 0.005) return []

  const grossByRate = new Map<number, number>()
  let totalAbsRef = 0
  for (const ref of referenceItems) {
    const rate = Math.round(ref.taxRate * 10000) / 10000
    const absGross = Math.abs(ref.gross)
    if (absGross > 0) {
      grossByRate.set(rate, (grossByRate.get(rate) || 0) + absGross)
      totalAbsRef += absGross
    }
  }

  if (grossByRate.size <= 1 || totalAbsRef <= 0) {
    const singleRate =
      grossByRate.size === 1
        ? Array.from(grossByRate.keys())[0]
        : Math.round(fallbackRate * 10000) / 10000
    return [{ taxRate: singleRate, grossAmount: roundedTotal }]
  }

  const entries = Array.from(grossByRate.entries()).sort((a, b) => b[1] - a[1])
  const result: Array<{ taxRate: number; grossAmount: number }> = []
  let allocated = 0

  for (let i = 0; i < entries.length; i++) {
    const [rate, refGross] = entries[i]
    const chunk =
      i === entries.length - 1
        ? round2(roundedTotal - allocated)
        : round2(roundedTotal * (refGross / totalAbsRef))
    allocated = round2(allocated + chunk)
    if (Math.abs(chunk) >= 0.005) {
      result.push({ taxRate: rate, grossAmount: chunk })
    }
  }

  return result
}

function resolveLineItemTaxRate(
  li: any,
  sku: string,
  title: string,
  orderItems: OrderItemRateLike[],
  taxContext: {
    defaultVatRate: number
    isThirdCountry: boolean
    productTaxRatesBySku?: Record<string, number>
  }
): number {
  if (taxContext.isThirdCountry) return 0.0

  const skuLower = sku.trim().toLowerCase()
  const titleLower = title.trim().toLowerCase()

  const productOrderItems = orderItems.filter((oi) => !isAuxiliaryOrderItemSku(oi.sku))
  const matchedDbItem =
    productOrderItems.find((oi) => (oi.sku || '').trim().toLowerCase() === skuLower) ||
    productOrderItems.find((oi) => (oi.title || '').trim().toLowerCase() === titleLower)

  if (matchedDbItem) {
    const dbRate = toNumber(matchedDbItem.taxRate, NaN)
    if (Number.isFinite(dbRate) && dbRate >= 0) {
      return dbRate
    }
  }

  const platformRate = extractPositiveShopifyTaxRate(li?.tax_lines)
  if (platformRate !== undefined) return platformRate

  if (taxContext.productTaxRatesBySku && taxContext.productTaxRatesBySku[sku] !== undefined) {
    return taxContext.productTaxRatesBySku[sku]
  }

  return taxContext.defaultVatRate
}

/**
 * Generates credit note (Gutschrift) line items and gross-anchored VAT totals
 * directly from an authoritative Shopify Refund object + Shopify Order payload.
 *
 * Includes:
 * - Refunded line items at their discounted price (automatic discounts + codes allocated per line)
 * - Refunded shipping (`shipping_refund` adjustments or `refund_shipping_lines`)
 * - Any manual adjustment (distinguishing real adjustments from Shopify's pending-refund placeholders)
 * - Exact USt split per VAT rate anchored to the Shopify refund transaction total to the cent
 */
export function buildCreditNoteFromShopifyRefund(params: {
  shopifyRefund: any
  shopifyOrder: any
  orderItems: OrderItemRateLike[]
  taxContext: {
    defaultVatRate: number
    isThirdCountry: boolean
    productTaxRatesBySku?: Record<string, number>
  }
}): BuiltShopifyCreditNote {
  const { shopifyRefund, shopifyOrder, orderItems, taxContext } = params
  const taxesIncluded = shopifyOrder?.taxes_included !== false

  const creditNoteItems: CreditNoteLineItem[] = []
  const refundedProductQuantities: Array<{ sku: string; title: string; quantity: number }> = []
  const productRatesForRef: Array<{ gross: number; taxRate: number }> = []

  // 1. Refunded line items at their discounted price
  let lineItemsGross = 0
  const refundLineItems = Array.isArray(shopifyRefund?.refund_line_items)
    ? shopifyRefund.refund_line_items
    : []

  for (const rli of refundLineItems) {
    const qty = Number(rli?.quantity || 0)
    if (!Number.isFinite(qty) || qty <= 0) continue

    const li =
      rli.line_item ||
      (Array.isArray(shopifyOrder?.line_items)
        ? shopifyOrder.line_items.find((x: any) => String(x.id) === String(rli.line_item_id))
        : undefined)

    const sku =
      li?.sku && String(li.sku).trim().length > 0
        ? String(li.sku).trim()
        : li?.variant_id
          ? String(li.variant_id)
          : String(rli.line_item_id || 'UNKNOWN')
    const title = li?.title || li?.name || 'Shopify Artikel'
    const taxRate = resolveLineItemTaxRate(li, sku, title, orderItems, taxContext)

    // Shopify's refund_line_item.subtotal is already discounted (automatic + code allocations deducted).
    // When taxes_included is true, subtotal is tax-inclusive gross; when false, gross = subtotal + total_tax.
    const rawSubtotal = rli?.subtotal_set?.shop_money?.amount ?? rli?.subtotal
    const rawTotalTax = rli?.total_tax_set?.shop_money?.amount ?? rli?.total_tax
    let lineGross: number

    if (rawSubtotal !== undefined && rawSubtotal !== null && rawSubtotal !== '') {
      const sub = toNumber(rawSubtotal, 0)
      const rliTax = toNumber(rawTotalTax, 0)
      lineGross = taxesIncluded ? round2(sub) : round2(sub + rliTax)
    } else {
      // Fallback: derive discounted line gross from the order line item
      const liQty = Math.max(1, Number(li?.quantity || 1))
      const rawPrice = toNumber(li?.price, 0)
      const allocSum = Array.isArray(li?.discount_allocations)
        ? li.discount_allocations.reduce(
            (s: number, a: any) => s + toNumber(a?.amount_set?.shop_money?.amount ?? a?.amount, 0),
            0
          )
        : 0
      const lineDisc = allocSum > 0 ? allocSum : toNumber(li?.total_discount, 0)
      const liTax = !taxesIncluded && Array.isArray(li?.tax_lines)
        ? li.tax_lines.reduce((s: number, tl: any) => s + toNumber(tl?.price, 0), 0)
        : 0
      lineGross = round2(((rawPrice * liQty - lineDisc + liTax) / liQty) * qty)
    }

    const grossUnit = lineGross / qty
    const netUnit = Number((grossUnit / (1 + taxRate)).toFixed(4))

    lineItemsGross = round2(lineItemsGross + lineGross)
    productRatesForRef.push({ gross: lineGross, taxRate })
    refundedProductQuantities.push({ sku, title, quantity: qty })

    creditNoteItems.push({
      sku,
      title,
      quantity: qty,
      unitPrice: netUnit,
      taxRate,
      description: title,
      grossTotal: lineGross,
    })
  }

  // Build reference items for shipping & fallback rate resolution
  const dbOrderItemRefs = orderItems
    .filter((oi) => !isAuxiliaryOrderItemSku(oi.sku))
    .map((oi) => {
      const q = toNumber(oi.quantity, 1)
      const net = toNumber(oi.unitPrice, 0)
      const r = toNumber(oi.taxRate, taxContext.defaultVatRate)
      return { gross: net * (1 + r) * q, taxRate: r }
    })

  const activeRefs = productRatesForRef.length > 0 ? productRatesForRef : dbOrderItemRefs
  const dominantRate = taxContext.isThirdCountry
    ? 0.0
    : getDominantRate(activeRefs, taxContext.defaultVatRate)

  // 2. Refunded shipping
  let shippingRefundGross = 0
  const adjustments = Array.isArray(shopifyRefund?.order_adjustments)
    ? shopifyRefund.order_adjustments
    : []
  const shippingAdjustments = adjustments.filter((a: any) => a?.kind === 'shipping_refund')

  for (const adj of shippingAdjustments) {
    const amt = toNumber(adj?.amount_set?.shop_money?.amount ?? adj?.amount, 0)
    const taxAmt = toNumber(adj?.tax_amount_set?.shop_money?.amount ?? adj?.tax_amount, 0)
    // Shopify stores shipping_refund adjustments as negative values when refunding the customer
    shippingRefundGross = round2(shippingRefundGross - (amt + taxAmt))
  }

  if (shippingAdjustments.length === 0 && Array.isArray(shopifyRefund?.refund_shipping_lines)) {
    for (const rsl of shopifyRefund.refund_shipping_lines) {
      const sub = toNumber(rsl?.subtotal_amount_set?.shop_money?.amount, 0)
      const tax = toNumber(rsl?.tax_amount_set?.shop_money?.amount, 0)
      shippingRefundGross = round2(shippingRefundGross + sub + tax)
    }
  }

  const dbShippingItem = orderItems.find(
    (oi) => (oi.sku || '').trim().toUpperCase() === 'SHIPPING'
  )
  const shippingTaxRate = taxContext.isThirdCountry
    ? 0.0
    : dbShippingItem && Number.isFinite(toNumber(dbShippingItem.taxRate, NaN))
      ? toNumber(dbShippingItem.taxRate, dominantRate)
      : dominantRate

  if (Math.abs(shippingRefundGross) >= 0.005) {
    const rawShippingTitle = shopifyOrder?.shipping_lines?.[0]?.title
    const shippingTitle = rawShippingTitle
      ? `Versandkosten (${rawShippingTitle})`
      : 'Versandkosten'
    const shippingNet = Number((shippingRefundGross / (1 + shippingTaxRate)).toFixed(4))

    creditNoteItems.push({
      sku: 'SHIPPING',
      title: shippingTitle,
      quantity: 1,
      unitPrice: shippingNet,
      taxRate: shippingTaxRate,
      description: shippingTitle,
      grossTotal: shippingRefundGross,
    })
  }

  // 3. Authoritative Shopify refund total from transactions
  const validTransactions = (Array.isArray(shopifyRefund?.transactions) ? shopifyRefund.transactions : []).filter(
    (t: any) =>
      t?.kind === 'refund' &&
      t?.status !== 'failure' &&
      t?.status !== 'error' &&
      t?.status !== 'void'
  )

  const txTotal = round2(
    validTransactions.reduce(
      (sum: number, t: any) => sum + toNumber(t?.amount_set?.shop_money?.amount ?? t?.amount, 0),
      0
    )
  )

  // Non-shipping adjustments (excluding synthetic Shopify pending-refund discrepancy placeholders)
  const otherAdjustments = adjustments.filter((a: any) => a?.kind !== 'shipping_refund')
  const explicitManualAdjustments = otherAdjustments.filter((a: any) => {
    const reason = String(a?.reason || '').trim()
    return (
      a?.kind !== 'refund_discrepancy' ||
      (reason !== 'Refund discrepancy' && reason !== 'Pending refund discrepancy')
    )
  })

  const lineAndShippingGross = round2(lineItemsGross + shippingRefundGross)
  let shopifyRefundTotal: number
  let manualAdjustmentGross = 0

  if (validTransactions.length > 0 && txTotal > 0) {
    shopifyRefundTotal = txTotal
    manualAdjustmentGross = round2(txTotal - lineAndShippingGross)
  } else {
    // Fallback when no gateway transaction exists (e.g. unpaid / manual / gift-card refund)
    const explicitAdjSum = explicitManualAdjustments.reduce((sum: number, a: any) => {
      const amt = toNumber(a?.amount_set?.shop_money?.amount ?? a?.amount, 0)
      const taxAmt = toNumber(a?.tax_amount_set?.shop_money?.amount ?? a?.tax_amount, 0)
      return round2(sum - (amt + taxAmt))
    }, 0)
    manualAdjustmentGross = explicitAdjSum
    shopifyRefundTotal = round2(lineAndShippingGross + manualAdjustmentGross)
  }

  // Emit manual adjustment line(s) whenever adjustment exceeds cent-rounding noise
  // OR when an explicit non-generic adjustment reason exists.
  const isRoundingOnlyDelta =
    Math.abs(manualAdjustmentGross) <= 0.05 && explicitManualAdjustments.length === 0

  if (Math.abs(manualAdjustmentGross) >= 0.005 && !isRoundingOnlyDelta) {
    const customReason = explicitManualAdjustments
      .map((a: any) => String(a?.reason || '').trim())
      .filter(Boolean)
      .join(', ')
    const adjTitle = customReason
      ? `Manuelle Anpassung (${customReason})`
      : 'Manuelle Erstattungsanpassung'

    const adjustmentRefs = [
      ...productRatesForRef,
      ...(Math.abs(shippingRefundGross) >= 0.005
        ? [{ gross: shippingRefundGross, taxRate: shippingTaxRate }]
        : []),
    ]
    const rateAllocations = allocateAmountByVatRate(
      manualAdjustmentGross,
      adjustmentRefs.length > 0 ? adjustmentRefs : dbOrderItemRefs,
      dominantRate
    )

    for (const alloc of rateAllocations) {
      const adjNet = Number((alloc.grossAmount / (1 + alloc.taxRate)).toFixed(4))
      creditNoteItems.push({
        sku: 'ADJUSTMENT',
        title: adjTitle,
        quantity: 1,
        unitPrice: adjNet,
        taxRate: alloc.taxRate,
        description: adjTitle,
        grossTotal: alloc.grossAmount,
      })
    }
  } else {
    manualAdjustmentGross = 0
  }

  // 4. Gross-anchored totals with exact USt split per rate, anchored to Shopify refund total to the cent
  const totals = calculateGrossAnchoredTotals(creditNoteItems, {
    targetGrossTotal: shopifyRefundTotal,
    reconcileTolerance: 0.10,
  })

  return {
    items: creditNoteItems,
    totals,
    shopifyRefundTotal: totals.totalAmount,
    lineItemsGross,
    shippingRefundGross,
    manualAdjustmentGross,
    refundedProductQuantities,
  }
}

/**
 * Fallback builder for Shopify orders when no Shopify Refund payload is returned
 * (e.g., offline / unconfigured integration). Ensures automatic + code discounts
 * are still allocated per line item and shipping/adjustments use gross-anchored VAT math.
 */
export function buildDiscountedShopifyFallbackCreditNote(params: {
  itemsToRefund: Array<{ sku: string; quantity: number; title?: string }>
  shopifyOrder: any
  orderItems: OrderItemRateLike[]
  taxContext: {
    defaultVatRate: number
    isThirdCountry: boolean
    productTaxRatesBySku?: Record<string, number>
  }
}): { items: CreditNoteLineItem[]; totals: GrossAnchoredTotals } {
  const { itemsToRefund, shopifyOrder, orderItems, taxContext } = params
  const taxesIncluded = shopifyOrder?.taxes_included !== false
  const rawLineItems: any[] = Array.isArray(shopifyOrder?.line_items) ? shopifyOrder.line_items : []

  const creditNoteItems: CreditNoteLineItem[] = []

  // Total discounted order product gross + total order discount for proportional fallback if needed
  const nonAuxOrderItems = orderItems.filter((oi) => !isAuxiliaryOrderItemSku(oi.sku))
  const totalOrderDiscountGross = orderItems
    .filter((oi) => (oi.sku || '').trim().toUpperCase() === 'DISCOUNT')
    .reduce((sum, d) => {
      const rate = toNumber(d.taxRate, taxContext.defaultVatRate)
      return sum + toNumber(d.unitPrice, 0) * (1 + rate) * toNumber(d.quantity, 1)
    }, 0)
  const totalUndiscountedProductGross = nonAuxOrderItems.reduce((sum, oi) => {
    const rate = toNumber(oi.taxRate, taxContext.defaultVatRate)
    return sum + toNumber(oi.unitPrice, 0) * (1 + rate) * toNumber(oi.quantity, 1)
  }, 0)

  for (const refundItem of itemsToRefund) {
    if (refundItem.quantity <= 0) continue
    const upperSku = (refundItem.sku || '').trim().toUpperCase()

    if (upperSku === 'DISCOUNT') continue

    if (upperSku === 'SHIPPING') {
      const dbShip = orderItems.find((oi) => (oi.sku || '').trim().toUpperCase() === 'SHIPPING')
      if (!dbShip) continue
      const rate = taxContext.isThirdCountry ? 0.0 : toNumber(dbShip.taxRate, taxContext.defaultVatRate)
      const gross = round2(toNumber(dbShip.unitPrice, 0) * (1 + rate) * refundItem.quantity)
      const netUnit = Number((gross / refundItem.quantity / (1 + rate)).toFixed(4))
      creditNoteItems.push({
        sku: 'SHIPPING',
        title: dbShip.title || 'Versandkosten',
        quantity: refundItem.quantity,
        unitPrice: netUnit,
        taxRate: rate,
        description: dbShip.title || 'Versandkosten',
        grossTotal: gross,
      })
      continue
    }

    const skuLower = refundItem.sku.trim().toLowerCase()
    const matchedRawLi = rawLineItems.find((li) => {
      const liSku = (li?.sku || '').trim().toLowerCase()
      const liVar = li?.variant_id ? String(li.variant_id) : ''
      return liSku === skuLower || liVar === refundItem.sku.trim()
    })
    const matchedDb = nonAuxOrderItems.find(
      (oi) => (oi.sku || '').trim().toLowerCase() === skuLower
    )

    if (!matchedRawLi && !matchedDb) continue

    const title = matchedDb?.title || matchedRawLi?.title || refundItem.title || 'Shopify Artikel'
    const taxRate = resolveLineItemTaxRate(matchedRawLi, refundItem.sku, title, orderItems, taxContext)

    let lineGross: number
    if (matchedRawLi) {
      const liQty = Math.max(1, Number(matchedRawLi.quantity || 1))
      const rawPrice = toNumber(matchedRawLi.price, 0)
      const allocSum = Array.isArray(matchedRawLi.discount_allocations)
        ? matchedRawLi.discount_allocations.reduce(
            (s: number, a: any) => s + toNumber(a?.amount, 0),
            0
          )
        : 0
      const lineDisc = allocSum > 0 ? allocSum : toNumber(matchedRawLi.total_discount, 0)
      const liTax = !taxesIncluded && Array.isArray(matchedRawLi.tax_lines)
        ? matchedRawLi.tax_lines.reduce((s: number, tl: any) => s + toNumber(tl?.price, 0), 0)
        : 0
      lineGross = round2(((rawPrice * liQty - lineDisc + liTax) / liQty) * refundItem.quantity)
    } else {
      const dbRate = toNumber(matchedDb!.taxRate, taxContext.defaultVatRate)
      const undiscountedLineGross =
        toNumber(matchedDb!.unitPrice, 0) * (1 + dbRate) * refundItem.quantity
      const proportionalDiscount =
        totalUndiscountedProductGross > 0 && totalOrderDiscountGross < 0
          ? totalOrderDiscountGross * (undiscountedLineGross / totalUndiscountedProductGross)
          : 0
      lineGross = round2(undiscountedLineGross + proportionalDiscount)
    }

    const netUnit = Number((lineGross / refundItem.quantity / (1 + taxRate)).toFixed(4))
    creditNoteItems.push({
      sku: matchedDb?.sku || matchedRawLi?.sku || refundItem.sku,
      title,
      quantity: refundItem.quantity,
      unitPrice: netUnit,
      taxRate,
      description: title,
      grossTotal: lineGross,
    })
  }

  const targetGross = round2(creditNoteItems.reduce((s, i) => s + i.grossTotal, 0))
  const totals = calculateGrossAnchoredTotals(creditNoteItems, {
    targetGrossTotal: targetGross,
    reconcileTolerance: 0.10,
  })

  return { items: creditNoteItems, totals }
}
