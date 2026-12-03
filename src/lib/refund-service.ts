import { db } from '@/db/client'
import { returnsLog, returnedItems } from '@/db/schema/returns'
import { orders } from '@/db/schema/orders'
import { invoices, invoiceItems, invoiceLogs } from '@/db/schema/invoices'
import { companies } from '@/db/schema/companies'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { vatSettings } from '@/db/schema/vat-settings'
import { eq, and, or, ilike } from 'drizzle-orm'
import { buildInvoiceKey, uploadDocument } from '@/lib/storage'
import {
  createInvoiceForOrder,
  getDefaultSettings,
  formatDocumentNumber,
  reconcileShopifyOrderItemsIfNeeded,
} from '@/lib/invoice-service'
import { getAdapterForIntegration } from '@/workers/marketplace-sync'
import { getOrderDisplayNumber } from '@/lib/order-number'
import { get2LetterCountryCode } from '@/lib/countries'
import { calculateGrossAnchoredTotals } from '@/lib/invoice-totals'
import { isAuxiliaryOrderItemSku } from '@/lib/shopify-orders'
import {
  buildCreditNoteFromShopifyRefund,
  buildDiscountedShopifyFallbackCreditNote,
} from '@/lib/shopify-refunds'
import React from 'react'
import { after } from 'next/server'

export type RefundItemInput = {
  sku: string
  quantity: number
  restock?: boolean
  title?: string
}

