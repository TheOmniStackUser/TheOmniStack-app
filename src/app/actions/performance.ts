'use server'

import { requireAuth } from '@/lib/session'
import { db } from '@/db/client'
import { orders, orderItems } from '@/db/schema/orders'
import { products, productMappings } from '@/db/schema/products'
import { returnsLog, returnedItems } from '@/db/schema/returns'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { eq, and, ne, gte, lte, sql, inArray } from 'drizzle-orm'
import { SQL_ORDER_COUNTS_AS_REVENUE } from '@/lib/order-filters'
import type { 
  PerformanceFilterOptions, 
  PerformanceAnalyticsResponse, 
  TimelineDataPoint,
  MarketplacePerformanceData,
  ProductPerformanceData,
  ProductDrilldownData,
  TimeRangePreset
} from '@/app/(dashboard)/performance/types'

const CURRENCY_CONVERSION: Record<string, number> = {
  EUR: 1.0,
  CHF: 1.03,
  USD: 0.92,
  GBP: 1.17,
  PLN: 0.23,
  SEK: 0.087,
  DKK: 0.13,
  NOK: 0.087,
  CZK: 0.04,
  HUF: 0.0025,
  RON: 0.20,
  BGN: 0.51,
  TRY: 0.029,
  AUD: 0.60,
  CAD: 0.68,
  JPY: 0.006,
}

function getEurRate(currency?: string | null): number {
  if (!currency) return 1.0
  return CURRENCY_CONVERSION[currency.toUpperCase()] ?? 1.0
}

function getMarketplaceName(id: string): string {
  if (!id) return 'Unbekannt'
  if (id === 'mirakl_decathlon' || id === 'mirakl_decathlon_eu') return 'Decathlon'
  if (id === 'mirakl_mediamarkt') return 'MediaMarkt'
  if (id === 'mirakl_custom') return 'Custom Mirakl'
  if (id === 'amazon') return 'Amazon'
  if (id === 'otto') return 'Otto'
  if (id === 'shopify') return 'Shopify'
  if (id === 'aboutyou') return 'About You'
  if (id === 'kaufland') return 'Kaufland'
  if (id === 'ebay') return 'eBay'
  if (id === 'etsy') return 'Etsy'
  if (id === 'woocommerce') return 'WooCommerce'
  if (id === 'shopware') return 'Shopware'
  if (id === 'galaxus') return 'Galaxus (DE)'
  if (id === 'loom') return 'Secret Sales (Loom)'
  if (id.startsWith('loom_')) return `Loom ${id.slice(5).toUpperCase()}`
  if (id === 'manual') return 'Manuell'
  return id.charAt(0).toUpperCase() + id.slice(1)
}

function calculateDateRange(
  preset: TimeRangePreset,
  customFrom?: string,
  customTo?: string,
  compareFrom?: string,
  compareTo?: string
) {
  const now = new Date()
  const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
  let fromDate: Date
  let toDate: Date = endOfToday

  if (preset === 'today') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
  } else if (preset === '7d') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0)
  } else if (preset === '30d') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0)
  } else if (preset === 'this_month') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)
  } else if (preset === 'last_month') {
    fromDate = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0)
    toDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999)
  } else if (preset === '90d') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 89, 0, 0, 0, 0)
  } else if (preset === 'this_year') {
    fromDate = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0)
  } else if (preset === '365d') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 364, 0, 0, 0, 0)
  } else if (preset === 'all_time') {
    fromDate = new Date(now.getFullYear() - 5, 0, 1, 0, 0, 0, 0)
  } else if (preset === 'custom' && customFrom) {
    fromDate = new Date(customFrom)
    fromDate.setHours(0, 0, 0, 0)
    if (customTo) {
      toDate = new Date(customTo)
      toDate.setHours(23, 59, 59, 999)
    }
  } else {
    // Default 30 days
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0)
  }

  const durationMs = toDate.getTime() - fromDate.getTime()
  let previousToDate = new Date(fromDate.getTime() - 1)
  let previousFromDate = new Date(previousToDate.getTime() - durationMs)

  if (compareFrom) {
    const cf = new Date(compareFrom)
    if (!isNaN(cf.getTime())) {
      cf.setHours(0, 0, 0, 0)
      previousFromDate = cf
      if (compareTo) {
        const ct = new Date(compareTo)
        if (!isNaN(ct.getTime())) {
          ct.setHours(23, 59, 59, 999)
          previousToDate = ct
        } else {
          previousToDate = new Date(previousFromDate.getTime() + durationMs)
        }
      } else {
        previousToDate = new Date(previousFromDate.getTime() + durationMs)
      }
    }
  }

  return { fromDate, toDate, previousFromDate, previousToDate }
}

function calculatePercentChange(current: number, previous: number): number {
  if (previous === 0) {
    return current > 0 ? 100 : 0
  }
  return Number((((current - previous) / previous) * 100).toFixed(1))
}

