import { requireAuth } from '@/lib/session'

export const maxDuration = 300;
import { db } from '@/db/client'
import { orders, orderItems } from '@/db/schema/orders'
import { products } from '@/db/schema/products'
import { invoices, invoiceLogs } from '@/db/schema/invoices'
import { returnsLog } from '@/db/schema/returns'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { eq, desc, asc, and, ne, inArray, or, ilike, sql, notInArray, exists } from 'drizzle-orm'
import { OrdersTable } from './orders-table'
import { ManualImport } from './manual-import'
import type { HermesConfig } from '@/app/(dashboard)/integrations/hermes-form'
import type { DhlConfig } from '@/app/(dashboard)/integrations/dhl-form'
import Link from 'next/link'

import { ManufacturerCsvDialog } from './manufacturer-csv-dialog'
import { resolveBillingAddress, resolveOrderCustomsOverrides, resolveShippingState } from '@/lib/order-address'
import { calculateOrderRefundStats } from '@/lib/order-refunds'
import { computeReconciledEbayOrderItems } from '@/lib/orders'
import { computeReconciledShopifyOrderItems } from '@/lib/shopify-orders'
import { computeReconciledAmazonOrderItems } from '@/lib/amazon-orders'

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const auth = await requireAuth()
  const params = await searchParams
  // Parse URL parameters
  const page = parseInt(params.page as string || '1', 10)
  const pageSize = parseInt(params.pageSize as string || '25', 10)
  const search = (params.search as string) || ''
  const searchField = (params.searchField as string) || 'all'
  const marketplace = (params.marketplace as string) || 'all'
  const status = (params.status as string) || 'all'
  const shippingStatus = (params.shippingStatus as string) || 'all'
  const country = (params.country as string) || 'all'
  const sortField = (params.sortField as string) || null
  const sortDirection = (params.sortDirection as string) || null
  const fromDateParam = (params.fromDate as string) || null
  const toDateParam = (params.toDate as string) || null

  const isArchivedView = status === 'archived'

  // Base where clause
  const whereConditions = [
    eq(orders.companyId, auth.activeCompanyId),
    eq(orders.isArchived, isArchivedView),
    ne(orders.status, 'draft')
  ]

  if (fromDateParam) {
    whereConditions.push(sql`${orders.marketplacePurchaseDate} >= ${new Date(fromDateParam).toISOString()}`)
  }

  if (toDateParam) {
    const end = new Date(toDateParam)
    end.setHours(23, 59, 59, 999)
    whereConditions.push(sql`${orders.marketplacePurchaseDate} <= ${end.toISOString()}`)
  }



  const refundStatsPromise = (async () => {
    const allReturns = await db.select({
      orderId: returnsLog.orderId,
      status: returnsLog.status,
      metadata: returnsLog.metadata
    }).from(returnsLog)
      .where(and(
        eq(returnsLog.companyId, auth.activeCompanyId),
        eq(returnsLog.status, 'bearbeitet')
      ))

    const orderIdsWithReturns = Array.from(new Set(allReturns.map(r => r.orderId).filter(Boolean) as string[]))
    
    let fullyRefundedIds: string[] = []
    let partiallyRefundedIds: string[] = []

    if (orderIdsWithReturns.length > 0) {
      const returnItems = await db.select({
        orderId: orderItems.orderId,
        quantity: orderItems.quantity,
        sku: orderItems.sku
      }).from(orderItems)
        .where(inArray(orderItems.orderId, orderIdsWithReturns))
      
      const itemsByOrder = returnItems.reduce((acc, item) => {
        acc[item.orderId] = acc[item.orderId] || []
        acc[item.orderId].push(item)
        return acc
      }, {} as Record<string, typeof returnItems>)

      const returnsByOrder = allReturns.reduce((acc, ret) => {
        if (ret.orderId) {
          acc[ret.orderId] = acc[ret.orderId] || []
          acc[ret.orderId].push(ret)
        }
        return acc
      }, {} as Record<string, typeof allReturns>)

      for (const orderId of orderIdsWithReturns) {
        const orderItemsList = itemsByOrder[orderId] || []
        const orderReturnsList = returnsByOrder[orderId] || []

        const stats = calculateOrderRefundStats(orderItemsList, orderReturnsList)

        if (stats.isFullyRefunded) {
          fullyRefundedIds.push(orderId)
        } else if (stats.isPartiallyRefunded) {
          partiallyRefundedIds.push(orderId)
        }
      }
    }
    
    return { fullyRefundedIds, partiallyRefundedIds }
  })();

  let refunds: { fullyRefundedIds: string[], partiallyRefundedIds: string[] } | null = null;


  if (search && search.toLowerCase().includes('erstattet')) {
    refunds = await refundStatsPromise;
  } else if (status === 'refunded' || status === 'partially_refunded') {
    refunds = await refundStatsPromise;
  }

  if (search) {
    const searchLower = search.toLowerCase()
    const terms = searchLower.split(/\s+/).filter(Boolean)
    
    if (terms.length > 0) {
      const allTermConditions = terms.map(term => {
        let searchConditions: any[] = []
        if (searchField === 'order_id') {
          searchConditions.push(ilike(orders.marketplaceOrderId, `%${term}%`))
        } else if (searchField === 'buyer') {
          searchConditions.push(ilike(orders.buyerName, `%${term}%`), ilike(orders.buyerCompany, `%${term}%`))
        } else if (searchField === 'sku') {
          searchConditions.push(
            exists(
              db.select({ id: orderItems.id })
                .from(orderItems)
                .where(
                  and(
                    eq(orderItems.orderId, orders.id),
                    ilike(orderItems.sku, `%${term}%`)
                  )
                )
            )
          )
        } else if (searchField === 'ean') {
          searchConditions.push(
            or(
              exists(
                db.select({ id: orderItems.id })
                  .from(orderItems)
                  .where(
                    and(
                      eq(orderItems.orderId, orders.id),
                      ilike(orderItems.sku, `%${term}%`)
                    )
                  )
              ),
              ilike(sql`${orders.rawPayload}::text`, `%"ean":"%${term}%"%`),
              ilike(sql`${orders.rawPayload}::text`, `%"barcode":"%${term}%"%`),
              ilike(sql`${orders.rawPayload}::text`, `%"EAN":"%${term}%"%`)
            )!
          )
        } else if (searchField === 'tracking') {
          searchConditions.push(ilike(orders.trackingNumber, `%${term}%`))
        } else {
          searchConditions.push(
            ilike(orders.marketplaceOrderId, `%${term}%`),
            ilike(orders.buyerName, `%${term}%`),
            ilike(orders.buyerCompany, `%${term}%`),
            ilike(orders.shippingName, `%${term}%`),
            ilike(orders.shippingCompany, `%${term}%`),
            ilike(orders.trackingNumber, `%${term}%`),
            ilike(orders.deliveryNoteNumber, `%${term}%`),
            ilike(sql`${orders.rawPayload}::text`, `%${term}%`)
          )
        }
        
        // Support searching for refunded states via text input
        if (term.includes('erstattet') && refunds) {
          if (term === 'teilerstattet' || term.includes('teil')) {
            if (refunds.partiallyRefundedIds.length > 0) searchConditions.push(inArray(orders.id, refunds.partiallyRefundedIds))
          } else {
            if (refunds.fullyRefundedIds.length > 0) searchConditions.push(inArray(orders.id, refunds.fullyRefundedIds))
          }
        }
        
        return or(...searchConditions)!
      })
      
      whereConditions.push(and(...allTermConditions)!)
    }
  }

  if (status !== 'all') {
    if (status === 'archived') {
      // Handled in whereConditions via isArchivedView
    } else if (status === 'refunded' && refunds) {
      if (refunds.fullyRefundedIds.length > 0) {
        whereConditions.push(inArray(orders.id, refunds.fullyRefundedIds))
      } else {
        whereConditions.push(sql`1=0`)
      }
    } else if (status === 'partially_refunded' && refunds) {
      if (refunds.partiallyRefundedIds.length > 0) {
        whereConditions.push(inArray(orders.id, refunds.partiallyRefundedIds))
      } else {
        whereConditions.push(sql`1=0`)
      }
    } else if (status === 'marketplace_failed') {
      whereConditions.push(eq(orders.marketplaceConfirmationStatus, 'failed'))
    } else {
      whereConditions.push(eq(orders.status, status as any))
    }
  }
  if (shippingStatus !== 'all') {
    whereConditions.push(eq(orders.shippingStatus, shippingStatus as any))
  }
  if (country !== 'all') {
    // simplified country filtering for demo
    whereConditions.push(ilike(orders.shippingCountry, `${country}%`))
  }
  if (marketplace !== 'all') {
    if (marketplace === 'group_direct') {
      whereConditions.push(inArray(orders.marketplace, ['otto', 'aboutyou', 'shopify', 'kaufland', 'ebay', 'amazon', 'etsy', 'galaxus']))
    } else if (marketplace === 'group_decathlon') {
      whereConditions.push(
        or(
          inArray(orders.marketplace, ['mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_custom']),
          ilike(orders.marketplace, 'decathlon %')
        )!
      )
    } else if (marketplace === 'group_secret_sales') {
      whereConditions.push(
        or(
          ilike(orders.marketplace, '%secret sales%'),
          eq(orders.marketplace, 'loom'),
          ilike(orders.marketplace, 'loom_%')
        )!
      )
    } else if (marketplace === 'group_other') {
      whereConditions.push(
        and(
          notInArray(orders.marketplace, ['otto', 'aboutyou', 'shopify', 'kaufland', 'ebay', 'amazon', 'etsy', 'galaxus', 'loom', 'mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_custom']),
          sql`${orders.marketplace} NOT ILIKE 'decathlon %'`,
          sql`${orders.marketplace} NOT ILIKE 'loom_%'`,
          sql`${orders.marketplace} NOT ILIKE '%secret sales%'`
        )!
      )
    } else if (marketplace === 'manual') {
      whereConditions.push(eq(orders.marketplace, 'manual'))
    } else if (marketplace.startsWith('display_decathlon')) {
      const parts = marketplace.split(' ')
      if (parts.length > 1) {
        const countryCode = parts[1].trim()
        whereConditions.push(
          or(
            and(
              inArray(orders.marketplace, ['mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_custom']),
              ilike(orders.shippingCountry, `${countryCode}%`)
            ),
            ilike(orders.marketplace, `decathlon ${countryCode}%`)
          )!
        )
      } else {
        whereConditions.push(
          or(
            inArray(orders.marketplace, ['mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_custom']),
            ilike(orders.marketplace, 'decathlon %')
          )!
        )
      }
    } else if (marketplace.startsWith('display_')) {
      const mpName = marketplace.replace('display_', '').trim()
      whereConditions.push(ilike(orders.marketplace, `%${mpName}%`))
    } else {
      whereConditions.push(eq(orders.marketplace, marketplace as any))
    }
  }

  // Calculate top-level stats
  const [statsRows, archivedCountRow] = await Promise.all([
    db.select({
      status: orders.status,
      count: sql<number>`count(*)`
    }).from(orders).where(and(...[
      eq(orders.companyId, auth.activeCompanyId),
      eq(orders.isArchived, false),
      ne(orders.status, 'draft')
    ])).groupBy(orders.status),
    db.select({ count: sql<number>`count(*)` })
      .from(orders)
      .where(and(
        eq(orders.companyId, auth.activeCompanyId),
        eq(orders.isArchived, true),
        ne(orders.status, 'draft')
      ))
  ])

  const archivedCount = Number(archivedCountRow[0]?.count || 0)

  const stats = {
    total: statsRows.reduce((sum, r) => sum + Number(r.count), 0),
    pending: statsRows.find(r => r.status === 'pending')?.count || 0,
    processing: statsRows.find(r => r.status === 'processing')?.count || 0,
    laterShipment: statsRows.find(r => r.status === 'later_shipment')?.count || 0,
    shipped: statsRows.find(r => r.status === 'shipped')?.count || 0,
    cancelled: statsRows.find(r => r.status === 'cancelled')?.count || 0,
    archived: archivedCount,
  }

  // Total count for pagination
  const [totalCountRow] = await db.select({ count: sql<number>`count(*)` })
    .from(orders)
    .where(and(...whereConditions))

  const totalOrdersCount = Number(totalCountRow.count)

  // Order By
  const getSortDate = () => sql`COALESCE(${orders.marketplacePurchaseDate}, ${orders.createdAt})`
  let orderBy = desc(getSortDate()) as any
  if (sortField && sortDirection) {
    const dir = sortDirection === 'asc' ? asc : desc
    switch (sortField) {
      case 'bestelldatum': orderBy = dir(getSortDate()) as any; break;
      case 'marketplace': orderBy = dir(orders.marketplace); break;
      case 'status': orderBy = dir(orders.status); break;
      case 'kunde': orderBy = dir(orders.buyerName); break;
      case 'umsatz': orderBy = dir(orders.totalAmount); break;
      case 'versanddatum':
        orderBy = dir(sql`COALESCE(
          ${orders.scheduledShipmentDate},
          CASE WHEN ${orders.status} = 'shipped' THEN ${orders.updatedAt} ELSE NULL END,
          CASE WHEN ${orders.rawPayload}->'positionItems'->0->>'expectedDeliveryDate' ~ '^\\d{4}-\\d{2}-\\d{2}'
               THEN (${orders.rawPayload}->'positionItems'->0->>'expectedDeliveryDate')::timestamptz ELSE NULL END,
          CASE WHEN ${orders.rawPayload}->>'LatestShipDate' ~ '^\\d{4}-\\d{2}-\\d{2}'
               THEN (${orders.rawPayload}->>'LatestShipDate')::timestamptz ELSE NULL END,
          CASE WHEN ${orders.rawPayload}->>'shipping_deadline' ~ '^\\d{4}-\\d{2}-\\d{2}'
               THEN (${orders.rawPayload}->>'shipping_deadline')::timestamptz ELSE NULL END,
          ${orders.updatedAt}
        )`) as any;
        break;
    }
  }

  // Fetch paginated base orders, integrations, and unique countries in parallel
  const [baseOrders, hermesIntegration, integrations, uniqueCountriesRows] = await Promise.all([
    db.select().from(orders).where(
      and(...whereConditions)
    )
    .orderBy(orderBy)
    .limit(pageSize)
    .offset((page - 1) * pageSize),
    db.query.marketplaceIntegrations.findFirst({
      where: and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'hermes')
      )
    }),
    db.query.marketplaceIntegrations.findMany({
      where: and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.isActive, true)
      )
    }),
    db.select({ marketplace: orders.marketplace, country: orders.shippingCountry })
      .from(orders)
      .where(eq(orders.companyId, auth.activeCompanyId))
      .groupBy(orders.marketplace, orders.shippingCountry)
  ])

  const allUniqueCountries = Array.from(new Set(uniqueCountriesRows.map(r => {
    const raw = (r.country || '').toUpperCase()
    const iso3to2: Record<string, string> = {
      DEU: 'DE', AUT: 'AT', CHE: 'CH', FRA: 'FR', NLD: 'NL',
      BEL: 'BE', POL: 'PL', CZE: 'CZ', SVK: 'SK', LUX: 'LU',
      ITA: 'IT', ESP: 'ES', GBR: 'GB', USA: 'US', CHN: 'CN',
    }
    return raw.length === 3 ? (iso3to2[raw] ?? raw.slice(0, 2)) : raw
  }))).filter(Boolean).sort()

  const allUniqueMarketplaceCountries = uniqueCountriesRows.map(r => ({
    marketplace: r.marketplace,
    country: r.country
  }))

  // Extract IDs for fetching relations ONLY FOR VISIBLE ORDERS
  const orderIds = baseOrders.map(o => o.id)
  const invoiceIds = baseOrders.map(o => o.invoiceId).filter((id): id is string => id !== null)

  // Fetch relations in parallel ONLY for visible orders
  const [items, allInvoices, allLogs, allReturnsLogs] = await Promise.all([
    orderIds.length > 0 ? db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds)) : Promise.resolve([]),
    invoiceIds.length > 0 ? db.select().from(invoices).where(inArray(invoices.id, invoiceIds)) : Promise.resolve([]),
    invoiceIds.length > 0 ? db.select().from(invoiceLogs).where(inArray(invoiceLogs.invoiceId, invoiceIds)) : Promise.resolve([]),
    orderIds.length > 0 ? db.select().from(returnsLog).where(inArray(returnsLog.orderId, orderIds)) : Promise.resolve([])
  ])

  // Stitch them together in memory (O(N) operations, extremely fast)
  const itemsByOrderId = items.reduce((acc, item) => {
    acc[item.orderId] = acc[item.orderId] || []
    acc[item.orderId].push(item)
    return acc
  }, {} as Record<string, any[]>)

  // Fetch product customs data (HS-Code & country of origin) for visible order SKUs
  const visibleSkus = Array.from(
    new Set(
      items
        .map((item) => (item.sku || '').trim())
        .filter((sku) => sku.length > 0 && sku.toUpperCase() !== 'SHIPPING' && sku.toUpperCase() !== 'DISCOUNT')
    )
  )
  const matchedProducts =
    visibleSkus.length > 0
      ? await db
          .select({
            sku: products.sku,
            hsCode: products.hsCode,
            countryOfOrigin: products.countryOfOrigin,
            weight: products.weight,
          })
          .from(products)
          .where(and(eq(products.companyId, auth.activeCompanyId), inArray(products.sku, visibleSkus)))
      : []

  const productCustomsBySku: Record<string, { hsCode: string | null; countryOfOrigin: string | null; weight: number | null }> = {}
  for (const prod of matchedProducts) {
    if (prod.sku) {
      const parsedWeight = prod.weight !== null && prod.weight !== undefined ? Number(prod.weight) : null
      productCustomsBySku[prod.sku.trim().toLowerCase()] = {
        hsCode: prod.hsCode ?? null,
        countryOfOrigin: prod.countryOfOrigin ?? null,
        weight: parsedWeight !== null && Number.isFinite(parsedWeight) && parsedWeight > 0 ? parsedWeight : null,
      }
    }
  }

  const logsByInvoiceId = allLogs.reduce((acc, log) => {
    acc[log.invoiceId] = acc[log.invoiceId] || []
    acc[log.invoiceId].push(log)
    return acc
  }, {} as Record<string, any[]>)

  const returnsByOrderId = allReturnsLogs.reduce((acc, ret) => {
    if (ret.orderId) {
      acc[ret.orderId] = acc[ret.orderId] || []
      acc[ret.orderId].push(ret)
    }
    return acc
  }, {} as Record<string, any[]>)

  const invoiceById = allInvoices.reduce((acc, inv) => {
    acc[inv.id] = inv
    return acc
  }, {} as Record<string, any>)

  const allOrders = baseOrders.map(o => {
    const inv = o.invoiceId ? invoiceById[o.invoiceId] : null
    return {
      ...o,
      items: itemsByOrderId[o.id] || [],
      returns: returnsByOrderId[o.id] || [],
      invoice: inv ? { ...inv, logs: logsByInvoiceId[inv.id] || [] } : null
    }
  })

  const hermesConfig = hermesIntegration?.metadata as HermesConfig | null
  const defaultParcelClass = hermesConfig?.defaultParcelClass ?? 'XS'
  const customMiraklIntegrations = integrations.filter(i => i.type === 'mirakl_custom')
  const loomIntegrations = integrations.filter(i => i.type === 'loom')
  
  const dhlIntegration = integrations.find(i => i.type === 'dhl')
  const dhlConfig = dhlIntegration?.metadata as DhlConfig | null

  const dpdIntegration = integrations.find(i => i.type === 'dpd')
  const dpdConfig = dpdIntegration ? {
    delisId: dpdIntegration.clientId || undefined,
    defaultWeight: (dpdIntegration.metadata as any)?.defaultWeight ?? 1.0,
    labelFormat: (dpdIntegration.metadata as any)?.labelFormat ?? 'A6',
  } : null
  const hasDpdIntegration = Boolean(dpdIntegration && dpdIntegration.clientId)

  const hasOttoIntegration = integrations.some(i => i.type === 'otto' && i.clientId)
  const hasDecathlonIntegration = integrations.some(i => i.type === 'mirakl_decathlon' && i.clientId)
  const hasAmazonIntegration = integrations.some(i => i.type === 'amazon' && i.refreshToken)
  const shopifyIntegrations = integrations.filter(i => i.type === 'shopify' && i.accessToken)
  const hasShopifyIntegration = shopifyIntegrations.length > 0
  const hasKauflandIntegration = integrations.some(i => i.type === 'kaufland' && i.clientId && i.clientSecret)
  const hasEbayIntegration = integrations.some(i => i.type === 'ebay' && i.refreshToken)
  const hasAboutYouIntegration = integrations.some(i => i.type === 'aboutyou' && i.apiKey)
  const hasEtsyIntegration = integrations.some(i => i.type === 'etsy' && i.accessToken)
  const hasGalaxusIntegration = integrations.some(i => i.type === 'galaxus' && i.clientId)
 
  // Optimize payload size for Client Component
  const optimizedOrders = allOrders.map(order => {
    const raw = order.rawPayload as any
    const resolvedBilling = resolveBillingAddress(order)
    const resolvedShippingState = resolveShippingState(order)
    const resolvedCustomsItems = resolveOrderCustomsOverrides(order.rawPayload)

    // Normalize displayed item pricing for stale eBay or Shopify orders (skip if manually overridden e.g. EU B2B 0% VAT)
    let displayItems = order.items
    let displaySubtotal = order.subtotalAmount
    let displayTax = order.taxAmount
    if (!raw?.manualTaxOverride) {
      if (order.marketplace === 'ebay') {
        const reconciled = computeReconciledEbayOrderItems(order)
        if (reconciled) {
          const fixedById = new Map(reconciled.updates.map((u) => [u.item.id, u.netUnit.toFixed(4)]))
          if (reconciled.rawDeliveryCost > 0 && reconciled.existingShippingItem) {
            fixedById.set(reconciled.existingShippingItem.id, reconciled.shippingNetUnit.toFixed(4))
          }
          if (reconciled.rawOrderDiscount < -0.001 && reconciled.existingDiscountItem) {
            fixedById.set(reconciled.existingDiscountItem.id, reconciled.discountNetUnit.toFixed(4))
          }

          displayItems = order.items
            .filter((item: any) => {
              const upper = (item.sku || '').trim().toUpperCase()
              if (upper === 'SHIPPING' && !(reconciled.rawDeliveryCost > 0)) return false
              if (upper === 'DISCOUNT' && !(reconciled.rawOrderDiscount < -0.001)) return false
              return true
            })
            .map((item: any) => {
              const fixedUnit = fixedById.get(item.id)
              return fixedUnit ? { ...item, unitPrice: fixedUnit } : item
            })

          if (reconciled.rawDeliveryCost > 0 && !reconciled.existingShippingItem) {
            displayItems.push({
              id: `reconciled-${order.id}-shipping`,
              orderId: order.id,
              companyId: order.companyId,
              position: String(displayItems.length),
              sku: 'SHIPPING',
              asin: null,
              title: 'Versandkosten',
              quantity: '1.00',
              unitPrice: reconciled.shippingNetUnit.toFixed(4),
              taxRate: reconciled.shippingTaxRate.toFixed(4),
            } as any)
          }

          if (reconciled.rawOrderDiscount < -0.001 && !reconciled.existingDiscountItem) {
            displayItems.push({
              id: `reconciled-${order.id}-discount`,
              orderId: order.id,
              companyId: order.companyId,
              position: String(displayItems.length),
              sku: 'DISCOUNT',
              asin: null,
              title: 'Rabatt',
              quantity: '1.00',
              unitPrice: reconciled.discountNetUnit.toFixed(4),
              taxRate: reconciled.discountTaxRate.toFixed(4),
            } as any)
          }

          displaySubtotal = reconciled.subtotalAmount.toFixed(2)
          displayTax = reconciled.taxAmount.toFixed(2)
        }
      } else if (order.marketplace === 'shopify') {
        const reconciled = computeReconciledShopifyOrderItems(order)
        if (reconciled) {
          displayItems = reconciled.items.map((item, idx) => ({
            id: `reconciled-${order.id}-${idx}`,
            orderId: order.id,
            companyId: order.companyId,
            position: String(idx),
            sku: item.sku,
            asin: null,
            title: item.title,
            quantity: item.quantity.toFixed(2),
            unitPrice: item.netUnit.toFixed(4),
            taxRate: item.taxRate.toFixed(4),
          })) as any
          displaySubtotal = reconciled.subtotalAmount.toFixed(2)
          displayTax = reconciled.taxAmount.toFixed(2)
        }
      } else if (order.marketplace === 'amazon') {
        const reconciled = computeReconciledAmazonOrderItems(order)
        if (reconciled) {
          displayItems = reconciled.items.map((item, idx) => ({
            id: `reconciled-${order.id}-${idx}`,
            orderId: order.id,
            companyId: order.companyId,
            position: String(idx),
            sku: item.sku,
            asin: item.asin || null,
            title: item.title,
            quantity: item.quantity.toFixed(2),
            unitPrice: item.netUnit.toFixed(4),
            taxRate: item.taxRate.toFixed(4),
          })) as any
          displaySubtotal = reconciled.subtotalAmount.toFixed(2)
          displayTax = reconciled.taxAmount.toFixed(2)
        }
      }
    }

    let strippedPayload = null
    if (raw) {
      strippedPayload = {
        orderNumber: raw.orderNumber,
        name: raw.name,
        financial_status: raw.financial_status,
        manualTaxOverride: raw.manualTaxOverride,
        manualMetadata: raw.manualMetadata
          ? {
              taxOption: raw.manualMetadata.taxOption,
              recipientVatId: raw.manualMetadata.recipientVatId,
              customText: raw.manualMetadata.customText,
            }
          : undefined,
        manualBillingAddress: raw.manualBillingAddress || resolvedBilling,
        invoiceAddress: raw.invoiceAddress,
        customer: raw.customer
          ? {
              billing_address: raw.customer.billing_address,
              vat_number: raw.customer.vat_number,
            }
          : undefined,
        rawOrder: raw.rawOrder?.BuyerTaxInfo
          ? { BuyerTaxInfo: raw.rawOrder.BuyerTaxInfo }
          : undefined,
        billing_street: raw.billing_street,
        billing_zip_code: raw.billing_zip_code,
        billing_city: raw.billing_city,
        billing_country_code: raw.billing_country_code,
        positionItems: raw.positionItems, // Required for OttoRefundModal
        ...(resolvedShippingState ? { shippingState: resolvedShippingState } : {}),
        ...(resolvedCustomsItems.length > 0 ? { customsItems: resolvedCustomsItems } : {}),
      }
    } else if (resolvedBilling || resolvedShippingState || resolvedCustomsItems.length > 0) {
      strippedPayload = {
        ...(resolvedBilling ? { manualBillingAddress: resolvedBilling } : {}),
        ...(resolvedShippingState ? { shippingState: resolvedShippingState } : {}),
        ...(resolvedCustomsItems.length > 0 ? { customsItems: resolvedCustomsItems } : {}),
      }
    }
    return {
      ...order,
      items: displayItems,
      subtotalAmount: displaySubtotal,
      taxAmount: displayTax,
      rawPayload: strippedPayload,
      labelUrl: order.labelUrl ? 'EXISTS' : null,
      returnLabelUrl: order.returnLabelUrl ? 'EXISTS' : null,
    }
  })

  if (!refunds) {
    refunds = await refundStatsPromise;
  }

  return (
    <div className="max-w-[1600px] mx-auto">
      <header className="mb-8">
        <div className="flex justify-between items-start">
          <div>
            <h2 className="text-3xl font-bold text-gray-900">Bestellungen</h2>
            <p className="text-gray-500 mt-2">Alle importierten Bestellungen im Überblick.</p>
          </div>
          <ManufacturerCsvDialog />
        </div>
        
        <div className="mt-6 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 xl:grid-cols-9 gap-3">
          <Link href="/orders" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'all' && !isArchivedView ? 'border-blue-500 ring-2 ring-blue-100 bg-blue-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Gesamt</span>
            <span className="text-2xl font-bold text-gray-900">{stats.total}</span>
          </Link>
          <Link href="/orders?status=pending" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'pending' ? 'border-amber-500 ring-2 ring-amber-100 bg-amber-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Pending</span>
            <span className="text-2xl font-bold text-amber-600">{stats.pending}</span>
          </Link>
          <Link href="/orders?status=processing" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'processing' ? 'border-blue-500 ring-2 ring-blue-100 bg-blue-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Processing</span>
            <span className="text-2xl font-bold text-blue-600">{stats.processing}</span>
          </Link>
          <Link href="/orders?status=later_shipment" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'later_shipment' ? 'border-purple-500 ring-2 ring-purple-100 bg-purple-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Späterer Versand</span>
            <span className="text-2xl font-bold text-purple-600">{stats.laterShipment}</span>
          </Link>
          <Link href="/orders?status=shipped" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'shipped' ? 'border-emerald-500 ring-2 ring-emerald-100 bg-emerald-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Versendet</span>
            <span className="text-2xl font-bold text-emerald-600">{stats.shipped}</span>
          </Link>
          <Link href="/orders?status=cancelled" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'cancelled' ? 'border-red-500 ring-2 ring-red-100 bg-red-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Storniert</span>
            <span className="text-2xl font-bold text-red-600">{stats.cancelled}</span>
          </Link>
          <Link href="/orders?status=refunded" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'refunded' ? 'border-rose-500 ring-2 ring-rose-100 bg-rose-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Erstattet</span>
            <span className="text-2xl font-bold text-rose-600">{refunds.fullyRefundedIds.length}</span>
          </Link>
          <Link href="/orders?status=partially_refunded" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${status === 'partially_refunded' ? 'border-orange-500 ring-2 ring-orange-100 bg-orange-50/20' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Teilerstattet</span>
            <span className="text-2xl font-bold text-orange-600">{refunds.partiallyRefundedIds.length}</span>
          </Link>
          <Link href="/orders?status=archived" className={`bg-white border rounded-xl p-4 flex flex-col justify-center items-center shadow-sm hover:border-gray-300 hover:shadow-md transition-all ${isArchivedView ? 'border-slate-700 ring-2 ring-slate-200 bg-slate-100/60' : 'border-gray-200'}`}>
            <span className="text-sm font-medium text-gray-500">Archiviert</span>
            <span className="text-2xl font-bold text-slate-700">{stats.archived}</span>
          </Link>
        </div>
      </header>

      <ManualImport 
        customMiraklIntegrations={customMiraklIntegrations} 
        loomIntegrations={loomIntegrations}
        shopifyIntegrations={shopifyIntegrations}
        hasKauflandIntegration={hasKauflandIntegration}
        hasEbayIntegration={hasEbayIntegration}
        hasOttoIntegration={hasOttoIntegration}
        hasDecathlonIntegration={hasDecathlonIntegration}
        hasShopifyIntegration={hasShopifyIntegration}
        hasAboutYouIntegration={hasAboutYouIntegration}
        hasEtsyIntegration={hasEtsyIntegration}
        hasAmazonIntegration={hasAmazonIntegration}
        hasGalaxusIntegration={hasGalaxusIntegration}
      />

      <OrdersTable 
        orders={optimizedOrders as any} 
        totalOrdersCount={totalOrdersCount}
        currentPage={page}
        pageSize={pageSize}
        urlParams={{
          search, searchField, marketplace, status, shippingStatus, country, sortField, sortDirection
        }}
        hermesDefaultParcelClass={defaultParcelClass} 
        customMiraklIntegrations={customMiraklIntegrations}
        loomIntegrations={loomIntegrations}
        dhlConfig={dhlConfig}
        dpdConfig={dpdConfig}
        hasDpdIntegration={hasDpdIntegration}
        hasKauflandIntegration={hasKauflandIntegration}
        hasEbayIntegration={hasEbayIntegration}
        hasAboutYouIntegration={hasAboutYouIntegration}
        hasOttoIntegration={hasOttoIntegration}
        hasDecathlonIntegration={hasDecathlonIntegration}
        hasAmazonIntegration={hasAmazonIntegration}
        hasShopifyIntegration={hasShopifyIntegration}
        hasEtsyIntegration={hasEtsyIntegration}
        hasGalaxusIntegration={hasGalaxusIntegration}
        allUniqueCountries={allUniqueCountries}
        allUniqueMarketplaceCountries={allUniqueMarketplaceCountries}
        productCustomsBySku={productCustomsBySku}
      />
    </div>
  )
}