export async function executeRefund({
  companyId,
  returnLogId,
  itemsToRefund,
  userId
}: {
  companyId: string
  returnLogId: string
  itemsToRefund: RefundItemInput[]
  userId?: string
}) {
  console.log(`[RefundService] Starting execution of refund for returnLog ${returnLogId}...`)

  // 1. Fetch return log
  const returnEntry = await db.query.returnsLog.findFirst({
    where: and(eq(returnsLog.id, returnLogId), eq(returnsLog.companyId, companyId)),
    with: { items: true }
  })

  if (!returnEntry) {
    throw new Error('Retouren-Eintrag nicht gefunden.')
  }

  // Protection against double refunding
  if (returnEntry.status === 'bearbeitet' || (returnEntry.metadata as any)?.refunded_at) {
    const refundedAt = (returnEntry.metadata as any)?.refunded_at
      ? new Date((returnEntry.metadata as any).refunded_at).toLocaleString('de-DE')
      : 'bereits'
    throw new Error(`Die Retoure ${returnEntry.orderNumber || returnLogId} wurde bereits am ${refundedAt} erstattet. Doppel-Erstattungen sind nicht zulässig.`)
  }

  if (returnEntry.status === 'storniert' || returnEntry.status === 'cancelled') {
    throw new Error('Die Retoure ist storniert und kann nicht erstattet werden.')
  }

  if (!returnEntry.orderId) {
    throw new Error('Retouren-Eintrag ist keiner Bestellung zugeordnet. Rückerstattung nicht möglich.')
  }

  // 2. Fetch matched order with items
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, returnEntry.orderId), eq(orders.companyId, companyId)),
    with: { items: true }
  })

  if (!order) {
    throw new Error(`Bestellung ${returnEntry.orderNumber} wurde im System nicht gefunden.`)
  }

  // Ensure Shopify order items & tax rates are reconciled before computing refund amounts
  if (order.marketplace === 'shopify') {
    try {
      await reconcileShopifyOrderItemsIfNeeded(order, companyId, db)
    } catch (reconcileErr) {
      console.warn(`[RefundService] Shopify order reconciliation warning for ${order.marketplaceOrderId}:`, reconcileErr)
    }
  }

  // Find active marketplace integration
  const activeIntegrations = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, companyId),
        eq(marketplaceIntegrations.isActive, true)
      )
    )

  const integration = activeIntegrations.find(i => {
    if (i.type === order.marketplace) return true
    if (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') return true
    if (i.type === 'mirakl_custom') {
      const customName = (i.metadata as any)?.customName || ''
      return customName.toLowerCase() === order.marketplace.toLowerCase()
    }
    return false
  })

  const isLimango = integration?.type === 'mirakl_custom' && ((integration.metadata as any)?.customName || '').toLowerCase().includes('limango')
  const isAboutYou = integration?.type === 'aboutyou'
  const isOtto = integration?.type === 'otto'
  
  // Otto, Limango & AboutYou generate their own credit notes. For Decathlon and the rest WE generate them locally.
  let autoCreditNote = !(isLimango || isAboutYou || isOtto)

  // Resolve itemsToRefund: default to all items on the return if omitted or empty
  if (!itemsToRefund || itemsToRefund.length === 0) {
    itemsToRefund = returnEntry.items.map(item => ({
      sku: item.skuOrProductName,
      quantity: item.quantity,
      restock: true
    }))
  }

  if (itemsToRefund.length === 0) {
    throw new Error('Keine Artikel für die Rückerstattung angegeben oder in der Retoure hinterlegt.')
  }

  // 3. Resolve EAN to actual marketplace SKUs if needed
  const itemConditions: Record<string, string> = {}
  for (const item of returnEntry.items) {
    if (item.skuOrProductName) {
      itemConditions[item.skuOrProductName.toLowerCase()] = item.condition || 'new'
    }
  }

  const resolvedItemsToRefund: RefundItemInput[] = []
  const resolvedConditions: Record<string, string> = {} // maps resolved SKU to condition
  
  for (const refundItem of itemsToRefund) {
    if (refundItem.quantity <= 0) continue

    let matchedOrderItem = order.items.find(
      item => item.sku?.toLowerCase() === refundItem.sku.toLowerCase()
    )

    if (!matchedOrderItem) {
      // Try to resolve EAN or catalog SKU -> marketplace SKU via products table
      const { products, productMappings } = await import('@/db/schema/products')
      const candidateProducts = await db.query.products.findMany({
        where: and(
          eq(products.companyId, companyId),
          or(
            ilike(products.sku, refundItem.sku),
            ilike(products.ean, `%${refundItem.sku}%`)
          )
        ),
        columns: { sku: true, id: true, ean: true }
      })

      const productByMatch = candidateProducts.find(p =>
        p.sku?.toLowerCase() === refundItem.sku.toLowerCase() ||
        (p.ean && p.ean.split(',').map(s => s.trim().toLowerCase()).includes(refundItem.sku.toLowerCase()))
      )

      if (productByMatch) {
        matchedOrderItem = order.items.find(
          item => item.sku?.toLowerCase() === productByMatch.sku.toLowerCase()
        )
        
        if (!matchedOrderItem) {
           // Try to resolve via productMappings for this product
           const mappings = await db.query.productMappings.findMany({
             where: and(
               eq(productMappings.productId, productByMatch.id),
               eq(productMappings.companyId, companyId)
             )
           })
           for (const mapping of mappings) {
             const found = order.items.find(
               item => item.sku?.toLowerCase() === mapping.marketplaceSku.toLowerCase()
             )
             if (found) {
               matchedOrderItem = found
               break
             }
           }
        }
      }
    }

    const originalCondition = itemConditions[refundItem.sku.toLowerCase()] || 'new'

    if (matchedOrderItem) {
       // Update SKU to the exact one from the order to prevent downstream mismatches
       const resolvedSku = matchedOrderItem.sku || refundItem.sku
       resolvedItemsToRefund.push({
         sku: resolvedSku,
         quantity: refundItem.quantity,
         restock: refundItem.restock,
         title: matchedOrderItem.title
       })
       resolvedConditions[resolvedSku.toLowerCase()] = originalCondition
    } else {
       // Keep original if not matched, maybe the API adapter can handle it
       resolvedItemsToRefund.push(refundItem)
       resolvedConditions[refundItem.sku.toLowerCase()] = originalCondition
    }
  }

  // Update itemsToRefund with resolved SKUs for downstream processes
  itemsToRefund = resolvedItemsToRefund

  let creditNoteNumber = ''
  let newCreditNoteInvoiceId = ''
  let pdfBuffer: Buffer | null = null

  // Collect already-recorded Shopify refund IDs for this order to prevent matching an already-credited refund
  const recordedShopifyRefundIds = new Set<string>()
  if (order.marketplace === 'shopify') {
    const priorReturns = await db
      .select({ status: returnsLog.status, metadata: returnsLog.metadata })
      .from(returnsLog)
      .where(and(eq(returnsLog.orderId, order.id), eq(returnsLog.companyId, companyId)))
    for (const pr of priorReturns) {
      const refId = (pr.metadata as any)?.shopifyRefundId
      if (pr.status === 'bearbeitet' && refId) {
        recordedShopifyRefundIds.add(String(refId))
      }
    }
  }

  // 7. API Refund Trigger
  let apiSuccess = false
  let shopifyRefundResult: {
    shopifyRefund?: any
    shopifyOrder?: any
    alreadyRefundedOnShopify?: boolean
  } | null = null

  if (integration) {
    const adapter = getAdapterForIntegration(integration)
    if (adapter && adapter.refundOrder) {
      try {
        let receiveResult: boolean | 'ACCEPTED' = false
        if (adapter.receiveReturnItems) {
          console.log(`[RefundService] Attempting to mark return items as received on marketplace...`)
          receiveResult = await adapter.receiveReturnItems(order.marketplaceOrderId, itemsToRefund, order.rawPayload)
        }

        if (receiveResult === 'ACCEPTED') {
          console.log(`[RefundService] Return was received and accepted (refunded) successfully via Returns API. Skipping Order Refund API.`)
          apiSuccess = true
        } else if (
          integration.type === 'shopify' &&
          typeof (adapter as any).refundOrderWithDetails === 'function'
        ) {
          console.log(`[RefundService] Triggering Shopify API refund (with details) for order ${order.marketplaceOrderId}...`)
          const res = await (adapter as any).refundOrderWithDetails(
            order.marketplaceOrderId,
            itemsToRefund,
            order.rawPayload,
            { recordedShopifyRefundIds }
          )
          apiSuccess = Boolean(res?.success)
          shopifyRefundResult = res
        } else {
          console.log(`[RefundService] Triggering API refund for marketplace ${order.marketplace}...`)
          apiSuccess = await adapter.refundOrder(
            order.marketplaceOrderId,
            itemsToRefund,
            order.rawPayload
          )
        }
        if (apiSuccess) {
          console.log(`[RefundService] API refund processed successfully on marketplace.`)

          if (shopifyRefundResult?.shopifyOrder && order.marketplace === 'shopify') {
            try {
              const prevRaw = (order.rawPayload as any) || {}
              const updatedRaw = {
                ...shopifyRefundResult.shopifyOrder,
                ...(prevRaw._shopDomain ? { _shopDomain: prevRaw._shopDomain } : {}),
                ...(prevRaw._integrationId ? { _integrationId: prevRaw._integrationId } : {}),
              }
              await db
                .update(orders)
                .set({ rawPayload: updatedRaw, updatedAt: new Date() })
                .where(eq(orders.id, order.id))
              order.rawPayload = updatedRaw
            } catch (rawErr) {
              console.warn(`[RefundService] Could not persist refreshed Shopify rawPayload:`, rawErr)
            }
          }
          
          if (integration.type === 'otto') {
            const downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
            if (downloadInvoice) {
              try {
                const { marketplaceSyncQueue } = await import('@/workers/marketplace-sync')
                await marketplaceSyncQueue.add(
                  `sync-${order.marketplace}-creditnotes-${order.id}`,
                  {
                    companyId: companyId,
                    marketplace: order.marketplace as any,
                    triggeredByUserId: userId || null,
                    isInvoiceSync: true, // we use this flag to avoid re-syncing orders
                    orderId: order.id,
                  },
                  {
                    delay: 240000, // 4 minutes delay for credit note generation
                    removeOnComplete: true,
                    removeOnFail: true,
                  }
                )
                console.log(`[RefundService] Enqueued delayed marketplace sync job for credit note recovery of order ${order.marketplaceOrderId}`)
              } catch (queueErr) {
                console.error(`[RefundService] Failed to enqueue delayed sync job:`, queueErr)
              }
            }
          }
        } else {
          console.warn(`[RefundService] API refund call returned false status.`)
          return { 
            success: false, 
            error: `API-Rückerstattung bei ${order.marketplace} fehlgeschlagen. Bitte überprüfen Sie die Marktplatz-Verbindung.`
          }
        }
      } catch (err: any) {
        console.error(`[RefundService] Failed to trigger API refund on marketplace:`, err)
        return { 
          success: false, 
          error: `Fehler bei der Kommunikation mit ${order.marketplace}: ${err?.message || 'Unbekannter Fehler'}`
        }
      }
    } else {
      console.log(`[RefundService] Adapter for ${order.marketplace} does not support refundOrder.`)
    }
  }

  // 4. Map and calculate refunded items & EUR totals
  let creditNoteItems: { sku: string; title: string; quantity: number; unitPrice: number; taxRate: number; description: string }[] = []
  const refundedItemsSummary: { sku: string; quantity: number; restock: boolean; amountEur: number }[] = []
  let subtotalAmount = 0
  let taxAmount = 0
  let totalAmount = 0
  let averageTaxRate = 0
  let shopifyRefundId: string | undefined
  let shopifyTargetGrossTotal: number | undefined

  const orderCurrency = (order.currency || 'EUR').toUpperCase()
  const integrationMeta = (integration?.metadata ?? null) as {
    priceSync?: { currencyConversionEnabled?: boolean; targetCurrency?: string; exchangeRate?: number | string }
  } | null
  const priceSyncMeta = integrationMeta?.priceSync
  const conversionRate =
    orderCurrency !== 'EUR' &&
    priceSyncMeta?.currencyConversionEnabled &&
    priceSyncMeta?.targetCurrency?.toUpperCase() === orderCurrency &&
    Number(priceSyncMeta?.exchangeRate) > 0
      ? Number(priceSyncMeta.exchangeRate)
      : 1

  if (order.marketplace === 'shopify') {
    const rawShopifyOrder = shopifyRefundResult?.shopifyOrder || (order.rawPayload as any) || {}
    const shippingCountryCode = get2LetterCountryCode(
      order.shippingCountry || rawShopifyOrder?.shipping_address?.country_code || 'DE'
    )
    const [countryVat] = await db
      .select()
      .from(vatSettings)
      .where(and(eq(vatSettings.companyId, companyId), eq(vatSettings.countryCode, shippingCountryCode)))
      .limit(1)

    let defaultVatRate = 0.19
    const isThirdCountry = countryVat?.vatType === 'third_country'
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

    const taxContext = {
      defaultVatRate,
      isThirdCountry,
    }

    const shopifyRefund = shopifyRefundResult?.shopifyRefund
    if (shopifyRefund) {
      shopifyRefundId = shopifyRefund.id ? String(shopifyRefund.id) : undefined
      const built = buildCreditNoteFromShopifyRefund({
        shopifyRefund,
        shopifyOrder: rawShopifyOrder,
        orderItems: order.items,
        taxContext,
      })

      creditNoteItems = built.items.map((item) => ({
        sku: item.sku,
        title: item.title,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        taxRate: item.taxRate,
        description: item.description,
      }))
      subtotalAmount = built.totals.subtotalAmount
      taxAmount = built.totals.taxAmount
      totalAmount = built.totals.totalAmount
      averageTaxRate = built.totals.averageTaxRate
      shopifyTargetGrossTotal = built.shopifyRefundTotal

      const restockLookup = new Map<string, boolean>()
      for (const ri of itemsToRefund) {
        const cond = resolvedConditions[ri.sku.toLowerCase()] || 'new'
        const isNew = cond.toLowerCase() === 'new' || cond.toLowerCase() === 'neu'
        restockLookup.set(ri.sku.toLowerCase(), ri.restock !== undefined ? ri.restock : isNew)
      }

      for (const item of built.items) {
        if (isAuxiliaryOrderItemSku(item.sku) || item.sku.toUpperCase() === 'ADJUSTMENT') continue
        const willRestock = restockLookup.get(item.sku.toLowerCase()) ?? false
        refundedItemsSummary.push({
          sku: item.sku,
          quantity: item.quantity,
          restock: willRestock,
          amountEur: Number((item.grossTotal / conversionRate).toFixed(2)),
        })
      }
    } else {
      const builtFallback = buildDiscountedShopifyFallbackCreditNote({
        itemsToRefund,
        shopifyOrder: rawShopifyOrder,
        orderItems: order.items,
        taxContext,
      })

      creditNoteItems = builtFallback.items.map((item) => ({
        sku: item.sku,
        title: item.title,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        taxRate: item.taxRate,
        description: item.description,
      }))
      subtotalAmount = builtFallback.totals.subtotalAmount
      taxAmount = builtFallback.totals.taxAmount
      totalAmount = builtFallback.totals.totalAmount
      averageTaxRate = builtFallback.totals.averageTaxRate
      shopifyTargetGrossTotal = builtFallback.totals.totalAmount

      for (const item of builtFallback.items) {
        if (isAuxiliaryOrderItemSku(item.sku)) continue
        const condition = resolvedConditions[item.sku.toLowerCase()] || 'new'
        const isNew = condition.toLowerCase() === 'new' || condition.toLowerCase() === 'neu'
        const origReq = itemsToRefund.find((r) => r.sku.toLowerCase() === item.sku.toLowerCase())
        const willRestock = origReq?.restock !== undefined ? origReq.restock : isNew
        refundedItemsSummary.push({
          sku: item.sku,
          quantity: item.quantity,
          restock: willRestock,
          amountEur: Number((item.grossTotal / conversionRate).toFixed(2)),
        })
      }
    }
  } else {
    for (const refundItem of itemsToRefund) {
      if (refundItem.quantity <= 0) continue

      const matchedOrderItem = order.items.find(
        item => item.sku?.toLowerCase() === refundItem.sku.toLowerCase()
      )

      const condition = resolvedConditions[refundItem.sku.toLowerCase()] || 'new'
      const isNew = condition.toLowerCase() === 'new' || condition.toLowerCase() === 'neu'
      const willRestock = refundItem.restock !== undefined ? refundItem.restock : isNew

      if (!matchedOrderItem) {
        console.warn(`[RefundService] SKU ${refundItem.sku} not found in order ${order.marketplaceOrderId}. Skipping.`)
        refundedItemsSummary.push({
          sku: refundItem.sku,
          quantity: refundItem.quantity,
          restock: willRestock,
          amountEur: 0,
        })
        continue
      }

      const qty = refundItem.quantity
      const netUnitPrice = parseFloat(matchedOrderItem.unitPrice)
      const taxRate = parseFloat(matchedOrderItem.taxRate)
      const lineGross = netUnitPrice * (1 + taxRate) * qty

      refundedItemsSummary.push({
        sku: matchedOrderItem.sku || refundItem.sku,
        quantity: qty,
        restock: willRestock,
        amountEur: Number((lineGross / conversionRate).toFixed(2)),
      })

      creditNoteItems.push({
        sku: matchedOrderItem.sku || 'UNKNOWN',
        title: matchedOrderItem.title,
        quantity: qty,
        unitPrice: netUnitPrice,
        taxRate: taxRate,
        description: matchedOrderItem.title
      })
    }

    const anchored = calculateGrossAnchoredTotals(creditNoteItems)
    subtotalAmount = anchored.subtotalAmount
    taxAmount = anchored.taxAmount
    totalAmount = anchored.totalAmount
    averageTaxRate = anchored.averageTaxRate
  }

  const subtotalAmountEur = Number((subtotalAmount / conversionRate).toFixed(2))
  const taxAmountEur = Number((taxAmount / conversionRate).toFixed(2))
  const refundedAmountEur = Number((totalAmount / conversionRate).toFixed(2))
  const refundedAmount = Number(totalAmount.toFixed(2))

  if (autoCreditNote) {
    // 3. Ensure order has a linked invoice; otherwise generate it first
    if (!order.invoiceId) {
      console.log(`[RefundService] Order ${order.marketplaceOrderId} has no linked invoice. Creating invoice first...`)
      const invoiceResult = await createInvoiceForOrder(order.id, companyId, { txContext: undefined })
      if (!invoiceResult) {
        throw new Error(`Rechnung für Bestellung ${order.marketplaceOrderId} konnte nicht automatisch erzeugt werden.`)
      }
      if (invoiceResult.skipped && invoiceResult.reason !== 'Invoice already exists') {
        throw new Error(`Rechnung für Bestellung ${order.marketplaceOrderId} konnte nicht automatisch erzeugt werden. Grund: ${invoiceResult.reason}`)
      }
      
      // Reload order to obtain invoiceId
      const reloaded = await db.query.orders.findFirst({
        where: eq(orders.id, order.id)
      })
      order.invoiceId = reloaded?.invoiceId || null
    }

    if (!order.invoiceId) {
      throw new Error(`Keine Rechnungs-ID für Bestellung ${order.marketplaceOrderId} vorhanden.`)
    }

    // Fetch original invoice
    const originalInvoice = await db.query.invoices.findFirst({
      where: and(eq(invoices.id, order.invoiceId), eq(invoices.companyId, companyId))
    })

    if (!originalInvoice) {
      throw new Error(`Rechnung ${order.invoiceId} für Bestellung ${order.marketplaceOrderId} nicht gefunden.`)
    }

    if (originalInvoice.status === 'cancelled') {
      throw new Error(`Die Original-Rechnung ${originalInvoice.invoiceNumber} ist bereits storniert.`)
    }

    if (creditNoteItems.length === 0) {
      throw new Error('Keine passenden Artikel für die Rückerstattung in der Bestellung gefunden.')
    }

    // 5. Get company document number settings for Credit Notes
    const [company] = await db.select().from(companies).where(eq(companies.id, companyId)).limit(1)
    if (!company) {
      throw new Error('Unternehmen nicht gefunden.')
    }

    const dbSettings = company.documentNumberSettings as any
    const config = dbSettings?.creditNote || getDefaultSettings('creditNote', company)

    if (config && config.auto) {
      const nextNum = parseInt(config.next, 10) || 1
      const padding = config.padding || 5
      creditNoteNumber = formatDocumentNumber(
        config.format,
        nextNum,
        padding,
        order.customerNumber || '',
        '',
        new Date()
      )
    } else {
      creditNoteNumber = `GS-${Date.now()}`
    }

    // 6. Generate and render Credit Note PDF
    const { renderToBuffer } = await import('@react-pdf/renderer')
    const { InvoiceDocument } = await import('@/components/pdf/invoice')
    const { fetchImageAsBase64 } = await import('@/lib/image-fetcher')
    const logoBase64 = await fetchImageAsBase64(company.logoUrl || undefined)

    console.log(`[RefundService] Rendering Credit Note PDF for document ${creditNoteNumber}...`)
    const displayOrderNumber = getOrderDisplayNumber(order) || order.marketplaceOrderId
    pdfBuffer = await renderToBuffer(
      React.createElement(InvoiceDocument, {
        invoiceNumber: creditNoteNumber,
        date: new Date(),
        dueDate: new Date(),
        orderNumber: displayOrderNumber,
        orderDate: order.marketplacePurchaseDate || undefined,
        customerNumber: order.customerNumber || '–',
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
          footerText: company.invoiceFooter || undefined,
          footerTextEn: company.invoiceFooterEn || undefined,
        },
        recipient: {
          name: originalInvoice.recipientName,
          company: originalInvoice.recipientCompany || '',
          addressAddition: originalInvoice.recipientAddressAddition || '',
          phone: originalInvoice.recipientPhone || '',
          street: originalInvoice.recipientStreet || '',
          zip: originalInvoice.recipientZip || '',
          city: originalInvoice.recipientCity || '',
          country: originalInvoice.recipientCountry || 'DE',
        },
        items: creditNoteItems.map(i => ({
          sku: i.sku,
          title: i.title,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          taxRate: i.taxRate,
        })),
        currency: order.currency,
        paymentMethod: 'Marketplace',
        isCreditNote: true,
        documentType: 'invoice',
        cancelsInvoiceNumber: originalInvoice.invoiceNumber,
        cancelsInvoiceDate: originalInvoice.createdAt || undefined,
        targetGrossTotal: shopifyTargetGrossTotal ?? totalAmount,
      }) as any
    )

    const storageKey = buildInvoiceKey(companyId, creditNoteNumber)
    await uploadDocument(storageKey, pdfBuffer)

    // 8. Save to DB under transaction
    await db.transaction(async (tx) => {
      const [dbCompany] = await tx
        .select()
        .from(companies)
        .where(eq(companies.id, companyId))
        .for('update')

      if (dbCompany) {
        const currentSettings = dbCompany.documentNumberSettings as any || {}
        const config = currentSettings.creditNote || getDefaultSettings('creditNote', dbCompany)
        if (config && config.auto) {
          const nextNum = parseInt(config.next, 10) || 1
          const updatedSettings = {
            ...currentSettings,
            creditNote: {
              ...config,
              next: (nextNum + 1).toString()
            }
          }
          await tx.update(companies)
            .set({ documentNumberSettings: updatedSettings, updatedAt: new Date() })
            .where(eq(companies.id, companyId))
        }
      }

      const [newCreditNoteInvoice] = await tx
        .insert(invoices)
        .values({
          companyId,
          invoiceNumber: creditNoteNumber,
          status: 'issued',
          documentType: 'invoice',
          recipientName: originalInvoice.recipientName,
          recipientCompany: originalInvoice.recipientCompany,
          recipientAddressAddition: originalInvoice.recipientAddressAddition,
          recipientPhone: originalInvoice.recipientPhone,
          recipientStreet: originalInvoice.recipientStreet,
          recipientZip: originalInvoice.recipientZip,
          recipientCity: originalInvoice.recipientCity,
          recipientCountry: originalInvoice.recipientCountry,
          recipientEmail: originalInvoice.recipientEmail,
          currency: order.currency || 'EUR',
          subtotalAmount: subtotalAmount.toFixed(2),
          taxAmount: taxAmount.toFixed(2),
          totalAmount: totalAmount.toFixed(2),
          taxRate: averageTaxRate.toFixed(4),
          isCreditNote: true,
          cancelsInvoiceId: originalInvoice.id,
          dueAt: new Date(),
          pdfStorageKey: storageKey,
          pdfGeneratedAt: new Date(),
          issuedAt: new Date()
        })
        .returning({ id: invoices.id })

      newCreditNoteInvoiceId = newCreditNoteInvoice.id

      await tx.insert(invoiceItems).values(
        creditNoteItems.map((item, index) => ({
          invoiceId: newCreditNoteInvoice.id,
          companyId,
          position: (index + 1).toString(),
          sku: item.sku,
          description: item.description,
          quantity: item.quantity.toString(),
          unitPrice: item.unitPrice.toFixed(4),
          taxRate: item.taxRate.toFixed(4),
          lineTotal: (item.unitPrice * item.quantity).toFixed(2),
        }))
      )

      const existingMetadata = (returnEntry.metadata as Record<string, any>) || {}
      await tx.update(returnsLog)
        .set({
          status: 'bearbeitet',
          notes: `Rückerstattung veranlasst: Gutschrift ${creditNoteNumber} erstellt.`,
          metadata: {
            ...existingMetadata,
            creditNoteId: newCreditNoteInvoice.id,
            ...(shopifyRefundId ? { shopifyRefundId } : {}),
            ...(shopifyTargetGrossTotal !== undefined ? { shopifyRefundTotal: shopifyTargetGrossTotal } : {}),
            refunded_at: new Date().toISOString(),
            refundedItems: itemsToRefund,
            refundedAmountEur,
            currency: 'EUR',
          }
        })
        .where(eq(returnsLog.id, returnLogId))

      await tx.insert(invoiceLogs).values([
        {
          invoiceId: originalInvoice.id,
          companyId,
          userId: userId || null,
          action: 'edited',
          note: `Gutschrift ${creditNoteNumber} für diese Rechnung wurde erzeugt.`
        },
        {
          invoiceId: newCreditNoteInvoice.id,
          companyId,
          userId: userId || null,
          action: 'edited',
          note: `Gutschrift für Retoure erzeugt.`
        }
      ])
    })

    if (autoCreditNote && pdfBuffer && integration && integration.uploadInvoice) {
      const adapter = getAdapterForIntegration(integration)
      if (adapter && adapter.uploadInvoice) {
        const pdfToUpload = pdfBuffer // capture for typescript narrowing
        after(async () => {
          try {
            console.log(`[RefundService] Uploading credit note ${creditNoteNumber} to marketplace...`)
            const isMirakl = order.marketplace.startsWith('mirakl_') || integration.type === 'mirakl_custom'
            if (isMirakl) {
              await (adapter as any).uploadInvoice?.(
                order.marketplaceOrderId,
                pdfToUpload,
                `${creditNoteNumber}.pdf`,
                true // isCreditNote = true
              )
            } else {
              await adapter.uploadInvoice?.(
                order.marketplaceOrderId,
                pdfToUpload,
                `${creditNoteNumber}.pdf`
              )
            }
            console.log(`[RefundService] Credit note uploaded successfully to marketplace.`)
          } catch (err) {
            console.error(`[RefundService] Failed to upload credit note PDF:`, err)
          }
        })
      }
    }
  }

  // If no autoCreditNote, update ReturnsLog here
  if (!autoCreditNote) {
    const existingMetadata = (returnEntry.metadata as Record<string, any>) || {}
    creditNoteNumber = 'Keine generiert (Auto-Gutschrift aus)'
    if (order.marketplace === 'otto') creditNoteNumber = 'Von Otto erstellt'

    await db.update(returnsLog)
      .set({
        status: 'bearbeitet',
        notes: `Rückerstattung veranlasst. ${creditNoteNumber}`,
        metadata: {
          ...existingMetadata,
          refunded_at: new Date().toISOString(),
          refundedItems: itemsToRefund,
          refundedAmountEur,
          currency: 'EUR',
        }
      })
      .where(eq(returnsLog.id, returnLogId))
  }

  console.log(`[RefundService] Refund execution completed successfully for returnLog ${returnLogId}`)

  // 9. Auto-Restock and push to marketplaces
  try {
    const { products } = await import('@/db/schema/products')
    const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
    const stockUpdates: { sku: string, stock: number }[] = []

    for (const refundItem of itemsToRefund) {
      if (refundItem.quantity <= 0) continue
      const upperSku = (refundItem.sku || '').trim().toUpperCase()
      if (isAuxiliaryOrderItemSku(refundItem.sku) || upperSku === 'ADJUSTMENT') continue
      
      const condition = resolvedConditions[refundItem.sku.toLowerCase()] || 'new'
      const isNew = condition.toLowerCase() === 'new' || condition.toLowerCase() === 'neu'
      const shouldRestock = refundItem.restock !== undefined ? refundItem.restock : isNew

      if (shouldRestock) {
        let [product] = await db.select().from(products)
          .where(and(ilike(products.sku, refundItem.sku), eq(products.companyId, companyId)))
          .limit(1)

        // If not found directly by SKU, resolve via marketplace productMappings
        if (!product) {
          const { productMappings } = await import('@/db/schema/products')
          const [mapping] = await db
            .select({ productId: productMappings.productId })
            .from(productMappings)
            .innerJoin(products, eq(products.id, productMappings.productId))
            .where(
              and(
                eq(products.companyId, companyId),
                ilike(productMappings.marketplaceSku, refundItem.sku)
              )
            )
            .limit(1)

          if (mapping) {
            const [mappedProduct] = await db.select().from(products)
              .where(and(eq(products.id, mapping.productId), eq(products.companyId, companyId)))
              .limit(1)
            product = mappedProduct
          }
        }

        if (product) {
          const currentStock = parseInt(product.currentStock?.toString() || '0', 10)
          const newStock = currentStock + refundItem.quantity

          await db.update(products)
            .set({ currentStock: newStock.toString(), updatedAt: new Date() })
            .where(eq(products.id, product.id))

          console.log(`[RefundService] Restocked ${refundItem.quantity}x ${refundItem.sku} (catalog SKU ${product.sku}). New stock: ${newStock}`)
          stockUpdates.push({ sku: product.sku, stock: newStock })
        } else {
          console.log(`[RefundService] Could not find product with SKU ${refundItem.sku} in DB for restock.`)
        }
      } else {
        console.log(`[RefundService] Skipping restock for ${refundItem.sku} due to condition: ${condition}`)
      }
    }

    if (stockUpdates.length > 0) {
      console.log(`[RefundService] Triggering marketplace sync for ${stockUpdates.length} restocked items...`)
      const runPush = async () => {
        try {
          await pushUpdatesToMarketplaces(companyId, stockUpdates)
        } catch (err) {
          console.error(`[RefundService] Error during background marketplace sync:`, err)
        }
      }
      try {
        after(runPush)
      } catch {
        runPush().catch(console.error)
      }
    }
  } catch (restockErr) {
    console.error(`[RefundService] Error during auto-restock:`, restockErr)
  }

  return {
    success: true,
    creditNoteNumber,
    creditNoteId: newCreditNoteInvoiceId || undefined,
    refundedAmountEur,
    currency: 'EUR',
    refundedAmount,
    orderCurrency,
    subtotalAmountEur,
    taxAmountEur,
    refundedItems: refundedItemsSummary,
  }
}
