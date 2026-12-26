import { MarketplaceAdapter, NormalizedOrder } from './base'
import { db } from '@/db/client'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { orders } from '@/db/schema/orders'
import { productMappings } from '@/db/schema/products'
import { eq, and } from 'drizzle-orm'
import { extractShopifyOrderItems } from '@/lib/shopify-orders'

export class ShopifyAdapter implements MarketplaceAdapter {
  readonly marketplace = 'shopify'
  private integration?: typeof marketplaceIntegrations.$inferSelect

  constructor(integration?: typeof marketplaceIntegrations.$inferSelect) {
    this.integration = integration
  }

  async fetchUnshippedOrders(companyId: string, options?: { fromDate?: string; toDate?: string }): Promise<NormalizedOrder[]> {
    // 1. Get credentials (use passed integration or lookup first active shopify integration)
    let integration = this.integration
    if (!integration) {
      const [found] = await db
        .select()
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.companyId, companyId),
            eq(marketplaceIntegrations.type, 'shopify'),
            eq(marketplaceIntegrations.isActive, true)
          )
        )
        .limit(1)
      integration = found
    }

    if (!integration || !integration.environment) {
      console.warn(`[Shopify] No active credentials found for company ${companyId}`)
      return []
    }

    let shopUrl = integration.environment
    if (!shopUrl.startsWith('http')) {
      shopUrl = `https://${shopUrl}`
    }
    shopUrl = shopUrl.replace(/\/$/, '')

    try {
      const accessToken = await this.getAccessToken(integration)
      return await this.fetchWithToken(shopUrl, accessToken, options, integration.id)
    } catch (err) {
      console.error(`[Shopify] Error fetching unshipped orders:`, err)
      throw err
    }
  }

  private async fetchWithToken(shopUrl: string, token: string, options?: any, integrationId?: string): Promise<NormalizedOrder[]> {
    const params = new URLSearchParams()
    params.set('status', 'open')
    params.set('fulfillment_status', 'unfulfilled')
    params.set('limit', '250')

    if (options?.fromDate) {
      params.set('created_at_min', options.fromDate.includes('T') ? options.fromDate : `${options.fromDate}T00:00:00Z`)
    }
    if (options?.toDate) {
      params.set('created_at_max', options.toDate.includes('T') ? options.toDate : `${options.toDate}T23:59:59Z`)
    }

    let nextUrl: string | null = `${shopUrl}/admin/api/2024-01/orders.json?${params.toString()}`
    const allOrders: any[] = []
    let pages = 0

    while (nextUrl && pages < 50) {
      pages++
      const res: Response = await fetch(nextUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'X-Shopify-Access-Token': token,
          'Content-Type': 'application/json',
        },
      })

      if (!res.ok) {
        const errText = await res.text()
        throw new Error(`Shopify API Fehler: ${res.status} - ${errText}`)
      }

      const data = await res.json()
      if (Array.isArray(data.orders)) {
        allOrders.push(...data.orders)
      }

      // Check Link header for pagination rel="next"
      const linkHeader = res.headers.get('link') || res.headers.get('Link')
      nextUrl = null
      if (linkHeader) {
        const match = linkHeader.match(/<([^>]+)>;\s*rel="next"/)
        if (match) {
          nextUrl = match[1]
        }
      }
    }

    // Safety filter: ensure no fulfilled, closed, or cancelled orders slip through
    const unfulfilledOrders = allOrders.filter((order: any) => {
      if (order.fulfillment_status === 'fulfilled') return false
      if (order.closed_at) return false
      if (order.cancelled_at) return false
      return true
    })

    return this.mapOrders(unfulfilledOrders, shopUrl, integrationId)
  }

  private mapOrders(orders: any[], shopUrl?: string, integrationId?: string): NormalizedOrder[] {
    return orders.map((order: any): NormalizedOrder => {
      // Shipping address
      const sa = order.shipping_address || order.billing_address || {}
      
      const taxAmount = parseFloat(order.total_tax || '0')
      const totalAmount = parseFloat(order.total_price || '0')
      
      const totalWeightKg = order.total_weight ? order.total_weight / 1000 : undefined

      // Use shared Shopify pricing extractor (handles automatic + code discounts,
      // charged shipping lines, tax-excluded pricing, and ignores 0%/missing Shopify tax lines).
      const items: NormalizedOrder['items'] = extractShopifyOrderItems(order).map((item) => ({
        sku: item.sku,
        title: item.title,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        taxRate: item.taxRate,
      }))

      return {
        marketplaceOrderId: order.id.toString(),
        marketplace: 'shopify',
        purchaseDate: new Date(order.created_at),
        buyer: {
          name: sa.name || order.customer?.first_name + ' ' + order.customer?.last_name || 'Unbekannt',
          email: order.contact_email || order.email || order.customer?.email,
          phone: order.customer?.phone || order.billing_address?.phone || undefined,
        },
        shippingAddress: {
          name: sa.name || order.customer?.first_name + ' ' + order.customer?.last_name || 'Unbekannt',
          company: sa.company || undefined,
          addressAddition: sa.address2 || undefined,
          phone: sa.phone || undefined,
          street: `${sa.address1 || ''} ${sa.address2 || ''}`.trim(),
          city: sa.city || '',
          state: sa.province_code || sa.province || undefined,
          zip: sa.zip || '',
          country: sa.country_code || 'DE',
        },
        currency: order.currency || 'EUR',
        items,
        totalAmount,
        taxAmount,
        totalWeight: totalWeightKg,
        rawPayload: {
          ...order,
          _shopDomain: shopUrl ? shopUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : undefined,
          _integrationId: integrationId,
        },
      }
    })
  }

  private normalizeShopDomain(domain?: string | null): string {
    if (!domain) return ''
    return domain.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim().toLowerCase()
  }

  private async getIntegrationForOrder(orderRow: typeof orders.$inferSelect): Promise<typeof marketplaceIntegrations.$inferSelect | null> {
    const rawPayload = (orderRow.rawPayload as any) || {}
    const targetIntegrationId = rawPayload._integrationId ? String(rawPayload._integrationId) : null
    const targetShopDomain = this.normalizeShopDomain(rawPayload._shopDomain)

    if (this.integration) {
      const currentDomain = this.normalizeShopDomain(this.integration.environment)
      const idMatches = !targetIntegrationId || this.integration.id === targetIntegrationId
      const domainMatches = !targetShopDomain || currentDomain === targetShopDomain
      if (idMatches && domainMatches) {
        return this.integration
      }
      console.warn(
        `[Shopify] Adapter integration ${this.integration.id} (${this.integration.environment}) does not match order ${orderRow.marketplaceOrderId} (targetId=${targetIntegrationId || 'none'}, targetDomain=${targetShopDomain || 'none'}). Resolving matching integration from DB.`
      )
    }

    if (targetIntegrationId) {
      const [found] = await db
        .select()
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.id, targetIntegrationId),
            eq(marketplaceIntegrations.companyId, orderRow.companyId),
            eq(marketplaceIntegrations.isActive, true)
          )
        )
        .limit(1)
      if (found) return found
    }

    if (targetShopDomain) {
      const candidates = await db
        .select()
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.companyId, orderRow.companyId),
            eq(marketplaceIntegrations.type, 'shopify'),
            eq(marketplaceIntegrations.isActive, true)
          )
        )
      const matchedByDomain = candidates.find(
        (c) => this.normalizeShopDomain(c.environment) === targetShopDomain
      )
      if (matchedByDomain) return matchedByDomain

      // Do not silently route an order tagged for a specific Shopify store to a different store
      return null
    }

    if (this.integration) {
      return this.integration
    }

    const [found] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, orderRow.companyId),
          eq(marketplaceIntegrations.type, 'shopify'),
          eq(marketplaceIntegrations.isActive, true)
        )
      )
      .limit(1)
    return found || null
  }

  async confirmShipment(
    marketplaceOrderId: string,
    trackingNumber: string,
    carrier: string,
    returnTrackingNumber?: string,
    rawOrderPayload?: unknown
  ): Promise<void> {
    // 1. Resolve order row so we always target the exact Shopify store the order belongs to
    const [orderRow] = await db
      .select()
      .from(orders)
      .where(eq(orders.marketplaceOrderId, marketplaceOrderId))
      .limit(1)

    if (!orderRow) {
      const msg = `[Shopify] Order ${marketplaceOrderId} not found in DB`
      console.error(msg)
      throw new Error(msg)
    }

    const integration = await this.getIntegrationForOrder(orderRow)

    if (!integration || !integration.environment) {
      const rawShop = (orderRow.rawPayload as any)?._shopDomain
      const msg = `[Shopify] No active Shopify integration found for order ${marketplaceOrderId}${rawShop ? ` (shop: ${rawShop})` : ''}`
      console.error(msg)
      throw new Error(msg)
    }

    let shopUrl = integration.environment
    if (!shopUrl.startsWith('http')) shopUrl = `https://${shopUrl}`
    shopUrl = shopUrl.replace(/\/$/, '')

    const accessToken = await this.getAccessToken(integration)

    const headers = {
      'X-Shopify-Access-Token': accessToken,
      'Content-Type': 'application/json',
    }

    // Fetch fulfillment orders for the order
    const foRes = await fetch(`${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}/fulfillment_orders.json`, {
      headers,
      cache: 'no-store',
    })
    if (!foRes.ok) {
      const errText = await foRes.text().catch(() => '')
      const msg = `[Shopify] Failed to fetch fulfillment orders for ${marketplaceOrderId} on ${shopUrl}: HTTP ${foRes.status} ${foRes.statusText}${errText ? ` - ${errText.slice(0, 300)}` : ''}`
      console.error(msg)
      throw new Error(msg)
    }
    const foData = await foRes.json()
    const fulfillmentOrders = foData.fulfillment_orders || []
    const openFulfillmentOrders = fulfillmentOrders.filter((fo: any) => fo.status === 'open' || fo.status === 'in_progress')

    if (openFulfillmentOrders.length === 0) {
      if (fulfillmentOrders.length > 0 && fulfillmentOrders.every((fo: any) => fo.status === 'closed')) {
        console.log(`[Shopify] Order ${marketplaceOrderId} on ${shopUrl} is already fulfilled (all fulfillment orders closed).`)
        return
      }

      if (fulfillmentOrders.length === 0) {
        // Double-check order status on Shopify before deciding whether it is already fulfilled or blocked by missing permissions
        const orderCheckRes = await fetch(
          `${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}.json?fields=id,fulfillment_status,cancelled_at`,
          { headers, cache: 'no-store' }
        )
        if (orderCheckRes.ok) {
          const orderCheckData = await orderCheckRes.json().catch(() => ({}))
          if (orderCheckData?.order?.fulfillment_status === 'fulfilled') {
            console.log(`[Shopify] Order ${marketplaceOrderId} on ${shopUrl} is already fulfilled.`)
            return
          }
        }
        const msg = `[Shopify] No fulfillment orders returned for ${marketplaceOrderId} on ${shopUrl} (order is not fulfilled).`
        console.error(msg)
        throw new Error(msg)
      }

      const statuses = fulfillmentOrders.map((fo: any) => `${fo.id}:${fo.status}`).join(', ')
      const msg = `[Shopify] No open fulfillment orders for ${marketplaceOrderId} on ${shopUrl} (statuses: ${statuses}).`
      console.error(msg)
      throw new Error(msg)
    }

    const fulfillmentErrors: string[] = []
    for (const fo of openFulfillmentOrders) {
      const fulfillmentPayload = {
        fulfillment: {
          message: 'The order has been shipped.',
          notify_customer: true,
          tracking_info: {
            number: trackingNumber,
            company: carrier,
          },
          line_items_by_fulfillment_order: [{ fulfillment_order_id: fo.id }]
        }
      }

      const fulfillRes = await fetch(`${shopUrl}/admin/api/2024-01/fulfillments.json`, {
        method: 'POST',
        headers,
        body: JSON.stringify(fulfillmentPayload)
      })

      if (!fulfillRes.ok) {
        const errorText = await fulfillRes.text().catch(() => '')
        const errMsg = `FO ${fo.id}: HTTP ${fulfillRes.status} ${fulfillRes.statusText}${errorText ? ` - ${errorText.slice(0, 300)}` : ''}`
        console.error(`[Shopify] Failed to fulfill order ${marketplaceOrderId} on ${shopUrl} (${errMsg})`)
        fulfillmentErrors.push(errMsg)
      }
    }

    if (fulfillmentErrors.length > 0) {
      throw new Error(`[Shopify] Failed to fulfill order ${marketplaceOrderId} on ${shopUrl}: ${fulfillmentErrors.join('; ')}`)
    }

    console.log(`[Shopify] Shipment confirmed for order ${marketplaceOrderId} on ${shopUrl}`)
  }

  async refundOrder(
    marketplaceOrderId: string,
    refundItems: { sku: string; quantity: number; title?: string }[],
    rawOrderPayload?: unknown
  ): Promise<boolean> {
    const result = await this.refundOrderWithDetails(marketplaceOrderId, refundItems, rawOrderPayload)
    return result.success
  }

  async refundOrderWithDetails(
    marketplaceOrderId: string,
    refundItems: { sku: string; quantity: number; title?: string }[],
    rawOrderPayload?: unknown,
    options?: { recordedShopifyRefundIds?: Set<string> }
  ): Promise<{
    success: boolean
    shopifyRefund?: any
    shopifyOrder?: any
    alreadyRefundedOnShopify?: boolean
  }> {
    console.log(`[Shopify] Refunding order ${marketplaceOrderId}...`)
    try {
      // 1. Fetch order from DB to get companyId
      const [orderRow] = await db
        .select()
        .from(orders)
        .where(eq(orders.marketplaceOrderId, marketplaceOrderId))
        .limit(1)

      if (!orderRow) {
        console.warn(`[Shopify] Order ${marketplaceOrderId} not found in DB`)
        throw new Error(`Bestellung ${marketplaceOrderId} nicht in der Datenbank gefunden.`)
      }

      // 2. Fetch active Shopify integration
      const integration = await this.getIntegrationForOrder(orderRow)

      if (!integration || !integration.environment) {
        console.warn(`[Shopify] No active credentials found for company ${orderRow.companyId}`)
        throw new Error(`Keine aktive Shopify-Integration für dieses Unternehmen gefunden.`)
      }

      let shopUrl = integration.environment
      if (!shopUrl.startsWith('http')) shopUrl = `https://${shopUrl}`
      shopUrl = shopUrl.replace(/\/$/, '')

      const accessToken = await this.getAccessToken(integration)

      const headers = {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      }

      // 4. Fetch the latest order details from Shopify to get up-to-date line_items, refunds and financial status
      console.log(`[Shopify] Fetching latest order details from Shopify API for ${marketplaceOrderId}...`)
      let shopifyOrder: any = null
      try {
        const getOrderRes = await fetch(`${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}.json`, {
          headers,
          cache: 'no-store'
        })
        if (getOrderRes.ok) {
          const orderData = await getOrderRes.json()
          shopifyOrder = orderData.order
        }
      } catch (e) {
        console.warn(`[Shopify] Could not fetch fresh order details from Shopify API:`, e)
      }

      if (!shopifyOrder || !shopifyOrder.line_items) {
        shopifyOrder = rawOrderPayload as any
      }

      if (!shopifyOrder || !shopifyOrder.line_items) {
        throw new Error(`Keine Shopify Line Items für Bestellung ${marketplaceOrderId} gefunden.`)
      }

      const wantsShippingRefund = refundItems.some(
        (item) => (item.sku || '').trim().toUpperCase() === 'SHIPPING' && item.quantity > 0
      )

      // 5. Map SKU or Line Item ID or Variant ID to Shopify line_item IDs
      const refundLineItems: { line_item_id: number; quantity: number; restock_type: string }[] = []
      const productRefundItems = refundItems.filter((item) => {
        const upperSku = (item.sku || '').trim().toUpperCase()
        return upperSku !== 'SHIPPING' && upperSku !== 'DISCOUNT'
      })
      for (const item of productRefundItems) {
        const itemSkuTrimmed = (item.sku || '').trim().toLowerCase()
        const itemTitleTrimmed = (item.title || '').trim().toLowerCase()

        let matchingLineItem = shopifyOrder.line_items.find((li: any) => {
          const skuMatch = li.sku && itemSkuTrimmed && li.sku.toString().trim().toLowerCase() === itemSkuTrimmed
          const variantMatch = li.variant_id && item.sku && li.variant_id.toString().trim() === item.sku.trim()
          const lineItemIdMatch = li.id && item.sku && li.id.toString().trim() === item.sku.trim()
          const titleMatch = itemTitleTrimmed && (
            (li.title && li.title.toString().trim().toLowerCase() === itemTitleTrimmed) ||
            (li.name && li.name.toString().trim().toLowerCase() === itemTitleTrimmed)
          )
          return skuMatch || variantMatch || lineItemIdMatch || titleMatch
        })

        // Fallback: If not matched and item.sku exists, check productMappings in DB
        if (!matchingLineItem && item.sku) {
          try {
            const { products, productMappings } = await import('@/db/schema/products')
            const localProduct = await db.query.products.findFirst({
              where: and(eq(products.sku, item.sku), eq(products.companyId, orderRow.companyId))
            })
            if (localProduct) {
              const mappings = await db.query.productMappings.findMany({
                where: and(
                  eq(productMappings.productId, localProduct.id),
                  eq(productMappings.marketplace, 'shopify')
                )
              })
              for (const map of mappings) {
                matchingLineItem = shopifyOrder.line_items.find((li: any) => {
                  return (map.marketplaceSku && li.sku && li.sku.toString().trim().toLowerCase() === map.marketplaceSku.trim().toLowerCase()) ||
                    (map.marketplaceSku && li.variant_id && li.variant_id.toString().trim() === map.marketplaceSku.trim()) ||
                    (map.marketplaceProductId && li.variant_id && li.variant_id.toString().trim() === map.marketplaceProductId.trim()) ||
                    (map.marketplaceProductId && li.product_id && li.product_id.toString().trim() === map.marketplaceProductId.trim())
                })
                if (matchingLineItem) break
              }
            }
          } catch (e) {
            console.warn(`[Shopify] Could not resolve line item via productMappings:`, e)
          }
        }

        // Fallback: If single item order and single refund item, match directly
        if (!matchingLineItem && shopifyOrder.line_items.length === 1 && productRefundItems.length === 1) {
          console.log(`[Shopify] Single line item order fallback: matching line item ${shopifyOrder.line_items[0].id}`)
          matchingLineItem = shopifyOrder.line_items[0]
        }

        if (!matchingLineItem) {
          console.warn(`[Shopify] No matching line item found on Shopify for SKU ${item.sku}`)
          continue
        }
        refundLineItems.push({
          line_item_id: matchingLineItem.id,
          quantity: item.quantity,
          restock_type: 'no_restock'
        })
      }

      if (refundLineItems.length === 0 && !wantsShippingRefund) {
        console.warn(`[Shopify] No valid line items to refund.`)
        throw new Error(`Keine passenden Artikel in der Shopify-Bestellung gefunden (SKU: ${refundItems.map(i => i.sku).join(', ')}).`)
      }

      // Check if the requested items were ALREADY refunded directly in Shopify Admin
      // (and not yet recorded as a credit note in returnsLog)
      const existingRefunds: any[] = Array.isArray(shopifyOrder.refunds) ? shopifyOrder.refunds : []
      if (existingRefunds.length > 0 && refundLineItems.length > 0) {
        const refundedQtyByLineItemId = new Map<string, number>()
        for (const ref of existingRefunds) {
          for (const rli of ref.refund_line_items || []) {
            const key = String(rli.line_item_id)
            refundedQtyByLineItemId.set(key, (refundedQtyByLineItemId.get(key) || 0) + Number(rli.quantity || 0))
          }
        }

        const alreadyRefundedOnShopify = refundLineItems.some((req) => {
          const li = shopifyOrder.line_items.find((x: any) => String(x.id) === String(req.line_item_id))
          const orderedQty = Number(li?.quantity || 0)
          const alreadyRefunded = refundedQtyByLineItemId.get(String(req.line_item_id)) || 0
          return orderedQty - alreadyRefunded < req.quantity
        })

        if (alreadyRefundedOnShopify) {
          const recordedIds = options?.recordedShopifyRefundIds || new Set<string>()
          const requestedIds = new Set(refundLineItems.map((r) => String(r.line_item_id)))
          const matchingExisting = [...existingRefunds]
            .reverse()
            .find((ref) => {
              if (recordedIds.has(String(ref.id))) return false
              const refLineIds = (ref.refund_line_items || []).map((rli: any) => String(rli.line_item_id))
              return refLineIds.some((id: string) => requestedIds.has(id))
            })

          if (matchingExisting) {
            console.log(`[Shopify] Found existing unrecorded Shopify refund ${matchingExisting.id} for order ${marketplaceOrderId}. Reusing authoritative Shopify refund without double-refunding.`)
            return {
              success: true,
              shopifyRefund: matchingExisting,
              shopifyOrder,
              alreadyRefundedOnShopify: true,
            }
          }
        }
      }

      // 6. Calculate refund with Shopify to retrieve suggested monetary transactions
      let transactions: any[] = []
      try {
        console.log(`[Shopify] Calculating refund for order ${marketplaceOrderId}...`)
        const calcRes = await fetch(`${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}/refunds/calculate.json`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            refund: {
              shipping: { full_refund: wantsShippingRefund },
              refund_line_items: refundLineItems
            }
          })
        })

        if (calcRes.ok) {
          const calcData = await calcRes.json()
          if (calcData.refund?.transactions && Array.isArray(calcData.refund.transactions)) {
            transactions = calcData.refund.transactions.map((tx: any) => ({
              parent_id: tx.parent_id || tx.id,
              amount: tx.amount,
              kind: 'refund',
              gateway: tx.gateway,
              currency: tx.currency || shopifyOrder.currency || 'EUR'
            }))
            console.log(`[Shopify] Calculated refund transactions:`, transactions)
          }
        } else {
          const errText = await calcRes.text()
          console.warn(`[Shopify] Calculate refund endpoint returned ${calcRes.status}: ${errText}`)
        }
      } catch (calcErr) {
        console.error(`[Shopify] Error calculating refund:`, calcErr)
      }

      // 7. Robust Fallback: If calculate.json did not return transactions, but the order is paid, lookup parent transaction
      if (transactions.length === 0 && (shopifyOrder.financial_status === 'paid' || shopifyOrder.financial_status === 'partially_paid' || shopifyOrder.financial_status === 'partially_refunded')) {
        console.log(`[Shopify] Calculate returned no transactions for paid order ${marketplaceOrderId}. Attempting fallback via order transactions...`)
        try {
          const txRes = await fetch(`${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}/transactions.json`, {
            headers,
            cache: 'no-store'
          })
          if (txRes.ok) {
            const txData = await txRes.json()
            const parentTx = (txData.transactions || []).find((t: any) => (t.kind === 'sale' || t.kind === 'capture') && t.status === 'success')
            if (parentTx) {
              const taxesIncluded = shopifyOrder.taxes_included !== false
              let refundAmount = 0
              for (const rli of refundLineItems) {
                const li = shopifyOrder.line_items.find((item: any) => item.id === rli.line_item_id)
                if (li) {
                  const rawPrice = parseFloat(li.price || '0')
                  const liQty = Math.max(1, Number(li.quantity || 1))
                  const allocSum = (li.discount_allocations || []).reduce((s: number, a: any) => s + parseFloat(a?.amount || '0'), 0)
                  const lineDisc = allocSum > 0 ? allocSum : parseFloat(li.total_discount || '0')
                  const liTax = !taxesIncluded ? (li.tax_lines || []).reduce((s: number, tl: any) => s + parseFloat(tl?.price || '0'), 0) : 0
                  const discountedUnit = (rawPrice * liQty - lineDisc + liTax) / liQty
                  refundAmount += discountedUnit * rli.quantity
                }
              }
              if (wantsShippingRefund) {
                for (const sl of shopifyOrder.shipping_lines || []) {
                  if (sl?.is_removed) continue
                  const shipPrice = parseFloat(sl.discounted_price ?? sl.price ?? '0')
                  const shipTax = !taxesIncluded ? (sl.tax_lines || []).reduce((s: number, tl: any) => s + parseFloat(tl?.price || '0'), 0) : 0
                  refundAmount += shipPrice + shipTax
                }
              }
              if (refundAmount > 0) {
                transactions = [{
                  parent_id: parentTx.id,
                  amount: refundAmount.toFixed(2),
                  kind: 'refund',
                  gateway: parentTx.gateway,
                  currency: parentTx.currency || shopifyOrder.currency || 'EUR'
                }]
                console.log(`[Shopify] Fallback created refund transaction:`, transactions)
              }
            }
          }
        } catch (fbErr) {
          console.error(`[Shopify] Fallback transaction lookup failed:`, fbErr)
        }
      }

      // 8. Post Refund
      const refundPayload: any = {
        refund: {
          currency: shopifyOrder.currency || 'EUR',
          notify: true,
          note: 'OmniScan Return Refund',
          shipping: { full_refund: wantsShippingRefund },
          refund_line_items: refundLineItems
        }
      }

      if (transactions.length > 0) {
        refundPayload.refund.transactions = transactions
      }

      console.log(`[Shopify] Sending refund request for order ${marketplaceOrderId}...`)
      const refundRes = await fetch(`${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}/refunds.json`, {
        method: 'POST',
        headers,
        body: JSON.stringify(refundPayload)
      })

      if (!refundRes.ok) {
        const errText = await refundRes.text()
        console.error(`[Shopify] Refund request failed: ${refundRes.status} - ${errText}`)
        // If it failed with transactions, retry once without transactions payload
        if (transactions.length > 0) {
          console.log(`[Shopify] Retrying refund without transactions payload...`)
          delete refundPayload.refund.transactions
          const retryRes = await fetch(`${shopUrl}/admin/api/2024-01/orders/${marketplaceOrderId}/refunds.json`, {
            method: 'POST',
            headers,
            body: JSON.stringify(refundPayload)
          })
          if (retryRes.ok) {
            const retryData = await retryRes.json().catch(() => ({}))
            console.log(`[Shopify] Refund retry without transactions succeeded for order ${marketplaceOrderId}`)
            return { success: true, shopifyRefund: retryData?.refund, shopifyOrder }
          }
          const retryErrText = await retryRes.text()
          console.error(`[Shopify] Refund retry failed: ${retryRes.status} - ${retryErrText}`)
          throw new Error(`Shopify API Fehler: ${retryErrText}`)
        }
        throw new Error(`Shopify Refund API Error: ${errText}`)
      }

      const refundData = await refundRes.json().catch(() => ({}))
      console.log(`[Shopify] Refund processed successfully for order ${marketplaceOrderId}`)
      return { success: true, shopifyRefund: refundData?.refund, shopifyOrder }
    } catch (error) {
      console.error(`[Shopify] Error during refund:`, error)
      throw error
    }
  }

  async fetchProducts(companyId: string): Promise<import('./base').MarketplaceProduct[]> {
    try {
      let integration = this.integration
      if (!integration) {
        const [found] = await db
          .select()
          .from(marketplaceIntegrations)
          .where(
            and(
              eq(marketplaceIntegrations.companyId, companyId),
              eq(marketplaceIntegrations.type, 'shopify'),
              eq(marketplaceIntegrations.isActive, true)
            )
          )
          .limit(1)
        integration = found
      }

      if (!integration || !integration.environment) {
        console.warn(`[Shopify] No active credentials found for company ${companyId}`)
        return []
      }

      let shopUrl = integration.environment
      if (!shopUrl.startsWith('http')) shopUrl = `https://${shopUrl}`
      shopUrl = shopUrl.replace(/\/$/, '')

      const accessToken = await this.getAccessToken(integration)

      const headers = {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      }

      let productsUrl: string | null = `${shopUrl}/admin/api/2024-01/products.json?limit=250`
      const allProducts: any[] = []

      while (productsUrl) {
        console.log(`[Shopify] Fetching products via GET ${productsUrl}...`)
        const response: Response = await fetch(productsUrl, { 
          headers,
          cache: 'no-store'
        })

        if (!response.ok) {
          const errText = await response.text()
          throw new Error(`Shopify API fetchProducts failed: ${response.status} - ${errText}`)
        }

        const data = await response.json()
        allProducts.push(...(data.products || []))

        const linkHeader = response.headers.get('link')
        productsUrl = null
        if (linkHeader) {
          const links = linkHeader.split(',')
          const nextLink = links.find(l => l.includes('rel="next"'))
          if (nextLink) {
            const match = nextLink.match(/<([^>]+)>/)
            if (match) {
              productsUrl = match[1]
            }
          }
        }
      }

      const results: import('./base').MarketplaceProduct[] = []
      for (const product of allProducts) {
        // Skip Gift Cards as they don't have physical inventory
        if (product.product_type === 'Gift Card' || product.template_suffix === 'gift_card') {
          continue
        }

        for (const variant of product.variants || []) {
          results.push({
            marketplaceProductId: variant.id.toString(), // Shopify Variant ID
            sku: variant.sku || variant.id.toString(),
            title: `${product.title} ${variant.title !== 'Default Title' ? variant.title : ''}`.trim(),
            price: parseFloat(variant.price || '0'),
            stock: variant.inventory_quantity || 0,
            rawPayload: { product, variant }
          })
        }
      }

      return results
    } catch (error) {
      console.error(`[Shopify] Error fetching products:`, error)
      throw error
    }
  }

  private lastRequestTime = 0

  private async shopifyFetchWithRetry(
    url: string,
    options: RequestInit,
    maxRetries = 5
  ): Promise<Response> {
    let attempt = 0
    while (true) {
      // Enforce ~550ms minimum pacing between requests (< 2 req/sec Shopify REST limit)
      const now = Date.now()
      const elapsed = now - this.lastRequestTime
      if (elapsed < 550) {
        await new Promise(r => setTimeout(r, 550 - elapsed))
      }
      this.lastRequestTime = Date.now()

      const res = await fetch(url, options)

      // Check Shopify leaky bucket header (e.g. "36/40") and pause if close to limit
      const callLimit = res.headers.get('X-Shopify-Shop-Api-Call-Limit') || res.headers.get('x-shopify-shop-api-call-limit')
      if (callLimit) {
        const [usedStr, maxStr] = callLimit.split('/')
        const used = parseInt(usedStr, 10)
        const max = parseInt(maxStr, 10)
        if (!isNaN(used) && !isNaN(max) && used >= max - 5) {
          await new Promise(r => setTimeout(r, 1500))
        }
      }

      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        attempt++
        const retryAfterHeader = res.headers.get('Retry-After') || res.headers.get('retry-after')
        let delayMs = retryAfterHeader ? Math.ceil(parseFloat(retryAfterHeader) * 1000) : 0
        if (!delayMs || isNaN(delayMs) || delayMs < 1000) {
          delayMs = 2000 * attempt
        }
        console.warn(`[Shopify] HTTP ${res.status} on ${options.method || 'GET'} ${url}. Retrying (${attempt}/${maxRetries}) in ${delayMs}ms...`)
        await new Promise(r => setTimeout(r, delayMs))
        continue
      }

      return res
    }
  }

  async updateListings(
    companyId: string, 
    updates: { 
      sku: string; 
      marketplaceProductId?: string; 
      stock?: number; 
      price?: number; 
      reducedPrice?: number; 
      msrp?: number; 
      fallbackPrice?: number; 
      saleStartDate?: Date | null; 
      saleEndDate?: Date | null; 
      gpsrDetails?: any; 
    }[]
  ): Promise<any> {
    if (!updates || updates.length === 0) return

    try {
      let integration = this.integration
      if (!integration) {
        const [found] = await db
          .select()
          .from(marketplaceIntegrations)
          .where(
            and(
              eq(marketplaceIntegrations.companyId, companyId),
              eq(marketplaceIntegrations.type, 'shopify'),
              eq(marketplaceIntegrations.isActive, true)
            )
          )
          .limit(1)
        integration = found
      }

      if (!integration || !integration.environment) {
        console.warn(`[Shopify] No active credentials found for company ${companyId}`)
        return
      }

      let shopUrl = integration.environment
      if (!shopUrl.startsWith('http')) shopUrl = `https://${shopUrl}`
      shopUrl = shopUrl.replace(/\/$/, '')

      const accessToken = await this.getAccessToken(integration)

      const headers = {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      }

      // We only need location_id if at least one update includes stock
      const hasStockUpdates = updates.some(u => u.stock !== undefined)
      let locationId = ''
      let totalLocationsCount = 0
      const activeLocationIds = new Set<string>()
      if (hasStockUpdates) {
        const locRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/locations.json`, { headers })
        if (!locRes.ok) {
          const errText = await locRes.text()
          throw new Error(`Shopify API locations error (${locRes.status}): ${errText}`)
        }
        const locData = await locRes.json()
        const allLocations = locData.locations || []
        const activeLocations = allLocations.filter((l: any) => l.active !== false)
        const locations = activeLocations.length > 0 ? activeLocations : allLocations
        totalLocationsCount = locations.length
        for (const l of locations) {
          if (l.id) activeLocationIds.add(l.id.toString())
        }
        const primaryLocId = (integration.metadata as any)?.shop?.primary_location_id?.toString()
        const primaryLoc = primaryLocId ? locations.find((l: any) => l.id?.toString() === primaryLocId) : null
        locationId = (primaryLoc?.id || locations[0]?.id || '').toString()
        if (!locationId) {
          throw new Error('Shopify API: Keine aktive Location für Bestandsabgleich gefunden.')
        }
      }

      const failures: { sku: string; error: string }[] = []

      for (const update of updates) {
        try {
          let variantId = update.marketplaceProductId

          // Fallback: If variantId is not provided, look it up by SKU in productMappings
          if (!variantId && update.sku) {
            const [mapping] = await db
              .select({ marketplaceProductId: productMappings.marketplaceProductId })
              .from(productMappings)
              .where(
                and(
                  eq(productMappings.companyId, companyId),
                  eq(productMappings.marketplaceSku, update.sku),
                  eq(productMappings.marketplace, 'shopify')
                )
              )
              .limit(1)
            if (mapping?.marketplaceProductId) {
              variantId = mapping.marketplaceProductId
            }
          }

          if (!variantId) {
            console.warn(`[Shopify] Skipping update for SKU ${update.sku}: No variant ID found`)
            failures.push({ sku: update.sku, error: 'Keine Shopify Variant-ID gefunden' })
            continue
          }

          let inventoryItemId = ''

          // Check if price / compare-at price update is needed
          const hasPriceUpdate = update.price !== undefined || update.reducedPrice !== undefined || update.msrp !== undefined || update.fallbackPrice !== undefined

          if (hasPriceUpdate) {
            const standardPrice = (update.price !== undefined && update.price !== null) ? update.price : update.fallbackPrice
            const reducedPrice = (update.reducedPrice !== undefined && update.reducedPrice !== null && update.reducedPrice > 0) ? update.reducedPrice : undefined
            const msrp = (update.msrp !== undefined && update.msrp !== null && update.msrp > 0) ? update.msrp : undefined

            const now = new Date()
            const isSaleDateValid = (!update.saleStartDate || new Date(update.saleStartDate) <= now) &&
                                    (!update.saleEndDate || new Date(update.saleEndDate) >= now)

            const isReducedPriceActive = reducedPrice !== undefined && isSaleDateValid

            let sellingPrice: number | undefined
            let compareAtPrice: number | null = null

            if (isReducedPriceActive) {
              // Case C & D: A reduced price is active -> customer pays reduced price
              sellingPrice = reducedPrice

              // Strikethrough / Compare-at price:
              if (msrp !== undefined && msrp > reducedPrice) {
                // Case D: UVP is available and higher than reduced price -> use UVP as compare-at price
                compareAtPrice = msrp
              } else if (standardPrice !== undefined && standardPrice > reducedPrice) {
                // Case C: No UVP available (or UVP <= reduced price) -> use standard price as compare-at price
                compareAtPrice = standardPrice
              } else {
                compareAtPrice = null
              }
            } else {
              // Case A & B: No reduced price active (or sale ended / removed) -> customer pays standard price
              sellingPrice = standardPrice

              if (msrp !== undefined && standardPrice !== undefined && msrp > standardPrice) {
                // Case B: UVP is higher than standard price -> display UVP as compare-at price
                compareAtPrice = msrp
              } else {
                // Case A: Only standard price (or UVP <= standard price) -> clear compare-at price
                compareAtPrice = null
              }
            }

            if (sellingPrice !== undefined) {
              const variantPayload: any = {
                variant: {
                  id: variantId,
                  price: Number(sellingPrice).toFixed(2),
                  compare_at_price: compareAtPrice !== null ? Number(compareAtPrice).toFixed(2) : null
                }
              }

              console.log(`[Shopify] Updating variant ${variantId} (SKU: ${update.sku}): price=${variantPayload.variant.price}, compare_at_price=${variantPayload.variant.compare_at_price}`)
              const vPutRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/variants/${variantId}.json`, {
                method: 'PUT',
                headers,
                body: JSON.stringify(variantPayload)
              })

              if (!vPutRes.ok) {
                const errBody = await vPutRes.text()
                console.error(`[Shopify] Variant ${variantId} price update failed: ${vPutRes.status} - ${errBody}`)
                throw new Error(`Shopify API variant update error (${vPutRes.status}): ${errBody}`)
              }

              const putData = await vPutRes.json()
              if (putData.variant?.inventory_item_id) {
                inventoryItemId = putData.variant.inventory_item_id.toString()
              }
            }
          }

          // If we need to update stock, we need the inventory_item_id
          if (update.stock !== undefined && locationId) {
            if (!inventoryItemId) {
              const vRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/variants/${variantId}.json`, { headers })
              if (!vRes.ok) {
                const errText = await vRes.text()
                throw new Error(`Shopify API variant lookup error (${vRes.status}): ${errText}`)
              }
              const vData = await vRes.json()
              inventoryItemId = vData.variant?.inventory_item_id?.toString() || ''
            }

            if (!inventoryItemId) {
              throw new Error(`Shopify API: Keine inventory_item_id für Variant ${variantId} gefunden.`)
            }

            // Fast path: if the store only has 1 location, set stock directly without an extra GET /inventory_levels.json call
            if (totalLocationsCount <= 1) {
              const invPayload = {
                location_id: locationId,
                inventory_item_id: inventoryItemId,
                available: update.stock
              }
              const setRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/inventory_levels/set.json`, {
                method: 'POST',
                headers,
                body: JSON.stringify(invPayload)
              })
              if (!setRes.ok) {
                const errText = await setRes.text()
                console.error(`[Shopify] Inventory level update failed for location ${locationId}: ${setRes.status} - ${errText}`)
                throw new Error(`Shopify API inventory update error (${setRes.status}): ${errText}`)
              }
            } else {
              const levelsRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/inventory_levels.json?inventory_item_ids=${inventoryItemId}`, { headers })
              if (!levelsRes.ok) {
                const errText = await levelsRes.text()
                throw new Error(`Shopify API inventory levels lookup error (${levelsRes.status}): ${errText}`)
              }

              const levelsData = await levelsRes.json()
              const allLevels = levelsData.inventory_levels || []
              const levels = activeLocationIds.size > 0
                ? allLevels.filter((l: any) => activeLocationIds.has(l.location_id?.toString()))
                : allLevels

              if (levels.length > 0) {
                // Set the target stock on the primary location (if present) or first active location, and 0 on all others to ensure total sum is exact
                const primaryIdx = levels.findIndex((l: any) => l.location_id?.toString() === locationId)
                const targetIdx = primaryIdx >= 0 ? primaryIdx : 0

                for (let i = 0; i < levels.length; i++) {
                  const level = levels[i]
                  const stockToSet = i === targetIdx ? update.stock : 0

                  const invPayload = {
                    location_id: level.location_id,
                    inventory_item_id: inventoryItemId,
                    available: stockToSet
                  }
                  const setRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/inventory_levels/set.json`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(invPayload)
                  })
                  if (!setRes.ok) {
                    const errText = await setRes.text()
                    console.error(`[Shopify] Inventory level update failed for location ${level.location_id}: ${setRes.status} - ${errText}`)
                    throw new Error(`Shopify API inventory update error (${setRes.status}) for location ${level.location_id}: ${errText}`)
                  }
                }
              } else if (locationId) {
                // Fallback if no inventory levels exist yet but we have a default location
                const invPayload = {
                  location_id: locationId,
                  inventory_item_id: inventoryItemId,
                  available: update.stock
                }
                const setRes = await this.shopifyFetchWithRetry(`${shopUrl}/admin/api/2024-01/inventory_levels/set.json`, {
                  method: 'POST',
                  headers,
                  body: JSON.stringify(invPayload)
                })
                if (!setRes.ok) {
                  const errText = await setRes.text()
                  console.error(`[Shopify] Fallback inventory level update failed: ${setRes.status} - ${errText}`)
                  throw new Error(`Shopify API fallback inventory update error (${setRes.status}): ${errText}`)
                }
              }
            }
          }
        } catch (skuErr: any) {
          failures.push({ sku: update.sku, error: skuErr?.message || 'Unknown Shopify error' })
        }
      }

      if (failures.length > 0 && failures.length === updates.length) {
        throw new Error(failures[0].error)
      }

      console.log(`[Shopify] Listings updated (${updates.length - failures.length}/${updates.length} succeeded).`)
      return { failures }
    } catch (error) {
      console.error(`[Shopify] Error updating listings:`, error)
      throw error
    }
  }

  private async getAccessToken(integration: any): Promise<string> {
    const now = new Date();
    // Use token if it exists and (has no expiry, or expires more than 1 min from now)
    if (integration.accessToken && (!integration.expiresAt || integration.expiresAt > new Date(now.getTime() + 60000))) {
      return integration.accessToken;
    }

    let shopUrl = integration.environment
    if (!shopUrl.startsWith('http')) shopUrl = `https://${shopUrl}`
    shopUrl = shopUrl.replace(/\/$/, '')

    // If we have a refresh token (expiring offline token flow), we MUST refresh it
    if (integration.refreshToken) {
      const clientId = process.env.SHOPIFY_CLIENT_ID || integration.clientId;
      const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || integration.clientSecret;

      if (!clientId || !clientSecret) {
        throw new Error(`Shopify: Missing credentials for token refresh`);
      }

      console.log(`[Shopify] Refreshing expired access token for ${shopUrl}...`);
      const refreshBody = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: integration.refreshToken
      });

      const refreshRes = await fetch(`${shopUrl}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: refreshBody
      });

      if (!refreshRes.ok) {
        const errText = await refreshRes.text();
        throw new Error(`Shopify Refresh Fehler: ${refreshRes.status} - ${errText}`);
      }

      const refreshData = await refreshRes.json();
      const newAccessToken = refreshData.access_token;
      const newRefreshToken = refreshData.refresh_token;
      const newExpiresAt = refreshData.expires_in ? new Date(Date.now() + refreshData.expires_in * 1000) : null;

      // Persist the new tokens (crucial: old refresh token is voided immediately)
      await db.update(marketplaceIntegrations)
        .set({
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresAt: newExpiresAt,
          updatedAt: new Date()
        })
        .where(eq(marketplaceIntegrations.id, integration.id));

      return newAccessToken;
    }

    // Fallback for custom apps using client_credentials
    if (integration.clientId && integration.clientSecret && !integration.clientSecret.startsWith('shpat_')) {
      const tokenRes = await fetch(`${shopUrl}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: integration.clientId,
          client_secret: integration.clientSecret,
          grant_type: 'client_credentials'
        })
      })
      
      if (!tokenRes.ok) {
        const errText = await tokenRes.text()
        throw new Error(`Shopify Auth Fehler: ${tokenRes.status} - ${errText}`)
      }
      
      const data = await tokenRes.json()
      return data.access_token;
    }

    // Fallback for static tokens
    if (integration.clientSecret && integration.clientSecret.startsWith('shpat_')) return integration.clientSecret;

    throw new Error(`Shopify: Missing credentials for token exchange`);
  }
}
