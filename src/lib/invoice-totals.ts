// ============================================================================
// GROSS-ANCHORED INVOICE & ORDER TOTALS CALCULATION
// Works directly from gross amounts to eliminate 1–3 cent rounding drift caused
// by converting gross -> rounded net -> gross across line items.
// ============================================================================

export interface TaxableLineInput {
  quantity: number | string
  /** Net unit price */
  unitPrice: number | string
  /** Tax rate as decimal, e.g. 0.19, 0.07, 0.21, 0 */
  taxRate: number | string
}

export interface TaxBucketTotals {
  rate: number
  gross: number
  net: number
  tax: number
}

export interface GrossAnchoredTotals {
  subtotalAmount: number
  taxAmount: number
  totalAmount: number
  averageTaxRate: number
  taxesByRate: Record<string, TaxBucketTotals>
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

/**
 * Computes net, tax, and gross totals working from gross amounts per tax bucket.
 *
 * When `targetGrossTotal` is provided and within `reconcileTolerance` (default 0.05)
 * of the summed line gross, anchors the dominant VAT bucket to `targetGrossTotal`
 * so `subtotalAmount + taxAmount === totalAmount === paid amount` to the exact cent.
 */
export function calculateGrossAnchoredTotals(
  items: TaxableLineInput[],
  options?: {
    targetGrossTotal?: number
    reconcileTolerance?: number
  }
): GrossAnchoredTotals {
  const tolerance = options?.reconcileTolerance ?? 0.05
  const bucketGrossMap = new Map<number, number>()

  for (const item of items) {
    const qty = Number(item.quantity)
    const netUnit = Number(item.unitPrice)
    const rate = Number(item.taxRate)
    if (!Number.isFinite(qty) || !Number.isFinite(netUnit) || !Number.isFinite(rate)) continue

    // Normalize rate key to 4 decimal places to merge e.g. 0.19 and 0.1900
    const rateKey = Math.round(rate * 10000) / 10000
    const rawLineGross = netUnit * (1 + rateKey) * qty
    const lineGross = round2(rawLineGross)

    bucketGrossMap.set(rateKey, round2((bucketGrossMap.get(rateKey) || 0) + lineGross))
  }

  let summedGross = 0
  for (const g of bucketGrossMap.values()) {
    summedGross = round2(summedGross + g)
  }

  // Anchor to authoritative marketplace gross total when within cent-rounding tolerance
  const target = options?.targetGrossTotal
  if (
    target !== undefined &&
    Number.isFinite(target) &&
    bucketGrossMap.size > 0 &&
    Math.abs(summedGross - target) <= tolerance &&
    Math.abs(summedGross - target) > 0.0001
  ) {
    const targetRounded = round2(target)
    const delta = round2(targetRounded - summedGross)
    // Apply the 1-5 cent adjustment to the VAT bucket with the largest absolute gross
    let dominantRate = 0
    let maxAbsGross = -1
    for (const [rate, g] of bucketGrossMap.entries()) {
      if (Math.abs(g) > maxAbsGross) {
        maxAbsGross = Math.abs(g)
        dominantRate = rate
      }
    }
    bucketGrossMap.set(dominantRate, round2((bucketGrossMap.get(dominantRate) || 0) + delta))
    summedGross = targetRounded
  }

  const taxesByRate: Record<string, TaxBucketTotals> = {}
  let totalNet = 0
  let totalTax = 0
  let totalGross = 0

  for (const [rate, gross] of bucketGrossMap.entries()) {
    const bucketGross = round2(gross)
    const bucketNet = rate === 0 ? bucketGross : round2(bucketGross / (1 + rate))
    const bucketTax = round2(bucketGross - bucketNet)

    taxesByRate[String(rate)] = {
      rate,
      gross: bucketGross,
      net: bucketNet,
      tax: bucketTax,
    }
    totalGross = round2(totalGross + bucketGross)
    totalNet = round2(totalNet + bucketNet)
    totalTax = round2(totalTax + bucketTax)
  }

  const averageTaxRate = totalNet !== 0 ? totalTax / totalNet : 0

  return {
    subtotalAmount: totalNet,
    taxAmount: totalTax,
    totalAmount: totalGross,
    averageTaxRate: Number.isFinite(averageTaxRate) ? averageTaxRate : 0,
    taxesByRate,
  }
}
