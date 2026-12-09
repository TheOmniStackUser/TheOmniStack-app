import { and, eq, ilike, or, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { companies } from '@/db/schema/companies'
import { customers } from '@/db/schema/customers'
import { orderItems, orders } from '@/db/schema/orders'
import { products } from '@/db/schema/products'
import { vatSettings } from '@/db/schema/vat-settings'
import { get2LetterCountryCode } from '@/lib/countries'
import { formatDocumentNumber, getDefaultSettings } from '@/lib/invoice-service'
import { getOrderDisplayNumber } from '@/lib/order-number'
import { getOrderReplacementDetails } from '@/lib/orders'
import { normalizePostalCode } from '@/lib/postal-codes'

export interface ManualOrderItemInput {
  sku: string
  quantity: number
  unitPrice?: number
}

export interface CreateManualOrderInput {
  shippingName?: string
  shippingCompany?: string | null
  shippingStreet?: string
  shippingZip?: string
  shippingCity?: string
  shippingCountry?: string
  shippingPhone?: string | null
  buyerEmail?: string | null
  buyerName?: string | null
  items?: ManualOrderItemInput[]
  note?: string | null
  reference?: string | null
  idempotencyKey?: string | null
  type?: string | null
  replacementForOrderId?: string | null
  dryRun?: boolean
}

interface ResolvedManualOrderItem {
  sku: string
  productId: string
  title: string
  quantity: number
  unitPrice: number
  taxRate: number
  lineSubtotal: number
  lineTax: number
  lineTotal: number
  weightKg: number | null
}

export interface StockDeductionSummary {
  productId: string
  sku: string
  title: string
  quantityDeducted: number
  stockBefore: number
  stockAfter: number
  sufficient: boolean
  shortage: number
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function cleanOptionalString(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : null
}

async function resolveProductBySku(
  companyId: string,
  skuInput: string
): Promise<typeof products.$inferSelect | null> {
  const [exact] = await db
    .select()
    .from(products)
    .where(and(eq(products.companyId, companyId), eq(products.sku, skuInput)))
    .limit(1)

  if (exact) return exact

  const [ci] = await db
    .select()
    .from(products)
    .where(and(eq(products.companyId, companyId), ilike(products.sku, skuInput)))
    .limit(1)

  return ci || null
}

async function findExistingOrderByReferenceOrKey(params: {
  companyId: string
  reference: string | null
  idempotencyKey: string | null
}): Promise<{
  order: typeof orders.$inferSelect
  matchedBy: 'reference' | 'idempotencyKey'
} | null> {
  const { companyId, reference, idempotencyKey } = params

  if (reference) {
    const [byRef] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.companyId, companyId),
          or(
            eq(orders.marketplaceOrderId, reference),
            sql`${orders.rawPayload}->'manualMetadata'->>'orderNumber' = ${reference}`
          )
        )
      )
      .limit(1)

    if (byRef) {
      return { order: byRef, matchedBy: 'reference' }
    }
  }

  if (idempotencyKey) {
    const [byKey] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.companyId, companyId),
          or(
            sql`${orders.rawPayload}->>'idempotencyKey' = ${idempotencyKey}`,
            sql`${orders.rawPayload}->'manualMetadata'->>'idempotencyKey' = ${idempotencyKey}`
          )
        )
      )
      .limit(1)

    if (byKey) {
      return { order: byKey, matchedBy: 'idempotencyKey' }
    }
  }

  return null
}

