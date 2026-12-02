// ============================================================================
// SHOPIFY ORDER PRICING & RECONCILIATION UTILITIES
// Single source of truth for normalizing Shopify line items, automatic + code
// discounts, shipping lines, tax-excluded pricing, and tax-rate safeguards
// (including shops where Shopify records 0.00 / empty tax lines).
// ============================================================================

export interface ShopifyExtractedItem {
  sku: string
  title: string
  quantity: number
  /** Gross unit price (including VAT). Negative for DISCOUNT lines. */
  unitPrice: number
  /**
   * Authoritative Shopify tax rate (> 0) if reported by Shopify, otherwise undefined.
   * Deliberately omits 0% / missing Shopify tax lines so shops with unconfigured
   * Shopify taxes (e.g. tinyloaders.de) or taxable=false items fall back to the
   * merchant's catalog / VAT settings (e.g. 19% DE USt or 0% third-country).
   */
  taxRate?: number
  /** Product line indices or discount metadata used internally for exact per-rate allocation */
  _kind: 'product' | 'discount' | 'shipping'
  _appIndex?: number
  _sourceProductIndex?: number
}

export interface ReconciledShopifyItem {
  sku: string
  title: string
  quantity: number
  grossUnit: number
  netUnit: number
  taxRate: number
}

export interface ReconciledShopifyOrderResult {
  items: ReconciledShopifyItem[]
  subtotalAmount: number
  taxAmount: number
  totalAmount: number
  rawTotal: number
  currentItemsGross: number
  dominantTaxRate: number
}

export function isAuxiliaryOrderItemSku(sku?: string | null): boolean {
  const upper = (sku || '').trim().toUpperCase()
  return upper === 'SHIPPING' || upper === 'DISCOUNT'
}

/**
 * Extracts a positive (> 0) Shopify tax rate from a Shopify tax_lines array.
 * Returns undefined when tax_lines is empty or rate is 0/invalid, preventing
 * shops that record 0.00 tax in Shopify (e.g. tinyloaders.de) from silently
 * producing 0% VAT invoices on taxable orders.
 */
export function extractPositiveShopifyTaxRate(taxLines?: any[] | null): number | undefined {
  if (!Array.isArray(taxLines) || taxLines.length === 0) return undefined
  for (const tl of taxLines) {
    const rate = Number(tl?.rate)
    if (Number.isFinite(rate) && rate > 0) {
      return rate
    }
  }
  return undefined
}

function getAllDiscountLabels(rawOrder: any): string {
  const labels: string[] = []
  const seen = new Set<string>()
  const addLabel = (val: unknown) => {
    if (typeof val !== 'string') return
    const trimmed = val.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      labels.push(trimmed)
    }
  }

  for (const da of rawOrder?.discount_applications || []) {
    addLabel(da?.code || da?.title)
  }
  for (const dc of rawOrder?.discount_codes || []) {
    addLabel(dc?.code)
  }

  return labels.join(', ')
}

function getDiscountApplicationLabel(rawOrder: any, appIndex?: number): string {
  const apps = Array.isArray(rawOrder?.discount_applications) ? rawOrder.discount_applications : []
  if (appIndex !== undefined && appIndex >= 0 && appIndex < apps.length) {
    const app = apps[appIndex]
    const label = (app?.code || app?.title || '').toString().trim()
    if (label) return label
  }
  return getAllDiscountLabels(rawOrder)
}

/**
 * Extracts normalized gross items (products, per-application discounts, shipping)
 * from a raw Shopify order payload.
 *
 * Optionally accepts a `resolveProductTaxRate` callback so callers with DB access
 * (invoice reconciliation, backfill) can attach the exact resolved tax rate per
 * product line to its discount allocations before grouping.
 */