export async function getPerformanceAnalytics(filters: PerformanceFilterOptions): Promise<PerformanceAnalyticsResponse> {
  const auth = await requireAuth()
  const companyId = auth.activeCompanyId

  const { fromDate, toDate, previousFromDate, previousToDate } = calculateDateRange(
    filters.timeRange, 
    filters.customFrom, 
    filters.customTo,
    filters.compareFrom,
    filters.compareTo
  )

  const selectedMarketplace = filters.marketplace && filters.marketplace !== 'all' ? filters.marketplace : 'all'

  // Fetch all active integrations to list available marketplaces
  const integrationsPromise = db
    .select({ type: marketplaceIntegrations.type, metadata: marketplaceIntegrations.metadata })
    .from(marketplaceIntegrations)
    .where(and(eq(marketplaceIntegrations.companyId, companyId), eq(marketplaceIntegrations.isActive, true)))

  // 1. Fetch current period orders (excludes replacement & 0 EUR orders)
  const currentOrdersWhere = [
    eq(orders.companyId, companyId),
    eq(orders.isArchived, false),
    ne(orders.status, 'draft'),
    SQL_ORDER_COUNTS_AS_REVENUE,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) >= ${fromDate.toISOString()}`,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) <= ${toDate.toISOString()}`,
  ]
  if (selectedMarketplace !== 'all') {
    currentOrdersWhere.push(eq(orders.marketplace, selectedMarketplace))
  }

  const currentOrdersPromise = db
    .select({
      id: orders.id,
      marketplace: orders.marketplace,
      status: orders.status,
      totalAmount: orders.totalAmount,
      subtotalAmount: orders.subtotalAmount,
      taxAmount: orders.taxAmount,
      currency: orders.currency,
      date: sql<string>`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt})`,
    })
    .from(orders)
    .where(and(...currentOrdersWhere))

  // 2. Fetch previous period orders for comparison (excludes replacement & 0 EUR orders)
  const previousOrdersWhere = [
    eq(orders.companyId, companyId),
    eq(orders.isArchived, false),
    ne(orders.status, 'draft'),
    SQL_ORDER_COUNTS_AS_REVENUE,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) >= ${previousFromDate.toISOString()}`,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) <= ${previousToDate.toISOString()}`,
  ]
  if (selectedMarketplace !== 'all') {
    previousOrdersWhere.push(eq(orders.marketplace, selectedMarketplace))
  }

  const previousOrdersPromise = db
    .select({
      id: orders.id,
      totalAmount: orders.totalAmount,
      subtotalAmount: orders.subtotalAmount,
      currency: orders.currency,
      status: orders.status,
      date: sql<string>`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt})`,
    })
    .from(orders)
    .where(and(...previousOrdersWhere))

  // 3. Fetch returns for current period
  const returnsWhere = [
    eq(returnsLog.companyId, companyId),
    gte(returnsLog.scannedAt, fromDate),
    lte(returnsLog.scannedAt, toDate),
  ]
  if (selectedMarketplace !== 'all') {
    returnsWhere.push(eq(returnsLog.marketplace, selectedMarketplace))
  }

  const returnsPromise = db
    .select({
      id: returnsLog.id,
      orderId: returnsLog.orderId,
      marketplace: returnsLog.marketplace,
      status: returnsLog.status,
    })
    .from(returnsLog)
    .where(and(...returnsWhere))

  // 4. Fetch returned items by SKU for product return counts
  const returnedItemsPromise = db
    .select({
      skuOrProductName: returnedItems.skuOrProductName,
      quantity: returnedItems.quantity,
    })
    .from(returnedItems)
    .innerJoin(returnsLog, eq(returnedItems.returnLogId, returnsLog.id))
    .where(and(...returnsWhere))

  // 5. Fetch central products catalog for stock and titles
  const productsPromise = db
    .select({
      id: products.id,
      sku: products.sku,
      title: products.title,
      currentStock: products.currentStock,
    })
    .from(products)
    .where(eq(products.companyId, companyId))

  // 5b. Fetch product mappings to link marketplace listings to central catalog products
  const productMappingsPromise = db
    .select({
      productId: productMappings.productId,
      marketplaceSku: productMappings.marketplaceSku,
    })
    .from(productMappings)
    .where(eq(productMappings.companyId, companyId))

  // 6. Fetch previous year (N-1) orders for YoY comparison
  const prevYearFromDate = new Date(fromDate.getFullYear() - 1, fromDate.getMonth(), fromDate.getDate(), 0, 0, 0, 0)
  const prevYearToDate = new Date(toDate.getFullYear() - 1, toDate.getMonth(), toDate.getDate(), 23, 59, 59, 999)

  const prevYearOrdersWhere = [
    eq(orders.companyId, companyId),
    eq(orders.isArchived, false),
    ne(orders.status, 'draft'),
    ne(orders.status, 'cancelled'),
    SQL_ORDER_COUNTS_AS_REVENUE,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) >= ${prevYearFromDate.toISOString()}`,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) <= ${prevYearToDate.toISOString()}`,
  ]
  if (selectedMarketplace !== 'all') {
    prevYearOrdersWhere.push(eq(orders.marketplace, selectedMarketplace))
  }

  const prevYearOrdersPromise = db
    .select({
      id: orders.id,
      totalAmount: orders.totalAmount,
      currency: orders.currency,
      date: sql<string>`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt})`,
    })
    .from(orders)
    .where(and(...prevYearOrdersWhere))

  // 7. Fetch previous 2nd year (N-2) orders for multi-year comparison
  const prevYear2FromDate = new Date(fromDate.getFullYear() - 2, fromDate.getMonth(), fromDate.getDate(), 0, 0, 0, 0)
  const prevYear2ToDate = new Date(toDate.getFullYear() - 2, toDate.getMonth(), toDate.getDate(), 23, 59, 59, 999)

  const prevYear2OrdersWhere = [
    eq(orders.companyId, companyId),
    eq(orders.isArchived, false),
    ne(orders.status, 'draft'),
    ne(orders.status, 'cancelled'),
    SQL_ORDER_COUNTS_AS_REVENUE,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) >= ${prevYear2FromDate.toISOString()}`,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) <= ${prevYear2ToDate.toISOString()}`,
  ]
  if (selectedMarketplace !== 'all') {
    prevYear2OrdersWhere.push(eq(orders.marketplace, selectedMarketplace))
  }

  const prevYear2OrdersPromise = db
    .select({
      id: orders.id,
      totalAmount: orders.totalAmount,
      currency: orders.currency,
      date: sql<string>`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt})`,
    })
    .from(orders)
    .where(and(...prevYear2OrdersWhere))

  const [
    integrations,
    currentOrders,
    previousOrders,
    returnsList,
    returnedItemsList,
    productsList,
    productMappingsList,
    prevYearOrders,
    prevYear2Orders
  ] = await Promise.all([
    integrationsPromise,
    currentOrdersPromise,
    previousOrdersPromise,
    returnsPromise,
    returnedItemsPromise,
    productsPromise,
    productMappingsPromise,
    prevYearOrdersPromise,
    prevYear2OrdersPromise
  ])

  // Get order IDs from current period to fetch item details
  const currentOrderIds = currentOrders.filter(o => o.status !== 'cancelled').map(o => o.id)
  
  let currentOrderItems: {
    orderId: string
    sku: string | null
    title: string
    quantity: string
    unitPrice: string
  }[] = []

  if (currentOrderIds.length > 0) {
    // Fetch order items in batches if large
    const chunkSize = 2000
    for (let i = 0; i < currentOrderIds.length; i += chunkSize) {
      const chunk = currentOrderIds.slice(i, i + chunkSize)
      const itemsChunk = await db
        .select({
          orderId: orderItems.orderId,
          sku: orderItems.sku,
          title: orderItems.title,
          quantity: orderItems.quantity,
          unitPrice: orderItems.unitPrice,
        })
        .from(orderItems)
        .where(inArray(orderItems.orderId, chunk))
      
      currentOrderItems.push(...itemsChunk)
    }
  }

  // Also fetch item count for previous period to calculate units change
  const previousNonCancelledOrderIds = previousOrders.filter(o => o.status !== 'cancelled').map(o => o.id)
  let previousUnitsSold = 0
  if (previousNonCancelledOrderIds.length > 0) {
    const prevItemsChunk = await db
      .select({
        totalQuantity: sql<number>`coalesce(sum(${orderItems.quantity}::numeric), 0)::float`
      })
      .from(orderItems)
      .where(inArray(orderItems.orderId, previousNonCancelledOrderIds))
    previousUnitsSold = prevItemsChunk[0]?.totalQuantity || 0
  }

  // --- Aggregate Current Period Overview ---
  let currentTotalRev = 0
  let currentNetRev = 0
  let currentTax = 0
  let currentOrdersCount = 0
  let currentShippedCount = 0
  let currentPendingCount = 0
  let currentInvoicedCount = 0
  let currentCancelledCount = 0

  for (const o of currentOrders) {
    const isCancelled = o.status === 'cancelled'
    const rate = getEurRate(o.currency)
    const total = (parseFloat(o.totalAmount || '0') || 0) * rate
    const subtotal = (parseFloat(o.subtotalAmount || '0') || 0) * rate
    const tax = (parseFloat(o.taxAmount || '0') || 0) * rate

    if (isCancelled) {
      currentCancelledCount++
    } else {
      currentOrdersCount++
      currentTotalRev += total
      currentNetRev += subtotal
      currentTax += tax

      if (o.status === 'shipped') currentShippedCount++
      else if (o.status === 'pending') currentPendingCount++
      else if (o.status === 'invoiced' || o.status === 'processing' || o.status === 'later_shipment') currentInvoicedCount++
    }
  }

  // Previous Period Overview
  let prevTotalRev = 0
  let prevNetRev = 0
  let prevOrdersCount = 0

  for (const o of previousOrders) {
    if (o.status !== 'cancelled') {
      const rate = getEurRate(o.currency)
      const total = (parseFloat(o.totalAmount || '0') || 0) * rate
      const subtotal = (parseFloat(o.subtotalAmount || '0') || 0) * rate
      prevOrdersCount++
      prevTotalRev += total
      prevNetRev += subtotal
    }
  }

  // Units sold calculation
  let currentUnitsSold = 0
  for (const item of currentOrderItems) {
    currentUnitsSold += parseFloat(item.quantity || '0') || 0
  }

  const currentAOV = currentOrdersCount > 0 ? currentTotalRev / currentOrdersCount : 0
  const prevAOV = prevOrdersCount > 0 ? prevTotalRev / prevOrdersCount : 0

  const totalAllOrders = currentOrdersCount + currentCancelledCount
  const cancelledRate = totalAllOrders > 0 ? Number(((currentCancelledCount / totalAllOrders) * 100).toFixed(1)) : 0
  const returnedCount = returnsList.length
  const returnRate = currentOrdersCount > 0 ? Number(((returnedCount / currentOrdersCount) * 100).toFixed(1)) : 0

  // --- Construct Timeline ---
  const dailyMap: Record<string, { revenue: number; orders: number; units: number }> = {}

  // Pre-populate days in range so that graph has continuous dates
  const cur = new Date(fromDate)
  while (cur <= toDate) {
    const key = cur.toISOString().split('T')[0]
    dailyMap[key] = { revenue: 0, orders: 0, units: 0 }
    cur.setDate(cur.getDate() + 1)
  }

  const orderDateMap = new Map<string, string>()
  for (const o of currentOrders) {
    if (o.status !== 'cancelled') {
      const dayKey = new Date(o.date).toISOString().split('T')[0]
      orderDateMap.set(o.id, dayKey)
      if (dailyMap[dayKey]) {
        dailyMap[dayKey].revenue += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
        dailyMap[dayKey].orders += 1
      }
    }
  }

  for (const item of currentOrderItems) {
    const dayKey = orderDateMap.get(item.orderId)
    if (dayKey && dailyMap[dayKey]) {
      dailyMap[dayKey].units += parseFloat(item.quantity || '0') || 0
    }
  }

  // Aggregate previous period daily values
  const prevPeriodDailyMap: Record<string, { revenue: number; orders: number }> = {}
  for (const o of previousOrders) {
    if (o.status !== 'cancelled') {
      const dayKey = new Date(o.date).toISOString().split('T')[0]
      if (!prevPeriodDailyMap[dayKey]) prevPeriodDailyMap[dayKey] = { revenue: 0, orders: 0 }
      prevPeriodDailyMap[dayKey].revenue += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
      prevPeriodDailyMap[dayKey].orders += 1
    }
  }

  // Aggregate previous year (N-1) daily values
  const prevYearDailyMap: Record<string, { revenue: number; orders: number }> = {}
  for (const o of prevYearOrders) {
    const dayKey = new Date(o.date).toISOString().split('T')[0]
    if (!prevYearDailyMap[dayKey]) prevYearDailyMap[dayKey] = { revenue: 0, orders: 0 }
    prevYearDailyMap[dayKey].revenue += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
    prevYearDailyMap[dayKey].orders += 1
  }

  // Aggregate previous 2nd year (N-2) daily values
  const prevYear2DailyMap: Record<string, { revenue: number; orders: number }> = {}
  for (const o of prevYear2Orders) {
    const dayKey = new Date(o.date).toISOString().split('T')[0]
    if (!prevYear2DailyMap[dayKey]) prevYear2DailyMap[dayKey] = { revenue: 0, orders: 0 }
    prevYear2DailyMap[dayKey].revenue += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
    prevYear2DailyMap[dayKey].orders += 1
  }

  const sortedDays = Object.keys(dailyMap).sort()
  const prevPeriodStartMs = new Date(
    previousFromDate.getFullYear(),
    previousFromDate.getMonth(),
    previousFromDate.getDate()
  ).getTime()

  const timeline: TimelineDataPoint[] = sortedDays.map((key, idx) => {
      const parts = key.split('-')
      const y = parseInt(parts[0], 10)
      const m = parseInt(parts[1], 10)
      const dNum = parseInt(parts[2], 10)
      const d = new Date(y, m - 1, dNum)
      const label = d.toLocaleDateString('de-DE', { day: '2-digit', month: 'short' })

      // Corresponding day in previous/comparison period (aligned by day offset idx)
      const ppDateObj = new Date(prevPeriodStartMs + idx * 86400000)
      const prevPeriodKey = ppDateObj.toISOString().split('T')[0]
      const pp = prevPeriodDailyMap[prevPeriodKey]

      // Exact date minus 1 year and 2 years (handling Feb 29 for leap years)
      let prevDay = dNum
      if (m === 2 && dNum === 29) prevDay = 28
      const prevYearKey = `${y - 1}-${String(m).padStart(2, '0')}-${String(prevDay).padStart(2, '0')}`
      const prevYear2Key = `${y - 2}-${String(m).padStart(2, '0')}-${String(prevDay).padStart(2, '0')}`

      const py = prevYearDailyMap[prevYearKey]
      const py2 = prevYear2DailyMap[prevYear2Key]

      return {
        date: key,
        label,
        revenue: Number(dailyMap[key].revenue.toFixed(2)),
        orders: dailyMap[key].orders,
        units: Math.round(dailyMap[key].units),
        prevPeriodDate: prevPeriodKey,
        prevPeriodRevenue: pp ? Number(pp.revenue.toFixed(2)) : 0,
        prevPeriodOrders: pp ? pp.orders : 0,
        prevYearDate: prevYearKey,
        prevYearRevenue: py ? Number(py.revenue.toFixed(2)) : 0,
        prevYearOrders: py ? py.orders : 0,
        prevYear2Date: prevYear2Key,
        prevYear2Revenue: py2 ? Number(py2.revenue.toFixed(2)) : 0,
        prevYear2Orders: py2 ? py2.orders : 0
      }
    })

  // --- Aggregate Marketplace Performance ---
  const mpMap: Record<string, {
    revenue: number
    orderCount: number
    unitsSold: number
    cancelledCount: number
    returnedCount: number
  }> = {}

  const orderMarketplaceMap = new Map<string, string>()

  for (const o of currentOrders) {
    const mp = o.marketplace || 'manual'
    orderMarketplaceMap.set(o.id, mp)
    if (!mpMap[mp]) {
      mpMap[mp] = { revenue: 0, orderCount: 0, unitsSold: 0, cancelledCount: 0, returnedCount: 0 }
    }

    if (o.status === 'cancelled') {
      mpMap[mp].cancelledCount++
    } else {
      mpMap[mp].orderCount++
      mpMap[mp].revenue += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
    }
  }

  for (const item of currentOrderItems) {
    const mp = orderMarketplaceMap.get(item.orderId)
    if (mp && mpMap[mp]) {
      mpMap[mp].unitsSold += parseFloat(item.quantity || '0') || 0
    }
  }

  for (const ret of returnsList) {
    const mp = ret.marketplace || 'manual'
    if (mpMap[mp]) {
      mpMap[mp].returnedCount++
    }
  }

  const marketplaces: MarketplacePerformanceData[] = Object.keys(mpMap).map(mp => {
    const data = mpMap[mp]
    const mpTotalOrders = data.orderCount + data.cancelledCount
    const cancelRate = mpTotalOrders > 0 ? Number(((data.cancelledCount / mpTotalOrders) * 100).toFixed(1)) : 0
    const mpReturnRate = data.orderCount > 0 ? Number(((data.returnedCount / data.orderCount) * 100).toFixed(1)) : 0
    const aov = data.orderCount > 0 ? Number((data.revenue / data.orderCount).toFixed(2)) : 0
    const revShare = currentTotalRev > 0 ? Number(((data.revenue / currentTotalRev) * 100).toFixed(1)) : 0
    const ordShare = currentOrdersCount > 0 ? Number(((data.orderCount / currentOrdersCount) * 100).toFixed(1)) : 0

    return {
      marketplace: mp,
      name: getMarketplaceName(mp),
      revenue: Number(data.revenue.toFixed(2)),
      revenueShare: revShare,
      orderCount: data.orderCount,
      orderShare: ordShare,
      unitsSold: Math.round(data.unitsSold),
      averageOrderValue: aov,
      cancelledCount: data.cancelledCount,
      cancelRate,
      returnedCount: data.returnedCount,
      returnRate: mpReturnRate,
    }
  }).sort((a, b) => b.revenue - a.revenue)

  // --- Aggregate Product Performance (grouped by central catalog product where mapped) ---
  const catalogProductById = new Map(productsList.map(p => [p.id, p]))
  const catalogProductBySku = new Map(productsList.map(p => [p.sku.trim().toLowerCase(), p]))

  // Map marketplaceSku (case-insensitive) to central product
  const marketplaceSkuToCentralProduct = new Map<string, typeof productsList[0]>()
  // For each central product ID, set of all associated SKUs (central SKU + mapped marketplace SKUs)
  const productAllSkusMap = new Map<string, Set<string>>()

  for (const p of productsList) {
    const s = new Set<string>()
    if (p.sku) s.add(p.sku.trim())
    productAllSkusMap.set(p.id, s)
  }

  for (const m of productMappingsList) {
    const central = catalogProductById.get(m.productId)
    if (central && m.marketplaceSku) {
      const cleanSku = m.marketplaceSku.trim()
      marketplaceSkuToCentralProduct.set(cleanSku.toLowerCase(), central)
      let skus = productAllSkusMap.get(m.productId)
      if (!skus) {
        skus = new Set()
        productAllSkusMap.set(m.productId, skus)
      }
      skus.add(cleanSku)
    }
  }

  // Helper to find central product for any SKU
  const resolveCentralProduct = (sku: string) => {
    const clean = sku.trim().toLowerCase()
    return marketplaceSkuToCentralProduct.get(clean) || catalogProductBySku.get(clean) || null
  }

  const productMap: Record<string, {
    key: string
    sku: string
    title: string
    catalogProduct: typeof productsList[0] | null
    unitsSold: number
    revenue: number
    orderIds: Set<string>
    marketplaces: Set<string>
  }> = {}

  for (const item of currentOrderItems) {
    const rawSku = (item.sku || 'SKU-OHNE').trim()
    const qty = parseFloat(item.quantity || '0') || 0
    const price = parseFloat(item.unitPrice || '0') || 0
    const lineTotal = qty * price

    const central = resolveCentralProduct(rawSku)
    const groupKey = central ? `prod_${central.id}` : `raw_${rawSku.toLowerCase()}`

    if (!productMap[groupKey]) {
      productMap[groupKey] = {
        key: groupKey,
        sku: central ? central.sku : rawSku,
        title: central ? central.title : (item.title || rawSku),
        catalogProduct: central,
        unitsSold: 0,
        revenue: 0,
        orderIds: new Set(),
        marketplaces: new Set()
      }
    }

    productMap[groupKey].unitsSold += qty
    productMap[groupKey].revenue += lineTotal
    productMap[groupKey].orderIds.add(item.orderId)
    const mp = orderMarketplaceMap.get(item.orderId)
    if (mp) productMap[groupKey].marketplaces.add(mp)
  }

  // Returns per group (matching central product or raw SKU)
  const returnCountByGroupKey: Record<string, number> = {}
  for (const retItem of returnedItemsList) {
    const rawSku = (retItem.skuOrProductName || '').trim()
    if (!rawSku) continue
    const central = resolveCentralProduct(rawSku)
    const groupKey = central ? `prod_${central.id}` : `raw_${rawSku.toLowerCase()}`
    returnCountByGroupKey[groupKey] = (returnCountByGroupKey[groupKey] || 0) + (retItem.quantity || 1)
  }

  const productsData: ProductPerformanceData[] = Object.keys(productMap).map(groupKey => {
    const item = productMap[groupKey]
    const central = item.catalogProduct
    const stock = central?.currentStock !== undefined && central?.currentStock !== null
      ? parseInt(central.currentStock, 10)
      : null
    
    let stockStatus: 'in_stock' | 'low_stock' | 'out_of_stock' | 'untracked' = 'untracked'
    if (stock !== null) {
      if (stock <= 0) stockStatus = 'out_of_stock'
      else if (stock <= 5) stockStatus = 'low_stock'
      else stockStatus = 'in_stock'
    }

    const retCount = returnCountByGroupKey[groupKey] || 0
    const retRate = item.unitsSold > 0 ? Number(((retCount / item.unitsSold) * 100).toFixed(1)) : 0
    const avgPrice = item.unitsSold > 0 ? Number((item.revenue / item.unitsSold).toFixed(2)) : 0

    // Collect all mapped SKUs for search
    const allSkus = central ? Array.from(productAllSkusMap.get(central.id) || []) : [item.sku]
    const mappingSkus = allSkus.join(' ')

    return {
      sku: item.sku,
      title: item.title,
      mappingSkus,
      unitsSold: Math.round(item.unitsSold),
      revenue: Number(item.revenue.toFixed(2)),
      averagePrice: avgPrice,
      orderCount: item.orderIds.size,
      returnCount: retCount,
      returnRate: retRate,
      currentStock: stock,
      stockStatus,
      marketplaceSpread: item.marketplaces.size
    }
  }).sort((a, b) => b.revenue - a.revenue)

  // Construct available marketplaces list
  const knownMps = new Set<string>()
  marketplaces.forEach(m => knownMps.add(m.marketplace))
  integrations.forEach(i => {
    if (i.type !== 'hermes' && i.type !== 'dhl' && i.type !== 'dpd') knownMps.add(i.type)
  })

  const availableMarketplaces = Array.from(knownMps).map(id => ({
    id,
    name: getMarketplaceName(id)
  }))

  // Calculate totals for previous years
  let pyTotalRev = 0
  for (const o of prevYearOrders) {
    pyTotalRev += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
  }
  let py2TotalRev = 0
  for (const o of prevYear2Orders) {
    py2TotalRev += (parseFloat(o.totalAmount || '0') || 0) * getEurRate(o.currency)
  }

  const pyAOV = prevYearOrders.length > 0 ? pyTotalRev / prevYearOrders.length : 0
  const py2AOV = prevYear2Orders.length > 0 ? py2TotalRev / prevYear2Orders.length : 0

  const prevPeriodLabel = `${previousFromDate.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })} – ${previousToDate.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })}`

  const previousPeriodSummary = {
    from: previousFromDate.toISOString(),
    to: previousToDate.toISOString(),
    label: prevPeriodLabel,
    totalRevenue: Number(prevTotalRev.toFixed(2)),
    totalOrders: prevOrdersCount,
    averageOrderValue: Number(prevAOV.toFixed(2)),
    totalUnitsSold: Math.round(previousUnitsSold),
    growthPercentRevenue: calculatePercentChange(currentTotalRev, prevTotalRev),
    growthPercentOrders: calculatePercentChange(currentOrdersCount, prevOrdersCount),
    growthPercentAOV: calculatePercentChange(currentAOV, prevAOV),
    growthPercentUnits: calculatePercentChange(currentUnitsSold, previousUnitsSold),
  }

  const previousYearSummary = {
    year: fromDate.getFullYear() - 1,
    totalRevenue: Number(pyTotalRev.toFixed(2)),
    totalOrders: prevYearOrders.length,
    averageOrderValue: Number(pyAOV.toFixed(2)),
    growthPercentRevenue: calculatePercentChange(currentTotalRev, pyTotalRev),
    growthPercentOrders: calculatePercentChange(currentOrdersCount, prevYearOrders.length),
    growthPercentAOV: calculatePercentChange(currentAOV, pyAOV),
  }

  const previousYear2Summary = {
    year: fromDate.getFullYear() - 2,
    totalRevenue: Number(py2TotalRev.toFixed(2)),
    totalOrders: prevYear2Orders.length,
    averageOrderValue: Number(py2AOV.toFixed(2)),
    growthPercentRevenue: calculatePercentChange(currentTotalRev, py2TotalRev),
    growthPercentOrders: calculatePercentChange(currentOrdersCount, prevYear2Orders.length),
    growthPercentAOV: calculatePercentChange(currentAOV, py2AOV),
  }

  return {
    timeRange: {
      preset: filters.timeRange,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      previousFrom: previousFromDate.toISOString(),
      previousTo: previousToDate.toISOString()
    },
    selectedMarketplace,
    selectedMarketplaceName: selectedMarketplace === 'all' ? 'Alle Marktplätze' : getMarketplaceName(selectedMarketplace),
    availableMarketplaces,
    overview: {
      totalRevenue: {
        value: Number(currentTotalRev.toFixed(2)),
        previousValue: Number(prevTotalRev.toFixed(2)),
        changePercent: calculatePercentChange(currentTotalRev, prevTotalRev)
      },
      netRevenue: {
        value: Number(currentNetRev.toFixed(2)),
        previousValue: Number(prevNetRev.toFixed(2)),
        changePercent: calculatePercentChange(currentNetRev, prevNetRev)
      },
      totalOrders: {
        value: currentOrdersCount,
        previousValue: prevOrdersCount,
        changePercent: calculatePercentChange(currentOrdersCount, prevOrdersCount)
      },
      averageOrderValue: {
        value: Number(currentAOV.toFixed(2)),
        previousValue: Number(prevAOV.toFixed(2)),
        changePercent: calculatePercentChange(currentAOV, prevAOV)
      },
      totalUnitsSold: {
        value: Math.round(currentUnitsSold),
        previousValue: Math.round(previousUnitsSold),
        changePercent: calculatePercentChange(currentUnitsSold, previousUnitsSold)
      },
      totalTax: Number(currentTax.toFixed(2)),
      shippedOrdersCount: currentShippedCount,
      pendingOrdersCount: currentPendingCount,
      invoicedOrdersCount: currentInvoicedCount,
      cancelledOrdersCount: currentCancelledCount,
      cancelledRate,
      returnedOrdersCount: returnedCount,
      returnRate
    },
    timeline,
    marketplaces,
    products: productsData,
    previousPeriodSummary,
    previousYearSummary,
    previousYear2Summary
  }
}