function buildOrderResponsePayload(params: {
  order: typeof orders.$inferSelect
  items: Array<typeof orderItems.$inferSelect>
  isExisting: boolean
  idempotentMatch?: 'reference' | 'idempotencyKey'
  stockDeductions?: StockDeductionSummary[]
  stockWarnings?: string[]
  message?: string
}) {
  const { order, items, isExisting, idempotentMatch, stockDeductions, stockWarnings, message } =
    params
  const repl = getOrderReplacementDetails(order)
  return {
    orderId: order.id,
    orderNumber: getOrderDisplayNumber(order) || order.marketplaceOrderId,
    marketplace: order.marketplace,
    marketplaceOrderId: order.marketplaceOrderId,
    status: order.status,
    shippingStatus: order.shippingStatus,
    isArchived: order.isArchived,
    orderType: repl.orderType,
    isReplacement: repl.isReplacement,
    noInvoice: repl.noInvoice,
    excludedFromRevenue: repl.excludedFromRevenue,
    replacementForOrderId: repl.replacementForOrderId,
    replacementForOrderNumber: repl.replacementForOrderNumber,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    shippingName: order.shippingName,
    shippingCompany: order.shippingCompany,
    shippingStreet: order.shippingStreet,
    shippingZip: order.shippingZip,
    shippingCity: order.shippingCity,
    shippingCountry: order.shippingCountry,
    shippingPhone: order.shippingPhone,
    customerNumber: order.customerNumber,
    currency: order.currency,
    subtotalAmount: order.subtotalAmount,
    taxAmount: order.taxAmount,
    totalAmount: order.totalAmount,
    notes: order.notes,
    trackingNumber: order.trackingNumber,
    labelUrl: order.labelUrl,
    invoiceId: order.invoiceId,
    isExisting,
    ...(idempotentMatch ? { idempotentMatch } : {}),
    ...(stockDeductions ? { stockDeductions } : {}),
    ...(stockWarnings && stockWarnings.length > 0 ? { stockWarnings } : {}),
    items: items.map((item) => ({
      id: item.id,
      sku: item.sku,
      title: item.title,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      taxRate: Number(item.taxRate),
    })),
    createdAt: order.createdAt,
    ...(message ? { message } : {}),
  }
}

/**
 * Validates and creates (or dry-run previews / idempotently reuses) a manual or replacement order
 * in `marketplace = 'manual'` without triggering marketplace sync or invoicing.
 */