export function extractShopifyOrderItems(
  rawOrder: any,
  resolveProductTaxRate?: (info: {
    index: number
    sku: string
    title: string
    platformTaxRate?: number
  }) => number | undefined
): ShopifyExtractedItem[] {
  if (!rawOrder || !Array.isArray(rawOrder.line_items)) return []

  const taxesIncluded = rawOrder.taxes_included !== false
  const items: ShopifyExtractedItem[] = []

  // Group discounts by (discount_application_index, resolved tax rate)
  // so automatic discounts (e.g. "2 Stück") and codes (e.g. "BLACKFRIDAY20")
  // each appear as clear, separate discount lines with the right VAT rate.
  const discountBuckets = new Map<
    string,
    { appIndex?: number; rate?: number; amount: number }
  >()

  let totalRawLineDiscount = 0

  rawOrder.line_items.forEach((li: any, idx: number) => {
    const quantity = Number(li.quantity || 1)
    const rawPrice = parseFloat(li.price || '0')
    const liTaxLines = Array.isArray(li.tax_lines) ? li.tax_lines : []
    const lineTax = liTaxLines.reduce((sum: number, tl: any) => sum + parseFloat(tl?.price || '0'), 0)
    const platformTaxRate = extractPositiveShopifyTaxRate(liTaxLines)

    const resolvedSku =
      li.sku && String(li.sku).trim().length > 0
        ? String(li.sku).trim()
        : li.variant_id
          ? String(li.variant_id)
          : String(li.id)

    const title = li.title || 'Shopify Item'
    const effectiveRate = resolveProductTaxRate
      ? resolveProductTaxRate({ index: idx, sku: resolvedSku, title, platformTaxRate })
      : platformTaxRate

    // Collect line-item discount allocations (covers BOTH automatic discounts and discount codes)
    const allocations: Array<{ amount: number; appIndex?: number }> = []
    if (Array.isArray(li.discount_allocations) && li.discount_allocations.length > 0) {
      for (const da of li.discount_allocations) {
        const amt = parseFloat(da?.amount || '0')
        if (amt > 0) {
          allocations.push({
            amount: amt,
            appIndex: typeof da.discount_application_index === 'number' ? da.discount_application_index : undefined,
          })
        }
      }
    }

    const allocSum = allocations.reduce((sum, a) => sum + a.amount, 0)
    const fallbackTotalDiscount = parseFloat(li.total_discount || '0')
    if (allocSum <= 0 && fallbackTotalDiscount > 0) {
      allocations.push({ amount: fallbackTotalDiscount, appIndex: undefined })
    }

    const rawLineDiscount = allocations.reduce((sum, a) => sum + a.amount, 0)
    totalRawLineDiscount += rawLineDiscount

    // Compute gross unit price and gross discount amounts
    let unitGross = rawPrice
    let grossAllocations = allocations

    if (!taxesIncluded && lineTax > 0 && quantity > 0) {
      // Shopify prices and discount_allocations are net (pre-tax) and lineTax is computed on (rawPrice * qty - rawLineDiscount).
      const postDiscountGross = rawPrice * quantity - rawLineDiscount + lineTax
      if (rawLineDiscount <= 0.0001) {
        unitGross = rawPrice + lineTax / quantity
      } else {
        const taxMultiplier = 1 + (platformTaxRate ?? effectiveRate ?? 0)
        unitGross = rawPrice * taxMultiplier
        const totalGrossDiscount = unitGross * quantity - postDiscountGross
        grossAllocations = allocations.map((a) => ({
          appIndex: a.appIndex,
          amount: rawLineDiscount > 0 ? totalGrossDiscount * (a.amount / rawLineDiscount) : 0,
        }))
      }
    }

    items.push({
      sku: resolvedSku,
      title,
      quantity,
      unitPrice: unitGross,
      taxRate: effectiveRate,
      _kind: 'product',
      _sourceProductIndex: idx,
    })

    for (const alloc of grossAllocations) {
      if (alloc.amount <= 0.0001) continue
      const appKey = alloc.appIndex !== undefined ? String(alloc.appIndex) : 'fallback'
      const rateKey = effectiveRate !== undefined ? effectiveRate.toFixed(4) : 'default'
      const bucketKey = `${appKey}::${rateKey}`
      const prev = discountBuckets.get(bucketKey)
      discountBuckets.set(bucketKey, {
        appIndex: alloc.appIndex,
        rate: effectiveRate,
        amount: (prev?.amount || 0) + alloc.amount,
      })
    }
  })

  // Emit per-application discount line item(s)
  for (const bucket of discountBuckets.values()) {
    if (bucket.amount > 0.004) {
      const label = getDiscountApplicationLabel(rawOrder, bucket.appIndex)
      items.push({
        sku: 'DISCOUNT',
        title: label ? `Rabatt (${label})` : 'Rabatt',
        quantity: 1,
        unitPrice: -Math.round(bucket.amount * 100) / 100,
        taxRate: bucket.rate,
        _kind: 'discount',
        _appIndex: bucket.appIndex,
      })
    }
  }

  // Emit shipping line item(s) when charged (uses discounted_price so free shipping = 0)
  let shippingDiscountTotal = 0
  for (const sl of rawOrder.shipping_lines || []) {
    if (sl?.is_removed) continue
    const rawShipPrice = parseFloat(sl.price || '0')
    const discountedShipPrice = parseFloat(sl.discounted_price ?? sl.price ?? '0')
    if (rawShipPrice > discountedShipPrice) {
      shippingDiscountTotal += rawShipPrice - discountedShipPrice
    }
    const slTaxLines = Array.isArray(sl.tax_lines) ? sl.tax_lines : []
    const shipTax = slTaxLines.reduce((sum: number, tl: any) => sum + parseFloat(tl?.price || '0'), 0)
    const slTaxRate = extractPositiveShopifyTaxRate(slTaxLines)

    let shipGross = discountedShipPrice
    if (!taxesIncluded && shipTax > 0) {
      shipGross = discountedShipPrice + shipTax
    }

    if (shipGross > 0.004) {
      items.push({
        sku: 'SHIPPING',
        title: sl.title ? `Versandkosten (${sl.title})` : 'Versandkosten',
        quantity: 1,
        unitPrice: Math.round(shipGross * 100) / 100,
        taxRate: slTaxRate,
        _kind: 'shipping',
      })
    }
  }

  // Fallback: order-level total_discounts not already reflected in line_items or shipping
  const orderTotalDiscounts = parseFloat(rawOrder.total_discounts || '0')
  const remainingOrderDiscount = orderTotalDiscounts - totalRawLineDiscount - shippingDiscountTotal
  if (remainingOrderDiscount > 0.005) {
    const rawTotal = parseFloat(rawOrder.total_price || '0')
    const currentGrossSum = items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)
    // Only add fallback discount if it actually brings gross closer to total_price
    if (!(rawTotal > 0) || Math.abs(currentGrossSum - remainingOrderDiscount - rawTotal) < Math.abs(currentGrossSum - rawTotal)) {
      const label = getAllDiscountLabels(rawOrder)
      items.push({
        sku: 'DISCOUNT',
        title: label ? `Rabatt (${label})` : 'Rabatt',
        quantity: 1,
        unitPrice: -Math.round(remainingOrderDiscount * 100) / 100,
        taxRate: undefined,
        _kind: 'discount',
      })
    }
  }

  return items
}