export async function getProductPerformanceDrilldown(
  sku: string,
  filters: PerformanceFilterOptions
): Promise<ProductDrilldownData> {
  const auth = await requireAuth()
  const companyId = auth.activeCompanyId

  const { fromDate, toDate } = calculateDateRange(filters.timeRange, filters.customFrom, filters.customTo)

  // 1. Fetch catalog details for SKU or check if it's a mapped marketplace SKU
  let [catalogProduct] = await db
    .select({
      id: products.id,
      sku: products.sku,
      title: products.title,
      currentStock: products.currentStock
    })
    .from(products)
    .where(and(eq(products.companyId, companyId), eq(products.sku, sku)))
    .limit(1)

  if (!catalogProduct) {
    const [mapping] = await db
      .select({ productId: productMappings.productId })
      .from(productMappings)
      .where(and(eq(productMappings.companyId, companyId), eq(productMappings.marketplaceSku, sku)))
      .limit(1)

    if (mapping) {
      const [found] = await db
        .select({
          id: products.id,
          sku: products.sku,
          title: products.title,
          currentStock: products.currentStock
        })
        .from(products)
        .where(and(eq(products.companyId, companyId), eq(products.id, mapping.productId)))
        .limit(1)
      if (found) catalogProduct = found
    }
  }

  // Collect all candidate SKUs (central SKU + all mapped marketplace SKUs)
  const candidateSkus = new Set<string>([sku])
  if (catalogProduct) {
    candidateSkus.add(catalogProduct.sku)
    const mappings = await db
      .select({ marketplaceSku: productMappings.marketplaceSku })
      .from(productMappings)
      .where(and(eq(productMappings.companyId, companyId), eq(productMappings.productId, catalogProduct.id)))
    for (const m of mappings) {
      if (m.marketplaceSku) candidateSkus.add(m.marketplaceSku.trim())
    }
  }

  const skuList = Array.from(candidateSkus).filter(Boolean)

  const selectedMp = filters.marketplace && filters.marketplace !== 'all' ? filters.marketplace : 'all'

  // 2. Fetch order items matching this SKU or any of its mappings in range (excludes replacement & 0 EUR orders)
  const drilldownItemsWhere = [
    eq(orders.companyId, companyId),
    inArray(orderItems.sku, skuList),
    eq(orders.isArchived, false),
    ne(orders.status, 'draft'),
    ne(orders.status, 'cancelled'),
    SQL_ORDER_COUNTS_AS_REVENUE,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) >= ${fromDate.toISOString()}`,
    sql`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt}) <= ${toDate.toISOString()}`
  ]
  if (selectedMp !== 'all') {
    drilldownItemsWhere.push(eq(orders.marketplace, selectedMp))
  }

  const items = await db
    .select({
      orderId: orderItems.orderId,
      quantity: orderItems.quantity,
      unitPrice: orderItems.unitPrice,
      title: orderItems.title,
      marketplace: orders.marketplace,
      currency: orders.currency,
      date: sql<string>`coalesce(${orders.marketplacePurchaseDate}, ${orders.createdAt})`
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(and(...drilldownItemsWhere))

  // 3. Fetch returns for this product or any of its mappings
  const drilldownReturnsWhere = [
    eq(returnsLog.companyId, companyId),
    inArray(returnedItems.skuOrProductName, skuList),
    gte(returnsLog.scannedAt, fromDate),
    lte(returnsLog.scannedAt, toDate)
  ]
  if (selectedMp !== 'all') {
    drilldownReturnsWhere.push(eq(returnsLog.marketplace, selectedMp))
  }

  const returnStats = await db
    .select({
      totalReturned: sql<number>`coalesce(sum(${returnedItems.quantity}), 0)::int`
    })
    .from(returnedItems)
    .innerJoin(returnsLog, eq(returnedItems.returnLogId, returnsLog.id))
    .where(and(...drilldownReturnsWhere))

  let totalUnits = 0
  let totalRev = 0
  let mainTitle = catalogProduct?.title || ''

  const dailyMap: Record<string, { revenue: number; units: number }> = {}
  const cur = new Date(fromDate)
  while (cur <= toDate) {
    const key = cur.toISOString().split('T')[0]
    dailyMap[key] = { revenue: 0, units: 0 }
    cur.setDate(cur.getDate() + 1)
  }

  const mpMap: Record<string, { units: number; revenue: number }> = {}

  for (const item of items) {
    if (!mainTitle && item.title) mainTitle = item.title
    const qty = parseFloat(item.quantity || '0') || 0
    const lineRev = qty * (parseFloat(item.unitPrice || '0') || 0) * getEurRate(item.currency)

    totalUnits += qty
    totalRev += lineRev

    const dayKey = new Date(item.date).toISOString().split('T')[0]
    if (dailyMap[dayKey]) {
      dailyMap[dayKey].revenue += lineRev
      dailyMap[dayKey].units += qty
    }

    const mp = item.marketplace || 'manual'
    if (!mpMap[mp]) mpMap[mp] = { units: 0, revenue: 0 }
    mpMap[mp].units += qty
    mpMap[mp].revenue += lineRev
  }

  const timeline = Object.keys(dailyMap)
    .sort()
    .map(key => {
      const parts = key.split('-')
      const d = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]))
      const label = d.toLocaleDateString('de-DE', { day: '2-digit', month: 'short' })
      return {
        date: key,
        label,
        revenue: Number(dailyMap[key].revenue.toFixed(2)),
        units: Math.round(dailyMap[key].units)
      }
    })

  const marketplaces = Object.keys(mpMap).map(mp => ({
    marketplace: mp,
    name: getMarketplaceName(mp),
    units: Math.round(mpMap[mp].units),
    revenue: Number(mpMap[mp].revenue.toFixed(2))
  })).sort((a, b) => b.revenue - a.revenue)

  return {
    sku: catalogProduct?.sku || sku,
    title: catalogProduct?.title || mainTitle || sku,
    currentStock: catalogProduct?.currentStock ? parseInt(catalogProduct.currentStock, 10) : null,
    totalUnitsSold: Math.round(totalUnits),
    totalRevenue: Number(totalRev.toFixed(2)),
    averagePrice: totalUnits > 0 ? Number((totalRev / totalUnits).toFixed(2)) : 0,
    returnCount: returnStats[0]?.totalReturned || 0,
    timeline,
    marketplaces
  }
}