export async function createManualOrderForCompany(
  input: CreateManualOrderInput,
  ctx: { companyId: string; userId?: string | null }
): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }> {
  const companyId = ctx.companyId
  const shippingName = cleanOptionalString(input.shippingName)
  const shippingCompany = cleanOptionalString(input.shippingCompany)
  const shippingStreet = cleanOptionalString(input.shippingStreet)
  const shippingZipRaw = cleanOptionalString(input.shippingZip)
  const shippingCity = cleanOptionalString(input.shippingCity)
  const shippingPhone = cleanOptionalString(input.shippingPhone)
  const buyerEmail = cleanOptionalString(input.buyerEmail)
  const buyerName = cleanOptionalString(input.buyerName) || shippingName
  const note = cleanOptionalString(input.note)
  const reference = cleanOptionalString(input.reference)
  const idempotencyKey = cleanOptionalString(input.idempotencyKey)
  const replacementForOrderIdInput = cleanOptionalString(input.replacementForOrderId)
  const rawType = cleanOptionalString(input.type)?.toLowerCase() || null

  if (!shippingName) return { success: false, error: 'shippingName is required.' }
  if (!shippingStreet) return { success: false, error: 'shippingStreet is required.' }
  if (!shippingZipRaw) return { success: false, error: 'shippingZip is required.' }
  if (!shippingCity) return { success: false, error: 'shippingCity is required.' }

  if (rawType && !['manual', 'standard', 'replacement'].includes(rawType)) {
    return {
      success: false,
      error: `Invalid order type '${rawType}'. Allowed values: 'manual', 'replacement'.`,
    }
  }

  if (replacementForOrderIdInput && (rawType === 'manual' || rawType === 'standard')) {
    return {
      success: false,
      error: "Parameter 'replacementForOrderId' can only be used with type 'replacement' (or omitted).",
    }
  }

  const isReplacement = rawType === 'replacement' || Boolean(replacementForOrderIdInput)
  const orderType = isReplacement ? 'replacement' : 'manual'

  const rawCountry = cleanOptionalString(input.shippingCountry) || 'DE'
  const shippingCountry = get2LetterCountryCode(rawCountry) || rawCountry.toUpperCase().slice(0, 2)
  const shippingZip = normalizePostalCode(shippingZipRaw, shippingCountry)

  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { success: false, error: 'items array is required and must contain at least one item.' }
  }

  // Validate replacementForOrderId exists in the same company
  let originalOrder: typeof orders.$inferSelect | null = null
  let originalOrderDisplayNumber: string | null = null
  if (replacementForOrderIdInput) {
    const cond = UUID_REGEX.test(replacementForOrderIdInput)
      ? or(
          eq(orders.id, replacementForOrderIdInput),
          eq(orders.marketplaceOrderId, replacementForOrderIdInput)
        )
      : eq(orders.marketplaceOrderId, replacementForOrderIdInput)

    const [foundOrig] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.companyId, companyId), cond))
      .limit(1)

    if (!foundOrig) {
      return {
        success: false,
        error: `Original order '${replacementForOrderIdInput}' not found in this company.`,
      }
    }
    originalOrder = foundOrig
    originalOrderDisplayNumber = getOrderDisplayNumber(foundOrig) || foundOrig.marketplaceOrderId
  }

  // Check company VAT setting for shippingCountry (e.g. third_country = 0%)
  const countryVat = await db.query.vatSettings.findFirst({
    where: and(eq(vatSettings.companyId, companyId), eq(vatSettings.countryCode, shippingCountry)),
  })
  const isThirdCountry = countryVat?.vatType === 'third_country'

  // Resolve and validate every item against central product catalog
  const resolvedItems: ResolvedManualOrderItem[] = []
  const productCache = new Map<string, typeof products.$inferSelect>()

  for (let idx = 0; idx < input.items.length; idx++) {
    const rawItem = input.items[idx]
    const rawSku = cleanOptionalString(rawItem?.sku)
    if (!rawSku) {
      return { success: false, error: `items[${idx}].sku is required.` }
    }

    const quantity = Number(rawItem.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return {
        success: false,
        error: `items[${idx}].quantity must be a positive number (got ${String(rawItem?.quantity)}).`,
      }
    }

    const product = await resolveProductBySku(companyId, rawSku)
    if (!product) {
      return {
        success: false,
        error: `Unknown SKU '${rawSku}'. Every manual order item must reference an existing product in your catalog.`,
      }
    }
    productCache.set(product.id, product)

    let unitPrice: number
    if (rawItem.unitPrice === undefined || rawItem.unitPrice === null) {
      unitPrice = isReplacement ? 0 : Number(product.price || 0)
    } else {
      unitPrice = Number(rawItem.unitPrice)
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return {
        success: false,
        error: `items[${idx}].unitPrice must be >= 0 (got ${String(rawItem.unitPrice)}).`,
      }
    }

    const parsedProductTax = product.taxRate !== null && product.taxRate !== undefined
      ? Number(product.taxRate)
      : 0.19
    const taxRate = isThirdCountry
      ? 0
      : Number.isFinite(parsedProductTax) && parsedProductTax >= 0
        ? parsedProductTax
        : 0.19

    const lineSubtotal = Number((unitPrice * quantity).toFixed(4))
    const lineTax = Number((lineSubtotal * taxRate).toFixed(4))
    const lineTotal = Number((lineSubtotal + lineTax).toFixed(4))
    const prodWeight = product.weight !== null && product.weight !== undefined ? Number(product.weight) : null

    resolvedItems.push({
      sku: product.sku,
      productId: product.id,
      title: product.title,
      quantity,
      unitPrice,
      taxRate,
      lineSubtotal,
      lineTax,
      lineTotal,
      weightKg: prodWeight !== null && Number.isFinite(prodWeight) && prodWeight > 0 ? prodWeight : null,
    })
  }

  const subtotalAmount = Number(
    resolvedItems.reduce((sum, item) => sum + item.lineSubtotal, 0).toFixed(2)
  )
  const taxAmount = Number(
    resolvedItems.reduce((sum, item) => sum + item.lineTax, 0).toFixed(2)
  )
  const totalAmount = Number((subtotalAmount + taxAmount).toFixed(2))
  const totalWeightKg = resolvedItems.reduce((sum, item) => {
    return sum + (item.weightKg !== null ? item.weightKg * item.quantity : 0)
  }, 0)

  const noInvoice = isReplacement || totalAmount <= 0
  const excludedFromRevenue = isReplacement || totalAmount <= 0

  // Aggregate expected stock deduction per unique product
  const qtyByProductId = new Map<string, number>()
  for (const item of resolvedItems) {
    qtyByProductId.set(item.productId, (qtyByProductId.get(item.productId) || 0) + item.quantity)
  }

  const previewStockDeductions: StockDeductionSummary[] = []
  const stockWarnings: string[] = []
  for (const [productId, qty] of qtyByProductId.entries()) {
    const product = productCache.get(productId)!
    const stockBefore = Number(product.currentStock || 0)
    const stockAfter = Math.max(0, stockBefore - qty)
    const sufficient = stockBefore >= qty
    const shortage = Math.max(0, qty - stockBefore)
    if (!sufficient) {
      stockWarnings.push(
        `Insufficient stock for SKU '${product.sku}': available ${stockBefore}, requested ${qty} (will clamp stock to 0).`
      )
    }
    previewStockDeductions.push({
      productId: product.id,
      sku: product.sku,
      title: product.title,
      quantityDeducted: qty,
      stockBefore,
      stockAfter,
      sufficient,
      shortage,
    })
  }

  // Idempotency lookup
  const existingMatch = await findExistingOrderByReferenceOrKey({
    companyId,
    reference,
    idempotencyKey,
  })

  if (input.dryRun) {
    let previewOrderNumber = reference
    if (!previewOrderNumber) {
      const [comp] = await db
        .select({ documentNumberSettings: companies.documentNumberSettings })
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1)
      const dbSettings = (comp?.documentNumberSettings as Record<string, unknown> | null) || {}
      const poCfg =
        (dbSettings.purchaseOrder as {
          auto?: boolean
          next?: string
          format?: string
          padding?: number
        } | null) || getDefaultSettings('purchaseOrder', {})
      if (poCfg?.auto) {
        const nextNum = parseInt(poCfg.next || '10001', 10) || 10001
        previewOrderNumber = formatDocumentNumber(
          poCfg.format || 'B-%nummer%',
          nextNum,
          poCfg.padding || 5
        )
      } else {
        previewOrderNumber = 'B-<timestamp>'
      }
    }

    return {
      success: true,
      data: {
        dryRun: true,
        orderType,
        isReplacement,
        noInvoice,
        excludedFromRevenue,
        ...(existingMatch
          ? {
              existingOrder: {
                id: existingMatch.order.id,
                marketplaceOrderId: existingMatch.order.marketplaceOrderId,
                status: existingMatch.order.status,
                matchedBy: existingMatch.matchedBy,
              },
            }
          : {}),
        wouldCreateOrder: {
          marketplace: 'manual',
          marketplaceOrderId: previewOrderNumber,
          status: 'pending',
          shippingStatus: 'in_preparation',
          isArchived: false,
          marketplaceConfirmationStatus: 'not_applicable',
          buyerName,
          buyerEmail,
          shippingName,
          shippingCompany,
          shippingStreet,
          shippingZip,
          shippingCity,
          shippingCountry,
          shippingPhone,
          currency: 'EUR',
          subtotalAmount: subtotalAmount.toFixed(2),
          taxAmount: taxAmount.toFixed(2),
          totalAmount: totalAmount.toFixed(2),
          totalWeightKg: totalWeightKg > 0 ? Number(totalWeightKg.toFixed(3)) : null,
          note:
            note ||
            (isReplacement
              ? originalOrderDisplayNumber
                ? `Ersatzlieferung für Bestellung ${originalOrderDisplayNumber}`
                : 'Ersatzlieferung'
              : null),
        },
        ...(originalOrder
          ? {
              replacementFor: {
                orderId: originalOrder.id,
                marketplaceOrderId: originalOrder.marketplaceOrderId,
                orderNumber: originalOrderDisplayNumber,
              },
            }
          : {}),
        items: resolvedItems.map((item) => ({
          sku: item.sku,
          title: item.title,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          taxRate: item.taxRate,
          lineSubtotal: Number(item.lineSubtotal.toFixed(2)),
          lineTax: Number(item.lineTax.toFixed(2)),
          lineTotal: Number(item.lineTotal.toFixed(2)),
        })),
        stockDeduction: {
          timing: 'at_order_creation',
          deductsAtShipping: false,
          marketplaceSyncPushed: false,
          items: previewStockDeductions,
        },
        validation: {
          valid: true,
          allSkusResolved: true,
          stockSufficient: stockWarnings.length === 0,
          stockWarnings,
        },
        message: existingMatch
          ? `[Dry Run] Validated. An existing order (${existingMatch.order.marketplaceOrderId}) already matches '${existingMatch.matchedBy}'; live execution would return it idempotently.`
          : `[Dry Run] Validated manual ${orderType} order. No database records or stock changes written.`,
      },
    }
  }

  // Return existing order immediately when idempotent match is found
  if (existingMatch) {
    const existingItems = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, existingMatch.order.id))
      .orderBy(orderItems.position)

    return {
      success: true,
      data: buildOrderResponsePayload({
        order: existingMatch.order,
        items: existingItems,
        isExisting: true,
        idempotentMatch: existingMatch.matchedBy,
        stockDeductions: [],
        message: `Existing order returned idempotently (matched by ${existingMatch.matchedBy}). No duplicate order created or stock deducted.`,
      }),
    }
  }

  const txResult = await db.transaction(async (tx) => {
    // Re-check idempotency inside transaction after acquiring company row lock
    const [lockedCompany] = await tx
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .for('update')

    if (!lockedCompany) {
      throw new Error(`Company '${companyId}' not found.`)
    }

    if (reference) {
      const [existingInTx] = await tx
        .select()
        .from(orders)
        .where(
          and(
            eq(orders.companyId, companyId),
            or(
              eq(orders.marketplaceOrderId, reference),
              sql`${orders.rawPayload}->'manualMetadata'->>'orderNumber' = ${reference}`
            )
          )
        )
        .limit(1)

      if (existingInTx) {
        const itemsInTx = await tx
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderId, existingInTx.id))
          .orderBy(orderItems.position)
        return {
          existing: true as const,
          matchedBy: 'reference' as const,
          order: existingInTx,
          items: itemsInTx,
          stockDeductions: [] as StockDeductionSummary[],
        }
      }
    }

    if (idempotencyKey) {
      const [existingByKeyInTx] = await tx
        .select()
        .from(orders)
        .where(
          and(
            eq(orders.companyId, companyId),
            or(
              sql`${orders.rawPayload}->>'idempotencyKey' = ${idempotencyKey}`,
              sql`${orders.rawPayload}->'manualMetadata'->>'idempotencyKey' = ${idempotencyKey}`
            )
          )
        )
        .limit(1)

      if (existingByKeyInTx) {
        const itemsInTx = await tx
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderId, existingByKeyInTx.id))
          .orderBy(orderItems.position)
        return {
          existing: true as const,
          matchedBy: 'idempotencyKey' as const,
          order: existingByKeyInTx,
          items: itemsInTx,
          stockDeductions: [] as StockDeductionSummary[],
        }
      }
    }

    // 1. Determine order number / marketplaceOrderId
    let orderNumber = reference || ''
    const companyUpdates: Partial<typeof companies.$inferInsert> = {}

    if (!orderNumber) {
      const dbSettings =
        (lockedCompany.documentNumberSettings as Record<string, unknown> | null) || {}
      const poConfig =
        (dbSettings.purchaseOrder as {
          auto?: boolean
          next?: string
          format?: string
          padding?: number
          perContact?: boolean
        } | null) || getDefaultSettings('purchaseOrder', lockedCompany)

      if (poConfig && poConfig.auto) {
        let nextNum = parseInt(poConfig.next || '10001', 10) || 10001
        const padding = poConfig.padding || 5
        const template = poConfig.format || 'B-%nummer%'

        let candidate = formatDocumentNumber(template, nextNum, padding, '', '')
        for (let attempt = 0; attempt < 25; attempt++) {
          const [collision] = await tx
            .select({ id: orders.id })
            .from(orders)
            .where(
              and(eq(orders.companyId, companyId), eq(orders.marketplaceOrderId, candidate))
            )
            .limit(1)
          if (!collision) break
          nextNum++
          candidate = formatDocumentNumber(template, nextNum, padding, '', '')
        }

        orderNumber = candidate
        companyUpdates.documentNumberSettings = {
          ...(lockedCompany.documentNumberSettings || {}),
          purchaseOrder: {
            auto: Boolean(poConfig.auto),
            next: String(nextNum + 1),
            format: poConfig.format || 'B-%nummer%',
            padding: poConfig.padding ?? 5,
            perContact: Boolean(poConfig.perContact),
          },
        }
      } else {
        orderNumber = `B-${Date.now()}`
      }
    }

    // 2. Determine or allocate customerNumber
    let customerNumber: string | null = originalOrder?.customerNumber || null
    if (!customerNumber && buyerEmail) {
      const [prevOrder] = await tx
        .select({ customerNumber: orders.customerNumber })
        .from(orders)
        .where(and(eq(orders.companyId, companyId), eq(orders.buyerEmail, buyerEmail)))
        .limit(1)
      if (prevOrder?.customerNumber) {
        customerNumber = prevOrder.customerNumber
      }
    }

    if (!customerNumber) {
      const rawNext = lockedCompany.nextCustomerNumber || '1000'
      const parsedNext = parseInt(rawNext, 10)
      customerNumber = rawNext
      companyUpdates.nextCustomerNumber = Number.isFinite(parsedNext)
        ? String(parsedNext + 1)
        : String(Date.now())
    }

    if (Object.keys(companyUpdates).length > 0) {
      await tx
        .update(companies)
        .set({ ...companyUpdates, updatedAt: new Date() })
        .where(eq(companies.id, companyId))
    }

    if (customerNumber) {
      await tx
        .insert(customers)
        .values({
          companyId,
          customerNumber,
          name: buyerName || shippingName,
          companyName: shippingCompany,
          email: buyerEmail,
          phone: shippingPhone,
          street: shippingStreet,
          zip: shippingZip,
          city: shippingCity,
          country: shippingCountry,
        })
        .onConflictDoUpdate({
          target: [customers.companyId, customers.customerNumber],
          set: {
            name: buyerName || shippingName,
            companyName: shippingCompany,
            email: buyerEmail,
            phone: shippingPhone,
            street: shippingStreet,
            zip: shippingZip,
            city: shippingCity,
            country: shippingCountry,
            updatedAt: new Date(),
          },
        })
    }

    // 3. Deduct warehouse stock atomically inside the order-creation transaction
    const liveStockDeductions: StockDeductionSummary[] = []
    for (const [productId, qty] of qtyByProductId.entries()) {
      const [lockedProd] = await tx
        .select({
          id: products.id,
          sku: products.sku,
          title: products.title,
          currentStock: products.currentStock,
        })
        .from(products)
        .where(and(eq(products.companyId, companyId), eq(products.id, productId)))
        .for('update')

      if (!lockedProd) {
        throw new Error(`Product '${productId}' disappeared during order creation.`)
      }

      const stockBefore = Number(lockedProd.currentStock || 0)
      const [updatedProd] = await tx
        .update(products)
        .set({
          currentStock: sql`GREATEST(0, ${products.currentStock} - ${qty})`,
          updatedAt: new Date(),
        })
        .where(and(eq(products.id, productId), eq(products.companyId, companyId)))
        .returning({ currentStock: products.currentStock })

      const stockAfter = Number(updatedProd?.currentStock ?? Math.max(0, stockBefore - qty))
      liveStockDeductions.push({
        productId: lockedProd.id,
        sku: lockedProd.sku,
        title: lockedProd.title,
        quantityDeducted: qty,
        stockBefore,
        stockAfter,
        sufficient: stockBefore >= qty,
        shortage: Math.max(0, qty - stockBefore),
      })
    }

    // 4. Insert the manual order
    const defaultReplacementNote = originalOrderDisplayNumber
      ? `Ersatzlieferung für Bestellung ${originalOrderDisplayNumber}`
      : 'Ersatzlieferung'
    const finalNote = note || (isReplacement ? defaultReplacementNote : null)

    const rawPayloadData = {
      orderType,
      isReplacement,
      noInvoice,
      excludedFromRevenue,
      replacementForOrderId: originalOrder?.id || null,
      replacementForOrderNumber: originalOrderDisplayNumber,
      idempotencyKey,
      reference: orderNumber,
      createdVia: 'grok_connector',
      manualMetadata: {
        orderNumber,
        orderType,
        isReplacement,
        noInvoice,
        excludedFromRevenue,
        replacementForOrderId: originalOrder?.id || null,
        replacementForOrderNumber: originalOrderDisplayNumber,
        idempotencyKey,
        reference: orderNumber,
        note: finalNote,
        createdVia: 'grok_connector',
        createdByUserId: ctx.userId || null,
      },
    }

    const [insertedOrder] = await tx
      .insert(orders)
      .values({
        companyId,
        marketplace: 'manual',
        marketplaceOrderId: orderNumber,
        marketplacePurchaseDate: new Date(),
        buyerName,
        buyerCompany: shippingCompany,
        buyerEmail,
        buyerPhone: shippingPhone,
        shippingName,
        shippingCompany,
        shippingPhone,
        shippingStreet,
        shippingZip,
        shippingCity,
        shippingCountry,
        currency: 'EUR',
        subtotalAmount: subtotalAmount.toFixed(2),
        taxAmount: taxAmount.toFixed(2),
        totalAmount: totalAmount.toFixed(2),
        totalWeight: totalWeightKg > 0 ? totalWeightKg.toFixed(3) : null,
        status: 'pending',
        shippingStatus: 'in_preparation',
        isArchived: false,
        customerNumber,
        notes: finalNote,
        marketplaceConfirmationStatus: 'not_applicable',
        rawPayload: rawPayloadData,
      })
      .returning()

    const insertedItems = await tx
      .insert(orderItems)
      .values(
        resolvedItems.map((item, idx) => ({
          orderId: insertedOrder.id,
          companyId,
          position: String(idx),
          sku: item.sku,
          title: item.title,
          quantity: String(item.quantity),
          unitPrice: item.unitPrice.toFixed(4),
          taxRate: item.taxRate.toFixed(4),
        }))
      )
      .returning()

    // 5. Append note on original order if this is a linked replacement order
    if (originalOrder) {
      const [freshOrig] = await tx
        .select({ id: orders.id, notes: orders.notes })
        .from(orders)
        .where(and(eq(orders.id, originalOrder.id), eq(orders.companyId, companyId)))
        .limit(1)

      if (freshOrig) {
        const appendLine = `Ersatzlieferung angelegt: ${orderNumber} (${insertedOrder.id})`
        const updatedOrigNotes = freshOrig.notes?.trim()
          ? `${freshOrig.notes.trim()}\n${appendLine}`
          : appendLine
        await tx
          .update(orders)
          .set({ notes: updatedOrigNotes, updatedAt: new Date() })
          .where(eq(orders.id, freshOrig.id))
      }
    }

    return {
      existing: false as const,
      order: insertedOrder,
      items: insertedItems,
      stockDeductions: liveStockDeductions,
    }
  })

  if (txResult.existing) {
    return {
      success: true,
      data: buildOrderResponsePayload({
        order: txResult.order,
        items: txResult.items,
        isExisting: true,
        idempotentMatch: txResult.matchedBy,
        stockDeductions: [],
        message: `Existing order returned idempotently (matched by ${txResult.matchedBy}).`,
      }),
    }
  }

  return {
    success: true,
    data: buildOrderResponsePayload({
      order: txResult.order,
      items: txResult.items,
      isExisting: false,
      stockDeductions: txResult.stockDeductions,
      stockWarnings,
      message: isReplacement
        ? `Replacement order '${txResult.order.marketplaceOrderId}' created in status pending (excluded from invoicing & revenue; stock deducted at creation).`
        : `Manual order '${txResult.order.marketplaceOrderId}' created in status pending (stock deducted at creation).`,
    }),
  }
}
