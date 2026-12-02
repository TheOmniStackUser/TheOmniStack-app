// ============================================================================
// AMAZON ORDER PRICING & RECONCILIATION UTILITIES
// Single source of truth for normalizing Amazon SP-API line items, shipping,
// shipping discounts, promotion discounts, and gift wrap so invoice gross
// always equals the customer paid OrderTotal.
// ============================================================================

import { isAuxiliaryOrderItemSku } from './shopify-orders'
import { calculateGrossAnchoredTotals } from './invoice-totals'

export interface AmazonExtractedItem {
  sku: string
  asin?: string
  title: string
  quantity: number
  /** Gross unit price (including VAT). Negative for DISCOUNT lines. */
  unitPrice: number
  /** Positive VAT rate derived from Amazon ItemTax when available, else undefined */
  taxRate?: number
  _kind: 'product' | 'discount' | 'shipping' | 'giftwrap'
}

export interface ReconciledAmazonItem {
  sku: string
  asin?: string | null
  title: string
  quantity: number
  grossUnit: number
  netUnit: number
  taxRate: number
}

export interface ReconciledAmazonOrderResult {
  items: ReconciledAmazonItem[]
  subtotalAmount: number
  taxAmount: number
  totalAmount: number
  rawTotal: number
  currentItemsGross: number
  dominantTaxRate: number
}

const KNOWN_VAT_RATES = [
  0.07, 0.081, 0.19, 0.20, 0.21, 0.22, 0.23, 0.24, 0.25, 0.255, 0.27,
]

function normalizeAmazonTaxRate(priceGross: number, taxAmount: number): number | undefined {
  if (!(taxAmount > 0) || !(priceGross > taxAmount)) return undefined
  const rawRate = taxAmount / (priceGross - taxAmount)
  if (!Number.isFinite(rawRate) || rawRate <= 0) return undefined

  for (const known of KNOWN_VAT_RATES) {
    if (Math.abs(rawRate - known) <= 0.005) {
      return known
    }
  }
  const roundedPercent = Math.round(rawRate * 100) / 100
  if (Math.abs(rawRate - roundedPercent) <= 0.003) {
    return roundedPercent
  }
  return Math.round(rawRate * 10000) / 10000
}

/**
 * Extracts normalized gross items (products, promotion discounts, charged shipping,
 * gift wrap) from Amazon SP-API `rawItems`.
 */
export function extractAmazonOrderItems(
  rawItems: any[],
  resolveProductTaxRate?: (info: {
    index: number
    sku: string
    asin?: string
    title: string
    platformTaxRate?: number
  }) => number | undefined
): AmazonExtractedItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return []

  const items: AmazonExtractedItem[] = []
  const promoDiscountsByRate = new Map<string, { rate?: number; amount: number }>()
  let totalNetShippingGross = 0
  let totalShippingTax = 0
  let totalGiftWrapGross = 0

  rawItems.forEach((ri: any, idx: number) => {
    const qty = Math.max(1, Number(ri.QuantityOrdered || 1))
    const itemPrice = parseFloat(ri.ItemPrice?.Amount || '0')
    const itemTax = parseFloat(ri.ItemTax?.Amount || '0')
    const shippingPrice = parseFloat(ri.ShippingPrice?.Amount || '0')
    const shippingTax = parseFloat(ri.ShippingTax?.Amount || '0')
    const shippingDiscount = parseFloat(ri.ShippingDiscount?.Amount || '0')
    const promoDiscount = parseFloat(ri.PromotionDiscount?.Amount || '0')
    const giftWrapPrice = parseFloat(ri.GiftWrapPrice?.Amount || '0')

    const platformTaxRate = normalizeAmazonTaxRate(itemPrice, itemTax)
    const sku = (ri.SellerSKU || '').trim() || ri.ASIN || `AMZ-${idx + 1}`
    const asin = ri.ASIN || undefined
    const title = ri.Title || 'Amazon Produkt'

    const effectiveRate = resolveProductTaxRate
      ? resolveProductTaxRate({ index: idx, sku, asin, title, platformTaxRate })
      : platformTaxRate

    items.push({
      sku,
      asin,
      title,
      quantity: qty,
      unitPrice: itemPrice / qty,
      taxRate: effectiveRate,
      _kind: 'product',
    })

    // Promotion discounts (negative gross line item)
    if (promoDiscount > 0.004) {
      const rateKey = effectiveRate !== undefined ? effectiveRate.toFixed(4) : 'default'
      const prev = promoDiscountsByRate.get(rateKey)
      promoDiscountsByRate.set(rateKey, {
        rate: effectiveRate,
        amount: (prev?.amount || 0) + promoDiscount,
      })
    }

    // Net charged shipping (ShippingPrice minus ShippingDiscount)
    const netShip = shippingPrice - shippingDiscount
    if (netShip > 0.004) {
      totalNetShippingGross += netShip
      if (shippingTax > 0) totalShippingTax += shippingTax
    } else if (netShip < -0.004) {
      // Rare: shipping discount exceeds shipping price -> treat excess as discount
      const rateKey = effectiveRate !== undefined ? effectiveRate.toFixed(4) : 'default'
      const prev = promoDiscountsByRate.get(rateKey)
      promoDiscountsByRate.set(rateKey, {
        rate: effectiveRate,
        amount: (prev?.amount || 0) + Math.abs(netShip),
      })
    }

    if (giftWrapPrice > 0.004) {
      totalGiftWrapGross += giftWrapPrice
    }
  })

  // Emit promotion discount line(s)
  for (const entry of promoDiscountsByRate.values()) {
    if (entry.amount > 0.004) {
      items.push({
        sku: 'DISCOUNT',
        title: 'Rabatt (Amazon)',
        quantity: 1,
        unitPrice: -Math.round(entry.amount * 100) / 100,
        taxRate: entry.rate,
        _kind: 'discount',
      })
    }
  }

  // Emit gift wrap line if charged
  if (totalGiftWrapGross > 0.004) {
    items.push({
      sku: 'GIFTWRAP',
      title: 'Geschenkverpackung',
      quantity: 1,
      unitPrice: Math.round(totalGiftWrapGross * 100) / 100,
      taxRate: undefined,
      _kind: 'giftwrap',
    })
  }

  // Emit shipping line if charged
  if (totalNetShippingGross > 0.004) {
    const shipRate = normalizeAmazonTaxRate(totalNetShippingGross, totalShippingTax)
    items.push({
      sku: 'SHIPPING',
      title: 'Versandkosten',
      quantity: 1,
      unitPrice: Math.round(totalNetShippingGross * 100) / 100,
      taxRate: shipRate,
      _kind: 'shipping',
    })
  }

  return items
}