/**
 * Pure helper to detect and reconcile stale/incomplete Shopify order items
 * (e.g. missing discounts, missing shipping, or double-divided tax-excluded items)
 * against rawPayload.
 *
 * Returns null if the order already matches rawPayload.total_price within 0.02
 * and has no missing shipping/discount adjustments, or if rawPayload cannot be
 * mathematically reconciled to total_price within 0.05.
 */
export function computeReconciledShopifyOrderItems<
  T extends {
    id?: string
    sku: string | null
    title?: string | null
    quantity: string
    unitPrice: string
    taxRate: string
  }
>(
  order: {
    marketplace?: string | null
    totalAmount?: string | null
    subtotalAmount?: string | null
    taxAmount?: string | null
    rawPayload?: any
    items?: T[]
  },
  options?: {
    defaultVatRate?: number
    isThirdCountry?: boolean
    isOssCountry?: boolean
    effectiveTaxRateSource?: 'platform' | 'product'
    productTaxRatesBySku?: Record<string, number>
    normalizeSku?: (sku: string) => string[]
    force?: boolean
  }
): ReconciledShopifyOrderResult | null {
  if (order.marketplace !== 'shopify') return null
  const raw = order.rawPayload as any
  if (!raw || !Array.isArray(raw.line_items) || raw.line_items.length === 0) return null

  const rawTotal = parseFloat(raw.total_price ?? order.totalAmount ?? '0')
  if (!Number.isFinite(rawTotal) || rawTotal < 0) return null

  const dbItems = order.items || []
  const currentItemsGross = dbItems.reduce(
    (sum, i) => sum + parseFloat(i.unitPrice) * parseFloat(i.quantity) * (1 + parseFloat(i.taxRate)),
    0
  )

  const hasOrderSubAndTax =
    order.subtotalAmount !== null &&
    order.subtotalAmount !== undefined &&
    order.taxAmount !== null &&
    order.taxAmount !== undefined
  const currentOrderSubtotal = hasOrderSubAndTax ? parseFloat(order.subtotalAmount!) : 0
  const currentOrderTax = hasOrderSubAndTax ? parseFloat(order.taxAmount!) : 0
  const orderTotalsDiverge =
    hasOrderSubAndTax && Math.abs(currentOrderSubtotal + currentOrderTax - rawTotal) > 0.03

  const itemsGrossDiverge = Math.abs(currentItemsGross - rawTotal) > 0.02

  if (!options?.force && !itemsGrossDiverge && !orderTotalsDiverge) {
    return null
  }

  const defaultVatRate = options?.defaultVatRate ?? 0.19
  const isThirdCountry = options?.isThirdCountry ?? false
  const isOssCountry = options?.isOssCountry ?? false
  const effectiveTaxRateSource = options?.effectiveTaxRateSource ?? 'platform'
  const productTaxRatesBySku = options?.productTaxRatesBySku ?? {}
  const normalizeSku = options?.normalizeSku ?? ((s: string) => [s.trim()])

  const existingProductDbItems = dbItems.filter((i) => !isAuxiliaryOrderItemSku(i.sku))

  const resolveProductRate = (info: {
    index: number
    sku: string
    title: string
    platformTaxRate?: number
  }): number => {
    if (isThirdCountry) return 0.0

    // Look up catalog product tax rate if provided
    let catalogRate: number | undefined
    for (const candidate of normalizeSku(info.sku)) {
      if (productTaxRatesBySku[candidate] !== undefined) {
        catalogRate = productTaxRatesBySku[candidate]
        break
      }
    }

    // Look up existing DB item's tax rate as fallback (already resolved at import time)
    const matchedDb =
      existingProductDbItems.find((ci) => (ci.sku || '').trim() === info.sku) ||
      existingProductDbItems[info.index]
    const parsedDbRate = matchedDb ? parseFloat(matchedDb.taxRate) : NaN
    const existingDbRate = Number.isFinite(parsedDbRate) && parsedDbRate > 0 ? parsedDbRate : undefined

    const platformRate = info.platformTaxRate

    if (effectiveTaxRateSource === 'product') {
      if (catalogRate !== undefined) return catalogRate
      if (platformRate !== undefined) return platformRate
      if (existingDbRate !== undefined) return existingDbRate
      return defaultVatRate
    }

    // For EU OSS destination countries (e.g. AT 20%, NL 21%, PL 23%), prefer the
    // destination country's OSS rate rather than overwriting with default German 19%.
    if (isOssCountry) {
      if (platformRate !== undefined) return platformRate
      return defaultVatRate
    }

    // platform-first (never trusting 0% from Shopify)
    if (platformRate !== undefined && (catalogRate === undefined || catalogRate === platformRate)) {
      return platformRate
    }
    if (catalogRate !== undefined) {
      return catalogRate
    }
    if (platformRate !== undefined) {
      return platformRate
    }
    if (existingDbRate !== undefined) {
      return existingDbRate
    }
    return defaultVatRate
  }

  const extracted = extractShopifyOrderItems(raw, resolveProductRate)
  if (extracted.length === 0) return null

  // Verify extracted gross reconciles to Shopify's paid total_price
  const expectedGross = extracted.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)
  if (Math.abs(expectedGross - rawTotal) > 0.05) {
    return null
  }

  // Determine dominant product tax rate (by gross value) for shipping & fallback discounts
  const grossByProductRate = new Map<number, number>()
  const resolvedProductRates: number[] = []
  for (const item of extracted) {
    if (item._kind !== 'product') continue
    const rate = item.taxRate ?? defaultVatRate
    resolvedProductRates.push(rate)
    const gross = Math.max(0, item.unitPrice * item.quantity)
    grossByProductRate.set(rate, (grossByProductRate.get(rate) || 0) + gross)
  }

  let dominantTaxRate = isThirdCountry ? 0.0 : defaultVatRate
  let maxGross = -1
  for (const [rate, gross] of grossByProductRate.entries()) {
    if (gross > maxGross) {
      maxGross = gross
      dominantTaxRate = rate
    }
  }

  const reconciledItems: ReconciledShopifyItem[] = extracted.map((item) => {
    let appliedRate: number
    if (isThirdCountry) {
      appliedRate = 0.0
    } else if (item._kind === 'shipping') {
      // Only trust Shopify shipping tax rate if it is positive AND matches a resolved
      // product tax rate (avoids Shopify's blended rates when a product had taxable=false).
      if (
        item.taxRate !== undefined &&
        item.taxRate > 0 &&
        (resolvedProductRates.length === 0 ||
          resolvedProductRates.some((r) => Math.abs(r - item.taxRate!) < 0.001))
      ) {
        appliedRate = item.taxRate
      } else {
        appliedRate = dominantTaxRate
      }
    } else if (item._kind === 'discount') {
      appliedRate = item.taxRate !== undefined ? item.taxRate : dominantTaxRate
    } else {
      appliedRate = item.taxRate !== undefined ? item.taxRate : defaultVatRate
    }

    const grossUnit = item.unitPrice
    const netUnit = parseFloat((grossUnit / (1 + appliedRate)).toFixed(4))

    return {
      sku: item.sku,
      title: item.title,
      quantity: item.quantity,
      grossUnit,
      netUnit,
      taxRate: appliedRate,
    }
  })

  const rawSubtotal = reconciledItems.reduce((sum, i) => sum + i.netUnit * i.quantity, 0)
  const subtotalAmount = Math.round(rawSubtotal * 100) / 100
  const totalAmount = Math.round(rawTotal * 100) / 100
  const allZeroTax = reconciledItems.every((i) => i.taxRate === 0)
  const taxAmount = allZeroTax ? 0 : Math.round((totalAmount - subtotalAmount) * 100) / 100

  return {
    items: reconciledItems,
    subtotalAmount: allZeroTax ? totalAmount : subtotalAmount,
    taxAmount,
    totalAmount,
    rawTotal,
    currentItemsGross,
    dominantTaxRate,
  }
}