/**
 * Pure helper to detect and reconcile Amazon orders whose DB items are missing
 * shipping, shipping discounts, promotion discounts, or gift wrap, or have cent drift.
 */
export function computeReconciledAmazonOrderItems<
  T extends {
    id?: string
    sku: string | null
    asin?: string | null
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
): ReconciledAmazonOrderResult | null {
  if (order.marketplace !== 'amazon') return null
  const raw = order.rawPayload as any
  const rawItems = raw?.rawItems
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null

  const rawTotal = parseFloat(raw?.rawOrder?.OrderTotal?.Amount ?? order.totalAmount ?? '0')
  if (!Number.isFinite(rawTotal) || rawTotal <= 0) return null

  const dbItems = order.items || []
  const currentItemsGross = dbItems.reduce(
    (sum, i) => sum + parseFloat(i.unitPrice) * parseFloat(i.quantity) * (1 + parseFloat(i.taxRate)),
    0
  )

  const itemsGrossDiverge = Math.abs(currentItemsGross - rawTotal) > 0.02

  if (!options?.force && !itemsGrossDiverge) {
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
    asin?: string
    title: string
    platformTaxRate?: number
  }): number => {
    if (isThirdCountry) return 0.0

    let catalogRate: number | undefined
    for (const candidate of normalizeSku(info.sku)) {
      if (productTaxRatesBySku[candidate] !== undefined) {
        catalogRate = productTaxRatesBySku[candidate]
        break
      }
    }
    if (catalogRate === undefined && info.asin && productTaxRatesBySku[info.asin] !== undefined) {
      catalogRate = productTaxRatesBySku[info.asin]
    }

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

    if (isOssCountry) {
      if (platformRate !== undefined) return platformRate
      return defaultVatRate
    }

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

  const extracted = extractAmazonOrderItems(rawItems, resolveProductRate)
  if (extracted.length === 0) return null

  const expectedGross = extracted.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)
  if (Math.abs(expectedGross - rawTotal) > 0.05) {
    return null
  }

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

  const reconciledItems: ReconciledAmazonItem[] = extracted.map((item) => {
    let appliedRate: number
    if (isThirdCountry) {
      appliedRate = 0.0
    } else if (item._kind === 'shipping') {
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
    } else if (item._kind === 'discount' || item._kind === 'giftwrap') {
      appliedRate = item.taxRate !== undefined ? item.taxRate : dominantTaxRate
    } else {
      appliedRate = item.taxRate !== undefined ? item.taxRate : defaultVatRate
    }

    const grossUnit = item.unitPrice
    const netUnit = parseFloat((grossUnit / (1 + appliedRate)).toFixed(4))

    return {
      sku: item.sku,
      asin: item.asin || null,
      title: item.title,
      quantity: item.quantity,
      grossUnit,
      netUnit,
      taxRate: appliedRate,
    }
  })

  const totals = calculateGrossAnchoredTotals(
    reconciledItems.map((i) => ({
      quantity: i.quantity,
      unitPrice: i.netUnit,
      taxRate: i.taxRate,
    })),
    { targetGrossTotal: rawTotal }
  )

  return {
    items: reconciledItems,
    subtotalAmount: totals.subtotalAmount,
    taxAmount: totals.taxAmount,
    totalAmount: totals.totalAmount,
    rawTotal,
    currentItemsGross,
    dominantTaxRate,
  }
}
