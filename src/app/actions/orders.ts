'use server'

import { requireAuth } from '@/lib/session'
import { db } from '@/db/client'
import { orders, orderItems } from '@/db/schema/orders'
import { invoices } from '@/db/schema/invoices'
import { companies } from '@/db/schema/companies'
import { eq, and, inArray, sql, or, like } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { normalizePostalCode } from '@/lib/postal-codes'
import { isAmazonSwitzerlandOrder, getOrderNoInvoiceReason } from '@/lib/orders'

export async function archiveOrderAction(orderId: string) {
  try {
    const auth = await requireAuth()

    await db
      .update(orders)
      .set({ isArchived: true })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: 'Bestellung wurde erfolgreich archiviert.' }
  } catch (error) {
    console.error('Error archiving order:', error)
    return { error: 'Fehler beim Archivieren der Bestellung.' }
  }
}

export async function archiveOrdersBulkAction(orderIds: string[]) {
  try {
    const auth = await requireAuth()

    if (!orderIds || orderIds.length === 0) {
      return { error: 'Keine Bestellungen ausgewählt.' }
    }

    await db
      .update(orders)
      .set({ isArchived: true })
      .where(
        and(
          inArray(orders.id, orderIds),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: `${orderIds.length} Bestellung(en) wurden erfolgreich archiviert.` }
  } catch (error) {
    console.error('Error archiving orders:', error)
    return { error: 'Fehler beim Archivieren der Bestellungen.' }
  }
}

export async function unarchiveOrderAction(orderId: string) {
  try {
    const auth = await requireAuth()

    await db
      .update(orders)
      .set({ isArchived: false })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: 'Bestellung wurde erfolgreich aus dem Archiv wiederhergestellt.' }
  } catch (error) {
    console.error('Error unarchiving order:', error)
    return { error: 'Fehler beim Wiederherstellen der Bestellung.' }
  }
}

export async function unarchiveOrdersBulkAction(orderIds: string[]) {
  try {
    const auth = await requireAuth()

    if (!orderIds || orderIds.length === 0) {
      return { error: 'Keine Bestellungen ausgewählt.' }
    }

    await db
      .update(orders)
      .set({ isArchived: false })
      .where(
        and(
          inArray(orders.id, orderIds),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: `${orderIds.length} Bestellung(en) wurden erfolgreich wiederhergestellt.` }
  } catch (error) {
    console.error('Error unarchiving orders:', error)
    return { error: 'Fehler beim Wiederherstellen der Bestellungen.' }
  }
}

export async function updateOrderStatusAction(
  orderId: string, 
  status: any,
  scheduledShipmentDate?: string | Date | null
) {
  try {
    const auth = await requireAuth()

    if (status === 'invoiced') {
      const [currentOrder] = await db
        .select({ status: orders.status })
        .from(orders)
        .where(
          and(
            eq(orders.id, orderId),
            eq(orders.companyId, auth.activeCompanyId)
          )
        )
        .limit(1)

      if (currentOrder && currentOrder.status === 'shipped') {
        return { error: 'Der Status "versendet" darf nicht mit "invoiced" überschrieben werden.' }
      }
    }

    const updateData: any = { 
      status,
      updatedAt: new Date()
    }

    if (status === 'later_shipment') {
      if (scheduledShipmentDate !== undefined) {
        updateData.scheduledShipmentDate = scheduledShipmentDate ? new Date(scheduledShipmentDate) : null
      }
    } else if (status === 'pending') {
      updateData.scheduledShipmentDate = null
    }

    await db
      .update(orders)
      .set(updateData)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: 'Status wurde aktualisiert.' }
  } catch (error) {
    console.error('Error updating order status:', error)
    return { error: 'Fehler beim Aktualisieren des Status.' }
  }
}

export async function updateOrderScheduledShipmentDateAction(
  orderId: string,
  scheduledDate: string | Date | null
) {
  try {
    const auth = await requireAuth()

    const dateVal = scheduledDate ? new Date(scheduledDate) : null

    await db
      .update(orders)
      .set({
        status: 'later_shipment',
        scheduledShipmentDate: dateVal,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: 'Versandtermin wurde gespeichert.' }
  } catch (error) {
    console.error('Error updating scheduled shipment date:', error)
    return { error: 'Fehler beim Speichern des Versandtermins.' }
  }
}

export async function bulkScheduleLaterShipmentAction(
  orderIds: string[],
  scheduledDate: string | Date | null
) {
  try {
    const auth = await requireAuth()

    if (!orderIds || orderIds.length === 0) {
      return { error: 'Keine Bestellungen ausgewählt.' }
    }

    const dateVal = scheduledDate ? new Date(scheduledDate) : null

    await db
      .update(orders)
      .set({
        status: 'later_shipment',
        scheduledShipmentDate: dateVal,
        updatedAt: new Date()
      })
      .where(
        and(
          inArray(orders.id, orderIds),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: `${orderIds.length} Bestellungen auf 'Späterer Versand' gesetzt.` }
  } catch (error) {
    console.error('Error in bulkScheduleLaterShipmentAction:', error)
    return { error: 'Fehler beim Aktualisieren der ausgewählten Bestellungen.' }
  }
}

import {
  extractUsStateFromCity,
  isUsShippingCountry,
  normalizeUsStateCode,
  resolveBillingAddress,
} from '@/lib/order-address'

export async function updateOrderAddressAction(
  orderId: string,
  address: {
    shippingName: string
    shippingCompany?: string
    shippingAddressAddition?: string
    shippingStreet: string
    shippingZip: string
    shippingCity: string
    shippingState?: string
    shippingCountry: string
    buyerPhone?: string
    buyerEmail?: string
  }
) {
  try {
    const auth = await requireAuth()

    const [order] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    const currentRaw = (order.rawPayload as any) || {}
    let updatedRaw = { ...currentRaw }

    // If no manual billing address is explicitly stored yet, preserve the order's existing
    // billing address BEFORE changing the shipping address, so that the billing address
    // remains completely unchanged!
    if (!currentRaw.manualBillingAddress) {
      const existingBilling = resolveBillingAddress(order)
      if (existingBilling) {
        updatedRaw.manualBillingAddress = existingBilling
      }
    }

    let cleanedCity = (address.shippingCity || '').trim()
    if (address.shippingState !== undefined) {
      const trimmedState = address.shippingState.trim()
      if (trimmedState) {
        const normalizedState = isUsShippingCountry(address.shippingCountry)
          ? normalizeUsStateCode(trimmedState) ?? trimmedState
          : trimmedState
        updatedRaw.shippingState = normalizedState
        if (isUsShippingCountry(address.shippingCountry)) {
          const cityState = extractUsStateFromCity(cleanedCity)
          if (cityState && cityState.stateCode === normalizedState) {
            cleanedCity = cityState.cleanCity
          }
        }
      } else {
        delete updatedRaw.shippingState
      }
    }

    await db
      .update(orders)
      .set({
        shippingName: address.shippingName,
        shippingCompany: address.shippingCompany,
        shippingAddressAddition: address.shippingAddressAddition,
        shippingStreet: address.shippingStreet,
        shippingZip: normalizePostalCode(address.shippingZip, address.shippingCountry),
        shippingCity: cleanedCity,
        shippingCountry: address.shippingCountry,
        shippingPhone: address.buyerPhone || (order as any).shippingPhone,
        buyerEmail: order.buyerEmail || address.buyerEmail,
        rawPayload: updatedRaw,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    // Invalidate cached delivery note so subsequent opens regenerate it with the new delivery address
    try {
      const { deleteDocument, buildDeliveryNoteKey } = await import('@/lib/storage')
      await deleteDocument(buildDeliveryNoteKey(auth.activeCompanyId, orderId))
    } catch {
      // Non-fatal
    }

    revalidatePath('/orders')
    return { success: true, message: 'Lieferadresse wurde erfolgreich aktualisiert.' }
  } catch (error) {
    console.error('Error updating order address:', error)
    return { error: 'Fehler beim Aktualisieren der Lieferadresse.' }
  }
}

export async function generateOrDownloadInvoicesBulkAction(orderIds: string[]) {
  try {
    const auth = await requireAuth()

    if (!orderIds || orderIds.length === 0) {
      return { error: 'Keine Bestellungen ausgewählt.' }
    }

    const { isNull, inArray } = await import('drizzle-orm')
    const { marketplaceIntegrations } = await import('@/db/schema/integrations')
    const { createInvoiceForOrder } = await import('@/lib/invoice-service')
    const { downloadAndSaveMarketplaceInvoice, getAdapterForIntegration } = await import('@/workers/marketplace-sync')

    // Fetch the candidate orders belonging to this company that don't have an invoice yet
    const candidateOrders = await db
      .select()
      .from(orders)
      .where(
        and(
          inArray(orders.id, orderIds),
          eq(orders.companyId, auth.activeCompanyId),
          isNull(orders.invoiceId)
        )
      )

    if (candidateOrders.length === 0) {
      return { error: 'Keine der ausgewählten Bestellungen benötigt eine neue Rechnung.' }
    }

    let successCount = 0
    let errorCount = 0
    const errorsList: { orderNumber: string; error: string }[] = []

    // Fetch all integrations for the company once to avoid querying database in a loop
    const integrations = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.isActive, true)
        )
      )

    const billableCandidates = candidateOrders.filter((order) => isAmazonSwitzerlandOrder(order) || !getOrderNoInvoiceReason(order))
    if (billableCandidates.length === 0) {
      const firstReason = getOrderNoInvoiceReason(candidateOrders[0]) || 'Für die ausgewählten Bestellungen wird keine Rechnung erstellt.'
      return { error: firstReason }
    }

    for (const order of billableCandidates) {
      if (isAmazonSwitzerlandOrder(order)) {
        errorsList.push({ orderNumber: order.marketplaceOrderId, error: 'Für Amazon-Bestellungen in die Schweiz darf keine Rechnung erstellt werden.' })
        errorCount++
        continue
      }

      const integration = integrations.find(i => 
        i.type === order.marketplace ||
        (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
        (i.type === 'mirakl_custom' && 
         ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
      )

      if (!integration) {
        errorsList.push({ orderNumber: order.marketplaceOrderId, error: `Keine aktive Marktplatz-Integration für '${order.marketplace}' gefunden.` })
        errorCount++
        continue
      }

      let downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
      let autoInvoice = !!integration.autoInvoice

      // Allow manual override: If the user clicked the button, they want to generate/download invoices
      // regardless of the automation settings.
      if (!downloadInvoice && !autoInvoice) {
        const isOtto = integration.type === 'otto'
        const isAboutYou = integration.type === 'aboutyou'
        const isLimango = integration.type === 'mirakl_custom' && ((integration.metadata as any)?.customName || '').toLowerCase().includes('limango')
        
        if (isOtto || isAboutYou || isLimango) {
          downloadInvoice = true
        } else {
          autoInvoice = true
        }
      }

      const adapter = getAdapterForIntegration(integration)

      try {
        if (downloadInvoice) {
          if (adapter) {
            const downloaded = await downloadAndSaveMarketplaceInvoice(order.id, order.companyId, adapter)
            if (downloaded) {
              successCount++
              if ((integration.metadata as any)?.autoEmailInvoice) {
                try {
                  const { autoSendInvoiceEmailForOrder } = await import('@/lib/invoice-email-service')
                  await autoSendInvoiceEmailForOrder({
                    orderId: order.id,
                    companyId: order.companyId,
                    integration,
                    userId: auth.userId,
                  })
                } catch (emailErr) {
                  console.error(`[Bulk Invoices Action] Warning: Auto-email failed for order ${order.marketplaceOrderId}:`, emailErr)
                }
              }
            }
            // If not downloaded, we intentionally skip adding an error here because 
            // the background worker will automatically retry downloading it later once 
            // the marketplace generates the invoice.
          } else {
            errorsList.push({ orderNumber: order.marketplaceOrderId, error: 'Marktplatz-Schnittstelle (Adapter) konnte nicht initialisiert werden.' })
            errorCount++
          }
        } else if (autoInvoice) {
          const invResult = await createInvoiceForOrder(order.id, order.companyId)
          if (invResult && 'pdfBuffer' in invResult) {
            if (integration.uploadInvoice && adapter?.uploadInvoice) {
              try {
                await adapter.uploadInvoice(
                  order.marketplaceOrderId,
                  invResult.pdfBuffer,
                  `${invResult.invoiceNumber}.pdf`
                )
              } catch (uploadErr) {
                console.error(`[Bulk Invoices Action] Warning: Upload to marketplace failed for order ${order.marketplaceOrderId}:`, uploadErr)
              }
            }
            if ((integration.metadata as any)?.autoEmailInvoice) {
              try {
                const { autoSendInvoiceEmailForOrder } = await import('@/lib/invoice-email-service')
                await autoSendInvoiceEmailForOrder({
                  orderId: order.id,
                  companyId: order.companyId,
                  invoiceId: 'invoiceId' in invResult ? invResult.invoiceId : undefined,
                  pdfBuffer: invResult.pdfBuffer,
                  invoiceNumber: invResult.invoiceNumber,
                  integration,
                  userId: auth.userId,
                })
              } catch (emailErr) {
                console.error(`[Bulk Invoices Action] Warning: Auto-email failed for order ${order.marketplaceOrderId}:`, emailErr)
              }
            }
            successCount++
          } else {
            const reason = (invResult && 'reason' in invResult) ? invResult.reason : 'Unbekannter Fehler bei der PDF-Erstellung'
            errorsList.push({ orderNumber: order.marketplaceOrderId, error: reason })
            errorCount++
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error(`[Bulk Invoices Action] Error generating invoice for order ${order.marketplaceOrderId}:`, err)
        errorsList.push({ orderNumber: order.marketplaceOrderId, error: errMsg })
        errorCount++
      }
    }

    revalidatePath('/orders')

    return {
      success: errorCount === 0,
      successCount,
      errorCount,
      errorsList,
      message: `${successCount} Rechnung(en) erfolgreich erstellt/abgerufen.${errorCount > 0 ? ` Bei ${errorCount} Bestellung(en) sind Fehler aufgetreten.` : ''}`
    }
  } catch (error) {
    console.error('Error generating or downloading bulk invoices:', error)
    return { error: 'Fehler beim Erstellen/Abrufen der Rechnungen.' }
  }
}

export async function markOrderAsShippedManuallyAction(
  orderId: string,
  trackingNumber?: string,
  carrier?: string,
  confirmOnMarketplace = true,
  returnTrackingNumber?: string
) {
  try {
    const auth = await requireAuth()

    // 1. Fetch order
    const [order] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    // 2. Update local order status
    await db
      .update(orders)
      .set({
        status: 'shipped',
        trackingNumber: trackingNumber || null,
        returnTrackingNumber: returnTrackingNumber || order.returnTrackingNumber || null,
        marketplaceConfirmationStatus: confirmOnMarketplace && order.marketplace !== 'manual' ? 'pending' : 'not_applicable',
        updatedAt: new Date()
      })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    // 3. Auto-generate / Auto-upload invoice if enabled
    try {
      const { marketplaceIntegrations } = await import('@/db/schema/integrations')
      const activeIntegrations = await db
        .select()
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
            eq(marketplaceIntegrations.isActive, true)
          )
        )

      const integration = activeIntegrations.find(i => 
        i.type === order.marketplace ||
        (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
        (i.type === 'mirakl_custom' && 
         ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
      )

      const autoInvoiceEnabledAt = (integration?.metadata as any)?.autoInvoiceEnabledAt
      const thresholdDate = autoInvoiceEnabledAt
        ? new Date(autoInvoiceEnabledAt)
        : new Date('2026-05-26T12:00:00Z')
      const isOrderNew = order.createdAt >= thresholdDate

      if (integration?.autoInvoice && isOrderNew && !order.invoiceId && !isAmazonSwitzerlandOrder(order) && !getOrderNoInvoiceReason(order)) {
        console.log(`[Manual-Shipment-Action] Auto-generating invoice for order ${order.marketplaceOrderId} during manual shipment...`)
        const { createInvoiceForOrder } = await import('@/lib/invoice-service')
        const invResult = await createInvoiceForOrder(order.id, auth.activeCompanyId)
        
        // Upload if enabled
        if (invResult && 'pdfBuffer' in invResult && integration.uploadInvoice) {
          const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
          const adapter = getAdapterForIntegration(integration)
          if (adapter?.uploadInvoice) {
            console.log(`[Manual-Shipment-Action] Auto-uploading invoice for order ${order.marketplaceOrderId}...`)
            await adapter.uploadInvoice(
              order.marketplaceOrderId,
              invResult.pdfBuffer,
              `${invResult.invoiceNumber}.pdf`
            )
          }
        }

        // Auto-email invoice to customer if enabled (Standard: off)
        if (integration && (integration.metadata as any)?.autoEmailInvoice) {
          const { autoSendInvoiceEmailForOrder } = await import('@/lib/invoice-email-service')
          await autoSendInvoiceEmailForOrder({
            orderId: order.id,
            companyId: auth.activeCompanyId,
            invoiceId: invResult && 'invoiceId' in invResult ? invResult.invoiceId : undefined,
            pdfBuffer: invResult && 'pdfBuffer' in invResult ? invResult.pdfBuffer : undefined,
            invoiceNumber: invResult && 'invoiceNumber' in invResult ? invResult.invoiceNumber : undefined,
            integration,
            userId: auth.userId,
          })
        }
      } else if (order.invoiceId && integration && (integration.metadata as any)?.autoEmailInvoice) {
        const { autoSendInvoiceEmailForOrder } = await import('@/lib/invoice-email-service')
        await autoSendInvoiceEmailForOrder({
          orderId: order.id,
          companyId: auth.activeCompanyId,
          invoiceId: order.invoiceId,
          integration,
          userId: auth.userId,
        })
      }
    } catch (invError) {
      console.error(`[Manual-Shipment-Action] Failed to auto-generate/upload invoice for order ${order.marketplaceOrderId}:`, invError)
      try {
        const { marketplaceSyncQueue } = await import('@/workers/marketplace-sync')
        await marketplaceSyncQueue.add(
          `sync-${order.marketplace}-invoices-${order.id}`,
          {
            companyId: auth.activeCompanyId,
            marketplace: order.marketplace as any,
            triggeredByUserId: auth.userId,
            isInvoiceSync: true,
            orderId: order.id,
          },
          {
            delay: 60000,
            removeOnComplete: true,
            removeOnFail: true,
          }
        )
      } catch (queueErr) {
        console.error(`[Manual-Shipment-Action] Failed to enqueue recovery job:`, queueErr)
      }
    }

    // 4. Confirm shipment on marketplace if selected
    let warning: string | undefined = undefined
    if (confirmOnMarketplace && order.marketplaceOrderId) {
      try {
        const { marketplaceIntegrations } = await import('@/db/schema/integrations')
        const activeIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(
            and(
              eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
              eq(marketplaceIntegrations.isActive, true)
            )
          )

        const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
        const integration = activeIntegrations.find(i => 
          i.type === order.marketplace ||
          (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
          (i.type === 'mirakl_custom' && 
           ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
        )

        if (integration) {
          const adapter = getAdapterForIntegration(integration)
          if (adapter && typeof adapter.confirmShipment === 'function') {
            console.log(`[Manual-Shipment-Action] Triggering confirmation for ${order.marketplaceOrderId} on ${order.marketplace}`)
            
            const isOtto = order.marketplace === 'otto'
            const ottoReturnAddressCarrierId = isOtto ? (integration.metadata as any)?.returnAddressCarrierId : undefined

            const targetMarketplaceOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || order.marketplaceOrderId
            await (adapter as any).confirmShipment(
              targetMarketplaceOrderId,
              trackingNumber || '',
              carrier || 'Other',
              returnTrackingNumber || order.returnTrackingNumber || undefined,
              order.rawPayload,
              isOtto ? ottoReturnAddressCarrierId : undefined
            )

            // Mark confirmation as success in DB
            await db
              .update(orders)
              .set({
                marketplaceConfirmationStatus: 'confirmed',
                marketplaceConfirmationError: null,
                marketplaceConfirmedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(eq(orders.id, order.id))

            // Auto-download invoice after shipping confirmation if enabled
            const downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
            if (downloadInvoice) {
              console.log(`[Manual-Shipment-Action] Scheduled invoice download for order ${order.marketplaceOrderId}`)
              await new Promise(resolve => setTimeout(resolve, 1000))
              try {
                const { downloadAndSaveMarketplaceInvoice } = await import('@/workers/marketplace-sync')
                await downloadAndSaveMarketplaceInvoice(order.id, auth.activeCompanyId, adapter)
              } catch (err) {
                console.error(`[Manual-Shipment-Action] Immediate invoice download failed:`, err)
              }

              try {
                const { marketplaceSyncQueue } = await import('@/workers/marketplace-sync')
                await marketplaceSyncQueue.add(
                  `sync-${order.marketplace}-invoices-${order.id}`,
                  {
                    companyId: auth.activeCompanyId,
                    marketplace: order.marketplace as any,
                    triggeredByUserId: auth.userId,
                    isInvoiceSync: true,
                    orderId: order.id,
                  },
                  {
                    delay: 240000, // 4 minutes delay
                    removeOnComplete: true,
                    removeOnFail: true,
                  }
                )
                console.log(`[Manual-Shipment-Action] Enqueued delayed marketplace sync job for invoice recovery of order ${order.marketplaceOrderId}`)
              } catch (queueErr) {
                console.error(`[Manual-Shipment-Action] Failed to enqueue delayed sync job:`, queueErr)
              }
            }
          }
        }
      } catch (confirmErr: any) {
        const msg = confirmErr?.message ?? String(confirmErr)
        console.error(`[Manual-Shipment-Action] Marketplace confirmation failed:`, msg)

        const isAlreadyShipped = 
          msg.toLowerCase().includes('bereits auf otto als versendet') ||
          msg.toLowerCase().includes('position_item_included_in_other_shipment') ||
          msg.toLowerCase().includes('already shipped') ||
          msg.toLowerCase().includes('already fulfilled') ||
          msg.toLowerCase().includes('is already fulfilled') ||
          msg.toLowerCase().includes("current status is 'shipped'") ||
          msg.toLowerCase().includes('current status is "shipped"')

        if (isAlreadyShipped) {
          console.log(`[Manual-Shipment-Action] Order ${order.marketplaceOrderId} was already marked as shipped on ${order.marketplace}. Treating as confirmed.`)
          await db
            .update(orders)
            .set({
              marketplaceConfirmationStatus: 'confirmed',
              marketplaceConfirmationError: null,
              marketplaceConfirmedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, order.id))
        } else {
          warning = `Bestellung wurde lokal auf "versendet" gestellt, aber die Übertragung an den Marktplatz ist fehlgeschlagen: ${msg}`
          // Persist failure in DB
          await db
            .update(orders)
            .set({
              marketplaceConfirmationStatus: 'failed',
              marketplaceConfirmationError: warning,
              updatedAt: new Date(),
            })
            .where(eq(orders.id, order.id))
        }
      }
    }

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return { 
      success: true, 
      warning,
      message: warning || 'Bestellung wurde erfolgreich als versendet markiert.' 
    }
  } catch (error) {
    console.error('Error marking order as shipped manually:', error)
    return { error: 'Fehler beim Markieren der Bestellung als versendet.' }
  }
}

export async function updateOrderBillingAddressAction(
  orderId: string,
  address: {
    buyerName: string
    company?: string
    addressAddition?: string
    street: string
    zip: string
    city: string
    country: string
    phone?: string
    buyerEmail?: string
  }
) {
  try {
    const auth = await requireAuth()

    const [order] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    if (order.invoiceId) {
      await db
        .update(invoices)
        .set({
          recipientName: address.buyerName,
          recipientCompany: address.company,
          recipientAddressAddition: address.addressAddition,
          recipientPhone: address.phone,
          recipientStreet: address.street,
          recipientZip: address.zip,
          recipientCity: address.city,
          recipientCountry: address.country,
        })
        .where(
          and(
            eq(invoices.id, order.invoiceId),
            eq(invoices.companyId, auth.activeCompanyId)
          )
        )

      const { regenerateInvoicePdf } = await import('@/lib/invoice-service')
      await regenerateInvoicePdf(order.invoiceId, auth.activeCompanyId)
    }

    const currentRaw = (order.rawPayload as any) || {}
    const updatedRaw = {
      ...currentRaw,
      manualBillingAddress: {
        name: address.buyerName,
        company: address.company,
        addressAddition: address.addressAddition,
        phone: address.phone,
        street: address.street,
        zip: address.zip,
        city: address.city,
        country: address.country,
        email: address.buyerEmail
      }
    }

    await db
      .update(orders)
      .set({
        buyerName: address.buyerName,
        buyerEmail: address.buyerEmail,
        rawPayload: updatedRaw,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: 'Rechnungsadresse wurde erfolgreich aktualisiert.' }
  } catch (error) {
    console.error('Error updating billing address:', error)
    return { error: 'Fehler beim Aktualisieren der Rechnungsadresse.' }
  }
}

export async function getOrderLabelsAction(orderId: string) {
  try {
    const auth = await requireAuth()
    const [order] = await db
      .select({ labelUrl: orders.labelUrl, returnLabelUrl: orders.returnLabelUrl })
      .from(orders)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)
    
    return { success: true, labelUrl: order?.labelUrl, returnLabelUrl: order?.returnLabelUrl }
  } catch (error) {
    console.error('Error fetching labels:', error)
    return { error: 'Fehler beim Laden der Etiketten.' }
  }
}

export async function updateOrderNotesAction(orderId: string, notes: string | null) {
  try {
    const auth = await requireAuth()

    await db
      .update(orders)
      .set({ 
        notes,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    return { success: true, message: 'Notiz wurde erfolgreich gespeichert.' }
  } catch (error) {
    console.error('Error updating order notes:', error)
    return { error: 'Fehler beim Speichern der Notiz.' }
  }
}

export async function refundOrderAction(orderId: string) {
  try {
    const auth = await requireAuth()

    const order = await db.query.orders.findFirst({
      where: and(
        eq(orders.id, orderId),
        eq(orders.companyId, auth.activeCompanyId)
      ),
      with: { items: true }
    })

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    if (!order.items || order.items.length === 0) {
      return { error: 'Bestellung hat keine Artikel, die erstattet werden können.' }
    }

    const { returnsLog, returnedItems } = await import('@/db/schema/returns')

    // Find previous returns to calculate already refunded quantities
    const previousReturns = await db.select().from(returnsLog).where(
      eq(returnsLog.orderId, order.id)
    )
    
    // We only care about returns that have metadata.refundedItems (from executeRefund)
    const refundedCounts: Record<string, number> = {}
    for (const ret of previousReturns) {
      if (ret.status === 'bearbeitet' && ret.metadata && (ret.metadata as any).refundedItems) {
        const items = (ret.metadata as any).refundedItems as any[]
        for (const item of items) {
          const skuKey = (item.sku || '').toLowerCase().trim()
          if (skuKey) {
            refundedCounts[skuKey] = (refundedCounts[skuKey] || 0) + (Number(item.quantity) || 0)
          }
        }
      }
    }

    const { allocateRefundsToOrderItems } = await import('@/lib/order-refunds')
    const allocatedItems = allocateRefundsToOrderItems(order.items, refundedCounts)

    const itemsToRefund: { sku: string; quantity: number }[] = []
    const skuMap = new Map<string, { sku: string; quantity: number }>()
    for (const item of allocatedItems) {
      if (order.marketplace === 'shopify' && (item.sku || '').toUpperCase().trim() === 'DISCOUNT') {
        continue
      }
      if (item.remainingQtyToRefund > 0) {
        const sku = item.sku || 'UNKNOWN'
        const existing = skuMap.get(sku)
        if (existing) {
          existing.quantity += item.remainingQtyToRefund
        } else {
          const entry = { sku, quantity: item.remainingQtyToRefund }
          skuMap.set(sku, entry)
          itemsToRefund.push(entry)
        }
      }
    }

    if (itemsToRefund.length === 0) {
      return { error: 'Diese Bestellung wurde bereits vollständig erstattet.' }
    }

    // Create a new return log for this manual refund
    const [newReturn] = await db.insert(returnsLog).values({
      companyId: auth.activeCompanyId,
      orderId: order.id,
      orderNumber: order.marketplaceOrderId,
      customerName: order.buyerName || 'Unbekannt',
      status: 'offen', // Will be set to 'bearbeitet' by executeRefund
      marketplace: order.marketplace,
      notes: 'Manuelle vollständige Erstattung aus dem Dashboard',
      scannedAt: new Date(),
      receivedAt: new Date()
    }).returning({ id: returnsLog.id })

    // Insert all items to refund
    await db.insert(returnedItems).values(
      itemsToRefund.map(item => ({
        returnLogId: newReturn.id,
        skuOrProductName: item.sku,
        quantity: item.quantity,
        condition: 'new',
        notes: 'Manuelle Erstattung'
      }))
    )

    const { executeRefund } = await import('@/lib/refund-service')

    const result = await executeRefund({
      companyId: auth.activeCompanyId,
      returnLogId: newReturn.id,
      itemsToRefund,
      userId: auth.userId
    })

    revalidatePath('/orders')
    revalidatePath('/returns')

    if (!result.success) {
      return { error: result.error || 'Fehler bei der Rückerstattung.' }
    }

    return { 
      success: true, 
      message: `Rückerstattung veranlasst.${result.creditNoteNumber ? ` Gutschrift ${result.creditNoteNumber} wurde erzeugt.` : ''}` 
    }
  } catch (error: any) {
    console.error('Error refunding order manually:', error)
    return { error: error.message || 'Fehler bei der Rückerstattung.' }
  }
}

export async function refundOrderPartialAction(orderId: string, itemsToRefund: { sku: string; quantity: number; restock?: boolean }[]) {
  try {
    const auth = await requireAuth()

    const order = await db.query.orders.findFirst({
      where: and(
        eq(orders.id, orderId),
        eq(orders.companyId, auth.activeCompanyId)
      ),
      with: { items: true }
    })

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    if (!order.items || order.items.length === 0) {
      return { error: 'Bestellung hat keine Artikel, die erstattet werden können.' }
    }

    const { returnsLog, returnedItems } = await import('@/db/schema/returns')

    // Create a new return log for this partial refund
    const [newReturn] = await db.insert(returnsLog).values({
      companyId: auth.activeCompanyId,
      orderId: order.id,
      orderNumber: order.marketplaceOrderId,
      customerName: order.buyerName || 'Unbekannt',
      status: 'offen', // Will be set to 'bearbeitet' by executeRefund
      marketplace: order.marketplace,
      notes: 'Erstattung aus dem Dashboard',
      scannedAt: new Date(),
      receivedAt: new Date()
    }).returning({ id: returnsLog.id })

    // Insert the refunded items into returnedItems
    await db.insert(returnedItems).values(
      itemsToRefund.map(item => ({
        returnLogId: newReturn.id,
        skuOrProductName: item.sku || 'UNKNOWN',
        quantity: Number(item.quantity),
        condition: item.restock === false ? 'defective' : 'new',
        notes: 'Erstattung aus dem Dashboard'
      }))
    )

    const { executeRefund } = await import('@/lib/refund-service')

    const result = await executeRefund({
      companyId: auth.activeCompanyId,
      returnLogId: newReturn.id,
      itemsToRefund,
      userId: auth.userId
    })

    revalidatePath('/orders')
    revalidatePath('/returns')

    if (!result.success) {
      return { error: result.error || 'Fehler bei der Rückerstattung.' }
    }

    return result
  } catch (error: any) {
    console.error('Error refunding order manually:', error)
    return { error: error.message || 'Fehler bei der Rückerstattung.' }
  }
}

export async function cancelOrderAction(
  orderId: string,
  options?: {
    reason?: string
    syncToMarketplace?: boolean
    cancelInvoice?: boolean
  }
) {
  try {
    const auth = await requireAuth()

    const order = await db.query.orders.findFirst({
      where: and(
        eq(orders.id, orderId),
        eq(orders.companyId, auth.activeCompanyId)
      ),
      with: { items: true }
    })

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    if (order.status === 'cancelled') {
      return { error: 'Bestellung ist bereits storniert.' }
    }

    const reason = options?.reason || 'Auf Kundenwunsch storniert'
    const syncToMarketplace = options?.syncToMarketplace !== false
    let marketplaceMessage = ''

    if (syncToMarketplace) {
      const { marketplaceIntegrations } = await import('@/db/schema/integrations')
      const activeIntegrations = await db
        .select()
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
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

      if (integration) {
        const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
        const adapter = getAdapterForIntegration(integration)
        if (adapter && adapter.cancelOrder) {
          const cancelResult = await adapter.cancelOrder(
            order.marketplaceOrderId,
            order.rawPayload,
            order.items?.map(i => ({ sku: i.sku ?? undefined, quantity: Number(i.quantity) || 1 })) || [],
            reason
          )
          if (cancelResult && cancelResult.message) {
            marketplaceMessage = ` (${cancelResult.message})`
          }
        }
      }
    }

    // Optionally cancel linked invoice if exists
    if (options?.cancelInvoice && order.invoiceId) {
      try {
        const { cancelInvoiceAction } = await import('@/app/actions/invoices')
        const invRes = await cancelInvoiceAction(order.invoiceId)
        if (invRes && (invRes as any).success) {
          marketplaceMessage += ' (Rechnung wurde storniert)'
        }
      } catch (invErr: any) {
        console.error('Failed to cancel linked invoice:', invErr)
      }
    }

    const currentNotes = order.notes ? `${order.notes} | ` : ''
    const cancellationNote = `${currentNotes}[Storniert am ${new Date().toLocaleDateString('de-DE')}: ${reason}${marketplaceMessage}]`

    await db
      .update(orders)
      .set({
        status: 'cancelled',
        notes: cancellationNote,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')

    return {
      success: true,
      message: `Bestellung ${order.marketplaceOrderId} erfolgreich storniert.${marketplaceMessage}`
    }
  } catch (error: any) {
    console.error('Error cancelling order:', error)
    return { error: error.message || 'Fehler beim Stornieren der Bestellung.' }
  }
}

export interface SplitOrderItemInput {
  itemId: string
  splitQuantity: number
}

export async function splitOrderAction(
  orderId: string,
  itemsToSplit: SplitOrderItemInput[],
  newOrderStatus: 'pending' | 'later_shipment' = 'pending',
  scheduledShipmentDate?: string | Date | null,
  splitNote?: string
) {
  try {
    const auth = await requireAuth()

    const order = await db.query.orders.findFirst({
      where: and(
        eq(orders.id, orderId),
        eq(orders.companyId, auth.activeCompanyId)
      ),
      with: { items: true }
    })

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    if (order.invoiceId) {
      return { error: 'Bestellungen mit bereits erstellter Rechnung können nicht aufgeteilt werden.' }
    }

    if (order.status === 'shipped') {
      return { error: 'Bereits versendete Bestellungen können nicht mehr aufgeteilt werden.' }
    }

    if (order.status === 'cancelled') {
      return { error: 'Stornierte Bestellungen können nicht aufgeteilt werden.' }
    }

    if (!order.items || order.items.length === 0) {
      return { error: 'Keine Artikel in der Bestellung vorhanden.' }
    }

    const splitMap = new Map<string, number>()
    for (const item of itemsToSplit) {
      splitMap.set(item.itemId, Math.max(0, Number(item.splitQuantity) || 0))
    }

    let totalSplitQty = 0
    let totalRemainingQty = 0

    const partitions: any[] = []

    for (const item of order.items) {
      const originalQty = Number(item.quantity) || 1
      const splitQty = Math.min(originalQty, splitMap.get(item.id) || 0)
      const remainingQty = originalQty - splitQty

      totalSplitQty += splitQty
      totalRemainingQty += remainingQty

      partitions.push({
        orderItem: item,
        remainingQty,
        splitQty
      })
    }

    if (totalSplitQty <= 0) {
      return { error: 'Bitte wähle mindestens ein Produkt mit einer Menge größer als 0 für die Teillieferung aus.' }
    }

    if (totalRemainingQty <= 0) {
      return { error: 'Mindestens ein Artikel muss in der bestehenden Bestellung verbleiben.' }
    }

    // Determine base order ID & suffix indexing
    const baseOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || (
      (order.rawPayload as any)?.isSplit && order.marketplaceOrderId.includes('-')
        ? order.marketplaceOrderId.replace(/-\d+$/, '')
        : order.marketplaceOrderId
    )

    // Find all related orders that share this baseOrderId
    const relatedOrders = await db
      .select({ marketplaceOrderId: orders.marketplaceOrderId })
      .from(orders)
      .where(
        and(
          eq(orders.companyId, auth.activeCompanyId),
          or(
            eq(orders.marketplaceOrderId, baseOrderId),
            like(orders.marketplaceOrderId, `${baseOrderId}-%`),
            sql`${orders.rawPayload}->>'originalMarketplaceOrderId' = ${baseOrderId}`
          )
        )
      )

    const usedNumbers = new Set<number>()
    const escapedBase = baseOrderId.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
    const regex = new RegExp(`^${escapedBase}-(\\d+)$`)

    for (const ro of relatedOrders) {
      const m = ro.marketplaceOrderId.match(regex)
      if (m) {
        usedNumbers.add(parseInt(m[1], 10))
      }
    }

    const maxNum = usedNumbers.size > 0 ? Math.max(...Array.from(usedNumbers)) : 1
    const originalMatch = order.marketplaceOrderId.match(regex)
    const originalOrderPartNum = originalMatch ? parseInt(originalMatch[1], 10) : 1
    const newOrderPartNum = Math.max(maxNum + 1, originalOrderPartNum + 1)

    const updatedOriginalMarketplaceOrderId = originalMatch
      ? order.marketplaceOrderId
      : `${baseOrderId}-1`
    const newSplitMarketplaceOrderId = `${baseOrderId}-${newOrderPartNum}`

    // Financial calculations
    let remSubtotal = 0
    let remTax = 0
    let splitSubtotal = 0
    let splitTax = 0

    for (const p of partitions) {
      const unitPriceNet = Number(p.orderItem.unitPrice) || 0
      const taxRate = Number(p.orderItem.taxRate) || 0.19

      if (p.remainingQty > 0) {
        const net = unitPriceNet * p.remainingQty
        const tax = net * taxRate
        remSubtotal += net
        remTax += tax
      }

      if (p.splitQty > 0) {
        const net = unitPriceNet * p.splitQty
        const tax = net * taxRate
        splitSubtotal += net
        splitTax += tax
      }
    }

    const remTotal = remSubtotal + remTax
    const splitTotal = splitSubtotal + splitTax

    let remWeight: string | null = null
    let splitWeight: string | null = null
    if (order.totalWeight && Number(order.totalWeight) > 0) {
      const origTotalQty = totalRemainingQty + totalSplitQty
      const origWeight = Number(order.totalWeight)
      remWeight = ((origWeight * totalRemainingQty) / origTotalQty).toFixed(3)
      splitWeight = ((origWeight * totalSplitQty) / origTotalQty).toFixed(3)
    }

    // Partition rawPayload
    const origRaw = (order.rawPayload as any) || {}
    let remPositionItems: any[] | undefined
    let splitPositionItems: any[] | undefined

    if (Array.isArray(origRaw.positionItems)) {
      const splitSkus = new Set(partitions.filter(p => p.splitQty > 0).map(p => p.orderItem.sku))
      const remSkus = new Set(partitions.filter(p => p.remainingQty > 0).map(p => p.orderItem.sku))

      remPositionItems = origRaw.positionItems.filter((pi: any) => remSkus.has(pi.product?.sku || pi.sku || pi.itemNumber))
      splitPositionItems = origRaw.positionItems.filter((pi: any) => splitSkus.has(pi.product?.sku || pi.sku || pi.itemNumber))
      if (remPositionItems && remPositionItems.length === 0) remPositionItems = origRaw.positionItems
      if (splitPositionItems && splitPositionItems.length === 0) splitPositionItems = origRaw.positionItems
    }

    const remRawPayload = {
      ...origRaw,
      isSplit: true,
      splitPart: originalOrderPartNum,
      originalMarketplaceOrderId: baseOrderId,
      name: origRaw.name ? `${origRaw.name}-1` : undefined,
      ...(remPositionItems ? { positionItems: remPositionItems } : {})
    }

    const splitRawPayload = {
      ...origRaw,
      isSplit: true,
      splitPart: newOrderPartNum,
      originalMarketplaceOrderId: baseOrderId,
      name: origRaw.name ? `${origRaw.name}-${newOrderPartNum}` : undefined,
      ...(splitPositionItems ? { positionItems: splitPositionItems } : {})
    }

    let createdOrderId: string | null = null

    await db.transaction(async (tx) => {
      // 1. Fetch next delivery note number
      const [compDN] = await tx
        .select({ nextDeliveryNoteNumber: companies.nextDeliveryNoteNumber })
        .from(companies)
        .where(eq(companies.id, auth.activeCompanyId))
      const deliveryNoteNumber = compDN?.nextDeliveryNoteNumber || '1000'
      const nextDN = (parseInt(deliveryNoteNumber, 10) + 1).toString()
      await tx.update(companies).set({ nextDeliveryNoteNumber: nextDN }).where(eq(companies.id, auth.activeCompanyId))

      // 2. Insert new split order
      const [newOrder] = await tx.insert(orders).values({
        companyId: auth.activeCompanyId,
        marketplace: order.marketplace,
        marketplaceOrderId: newSplitMarketplaceOrderId,
        marketplacePurchaseDate: order.marketplacePurchaseDate,
        buyerName: order.buyerName,
        buyerCompany: order.buyerCompany,
        buyerEmail: order.buyerEmail,
        buyerPhone: order.buyerPhone,
        shippingName: order.shippingName,
        shippingCompany: order.shippingCompany,
        shippingAddressAddition: order.shippingAddressAddition,
        shippingPhone: order.shippingPhone,
        shippingStreet: order.shippingStreet,
        shippingCity: order.shippingCity,
        shippingZip: order.shippingZip,
        shippingCountry: order.shippingCountry,
        currency: order.currency,
        subtotalAmount: splitSubtotal.toFixed(2),
        taxAmount: splitTax.toFixed(2),
        totalAmount: splitTotal.toFixed(2),
        totalWeight: splitWeight,
        status: newOrderStatus,
        shippingStatus: 'in_preparation',
        scheduledShipmentDate: newOrderStatus === 'later_shipment' && scheduledShipmentDate ? new Date(scheduledShipmentDate) : null,
        customerNumber: order.customerNumber,
        deliveryNoteNumber,
        notes: splitNote ? splitNote.trim() : `[Splittversand: Teillieferung ${newOrderPartNum} aus ${order.marketplaceOrderId}]`,
        rawPayload: splitRawPayload,
      }).returning({ id: orders.id })

      createdOrderId = newOrder.id

      // 3. Insert items for new split order
      const splitItemsToInsert = partitions
        .filter(p => p.splitQty > 0)
        .map((p, index) => ({
          orderId: createdOrderId!,
          companyId: auth.activeCompanyId,
          position: String(index),
          sku: p.orderItem.sku,
          asin: p.orderItem.asin,
          title: p.orderItem.title,
          quantity: String(p.splitQty),
          unitPrice: p.orderItem.unitPrice,
          taxRate: p.orderItem.taxRate,
        }))

      if (splitItemsToInsert.length > 0) {
        await tx.insert(orderItems).values(splitItemsToInsert)
      }

      // 4. Update items in original order
      for (const p of partitions) {
        if (p.remainingQty <= 0) {
          await tx.delete(orderItems).where(eq(orderItems.id, p.orderItem.id))
        } else if (p.remainingQty !== Number(p.orderItem.quantity)) {
          await tx.update(orderItems)
            .set({ quantity: String(p.remainingQty) })
            .where(eq(orderItems.id, p.orderItem.id))
        }
      }

      // 5. Update original order
      const updatedOriginalNotes = order.notes 
        ? `${order.notes}\n[Splittversand: Teillieferung ${newSplitMarketplaceOrderId} abgespalten]`
        : `[Splittversand: Teillieferung ${newSplitMarketplaceOrderId} abgespalten]`

      await tx.update(orders).set({
        marketplaceOrderId: updatedOriginalMarketplaceOrderId,
        subtotalAmount: remSubtotal.toFixed(2),
        taxAmount: remTax.toFixed(2),
        totalAmount: remTotal.toFixed(2),
        totalWeight: remWeight,
        notes: updatedOriginalNotes,
        rawPayload: remRawPayload,
        updatedAt: new Date()
      }).where(eq(orders.id, order.id))
    })

    // 6. Invalidate cached delivery note in storage for original order
    try {
      const { deleteDocument, buildDeliveryNoteKey } = await import('@/lib/storage')
      await deleteDocument(buildDeliveryNoteKey(auth.activeCompanyId, order.id))
    } catch {
      // Non-fatal
    }

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return {
      success: true,
      message: `Bestellung erfolgreich aufgeteilt in ${updatedOriginalMarketplaceOrderId} und ${newSplitMarketplaceOrderId}.`,
      originalOrderNumber: updatedOriginalMarketplaceOrderId,
      newOrderNumber: newSplitMarketplaceOrderId,
      newOrderId: createdOrderId
    }
  } catch (error: any) {
    console.error('Error in splitOrderAction:', error)
    return { error: error.message || 'Fehler beim Aufteilen der Bestellung.' }
  }
}

export async function retryMarketplaceConfirmationAction(orderId: string) {
  const auth = await requireAuth()

  try {
    const [order] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    if (order.marketplace === 'manual') {
      await db
        .update(orders)
        .set({
          marketplaceConfirmationStatus: 'not_applicable',
          marketplaceConfirmationError: null,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, orderId))
      revalidatePath('/orders')
      return { success: true, message: 'Manuelle Bestellungen erfordern keine Marktplatz-Übermittlung.' }
    }

    const { marketplaceIntegrations } = await import('@/db/schema/integrations')
    const activeIntegrations = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.isActive, true)
        )
      )

    const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
    const integration = activeIntegrations.find(i => 
      i.type === order.marketplace ||
      (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
      (i.type === 'mirakl_custom' && 
       ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
    )

    if (!integration) {
      return { error: `Keine aktive Integration für Marktplatz ${order.marketplace} gefunden.` }
    }

    const adapter = getAdapterForIntegration(integration)
    if (!adapter || typeof adapter.confirmShipment !== 'function') {
      return { error: `Der Marktplatz ${order.marketplace} unterstützt keine automatische Versandbestätigung.` }
    }

    const targetMarketplaceOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || order.marketplaceOrderId
    if (!targetMarketplaceOrderId) {
      return { error: 'Keine Marktplatz-Bestellnummer vorhanden.' }
    }

    const isOtto = order.marketplace === 'otto'
    const ottoReturnAddressCarrierId = isOtto ? (integration.metadata as any)?.returnAddressCarrierId : undefined

    const { resolveOrderCarrier } = await import('@/lib/marketplace-confirmation')
    const carrier = resolveOrderCarrier(order, 'DHL')

    console.log(`[Retry-Marketplace-Action] Confirming shipment for ${targetMarketplaceOrderId} on ${order.marketplace} (carrier: ${carrier})...`)

    await adapter.confirmShipment(
      targetMarketplaceOrderId,
      order.trackingNumber || '',
      carrier,
      order.returnTrackingNumber || undefined,
      order.rawPayload,
      isOtto ? ottoReturnAddressCarrierId : undefined
    )

    await db
      .update(orders)
      .set({
        marketplaceConfirmationStatus: 'confirmed',
        marketplaceConfirmationError: null,
        marketplaceConfirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, order.id))

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return { 
      success: true, 
      message: `Versandbestätigung an ${order.marketplace.toUpperCase()} erfolgreich übermittelt!` 
    }
  } catch (error: any) {
    const msg = error?.message ?? String(error)
    console.error('[Retry-Marketplace-Action] Failed:', msg)

    const isAlreadyShipped = 
      msg.toLowerCase().includes('bereits auf otto als versendet') ||
      msg.toLowerCase().includes('position_item_included_in_other_shipment') ||
      msg.toLowerCase().includes('already shipped') ||
      msg.toLowerCase().includes('already fulfilled') ||
      msg.toLowerCase().includes('is already fulfilled') ||
      msg.toLowerCase().includes("current status is 'shipped'") ||
      msg.toLowerCase().includes('current status is "shipped"')

    if (isAlreadyShipped) {
      console.log(`[Retry-Marketplace-Action] Order was already marked as shipped on marketplace. Treating as confirmed.`)
      await db
        .update(orders)
        .set({
          marketplaceConfirmationStatus: 'confirmed',
          marketplaceConfirmationError: null,
          marketplaceConfirmedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(orders.id, orderId), eq(orders.companyId, auth.activeCompanyId)))

      revalidatePath('/orders')
      revalidatePath('/dashboard')

      return { 
        success: true, 
        message: `Bestellung war auf dem Marktplatz bereits als versendet markiert. Status wurde auf bestätigt gesetzt!` 
      }
    }

    await db
      .update(orders)
      .set({
        marketplaceConfirmationStatus: 'failed',
        marketplaceConfirmationError: `Übertragung an Marktplatz fehlgeschlagen: ${msg}`,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), eq(orders.companyId, auth.activeCompanyId)))

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return { error: `Fehler bei der Marktplatz-Übermittlung: ${msg}` }
  }
}

export async function markMarketplaceConfirmationAsConfirmedAction(orderId: string) {
  try {
    const auth = await requireAuth()

    const [order] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    await db
      .update(orders)
      .set({
        marketplaceConfirmationStatus: 'confirmed',
        marketplaceConfirmationError: null,
        marketplaceConfirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), eq(orders.companyId, auth.activeCompanyId)))

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return {
      success: true,
      message: 'Bestellung wurde manuell als auf Marktplatz bestätigt markiert.'
    }
  } catch (error: any) {
    console.error('[Mark-Confirmed-Action] Failed:', error)
    return { error: error?.message || 'Fehler beim Markieren als bestätigt.' }
  }
}

export async function markMarketplaceConfirmationsBulkAction(orderIds: string[]) {
  try {
    const auth = await requireAuth()

    if (!orderIds || orderIds.length === 0) {
      return { error: 'Keine Bestellungen ausgewählt.' }
    }

    const { inArray } = await import('drizzle-orm')

    await db
      .update(orders)
      .set({
        marketplaceConfirmationStatus: 'confirmed',
        marketplaceConfirmationError: null,
        marketplaceConfirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(orders.id, orderIds),
          eq(orders.companyId, auth.activeCompanyId)
        )
      )

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return {
      success: true,
      message: `${orderIds.length} Bestellung(en) manuell als bestätigt markiert.`
    }
  } catch (error: any) {
    console.error('[Bulk-Mark-Confirmed-Action] Failed:', error)
    return { error: error?.message || 'Fehler beim Markieren als bestätigt.' }
  }
}

export interface CancelAndReissueInvoiceOptions {
  mode: 'cancel_and_reissue' | 'cancel_only' | 'reissue_only'
  reason?: string
  taxOption?: 'standard' | 'innergemeinschaftlich' | 'eu_vat_id' | 'drittland' | 'ausfuhr' | 'reverse_charge' | 'kleinunternehmer' | 'sonstige'
  recipientVatId?: string
  priceMode?: 'keep_net' | 'keep_gross_as_net'
  billingAddress?: {
    name?: string
    company?: string
    addressAddition?: string
    street?: string
    zip?: string
    city?: string
    country?: string
    email?: string
    phone?: string
  }
  customText?: string
}

const TAX_EXEMPT_OPTIONS = new Set([
  'kleinunternehmer',
  'drittland',
  'eu_vat_id',
  'reverse_charge',
  'innergemeinschaftlich',
  'ausfuhr',
  'sonstige',
  'innenumsatz',
])

export async function cancelAndReissueOrderInvoiceAction(
  orderId: string,
  options: CancelAndReissueInvoiceOptions
) {
  try {
    const auth = await requireAuth()
    const companyId = auth.activeCompanyId

    const order = await db.query.orders.findFirst({
      where: and(
        eq(orders.id, orderId),
        eq(orders.companyId, companyId)
      ),
      with: {
        items: {
          orderBy: (items, { asc }) => [asc(items.position)],
        },
        invoice: true,
      },
    })

    if (!order) {
      return { error: 'Bestellung nicht gefunden.' }
    }

    const existingInvoice = order.invoice
    const hasActiveInvoice = Boolean(
      order.invoiceId && existingInvoice && existingInvoice.status !== 'cancelled'
    )

    if (options.mode === 'cancel_only' && !hasActiveInvoice) {
      return { error: 'Es ist keine aktive Rechnung zum Stornieren vorhanden.' }
    }

    if (options.mode === 'reissue_only' && hasActiveInvoice) {
      return { error: 'Die bestehende Rechnung muss zuerst storniert werden.' }
    }

    let cancelledInvoiceNumber: string | undefined = existingInvoice?.invoiceNumber
    let cancellationInvoiceId: string | undefined
    let cancellationInvoiceNumber: string | undefined

    // Step 1: GoBD-compliant invoice cancellation (NO refund, NO order status change)
    if (hasActiveInvoice && order.invoiceId) {
      const { cancelInvoiceAction } = await import('@/app/actions/invoices')
      const cancelReason = options.reason?.trim()
        ? `${options.reason.trim()} (Rechnungsstorno ohne Erstattung)`
        : 'Rechnungsstorno ohne Erstattung'
      const cancelRes = await cancelInvoiceAction(order.invoiceId, { reason: cancelReason })

      if (!cancelRes?.success) {
        return { error: 'Die bestehende Rechnung konnte nicht storniert werden.' }
      }

      cancellationInvoiceId = cancelRes.cancellationInvoiceId
      cancellationInvoiceNumber = cancelRes.cancellationInvoiceNumber
      cancelledInvoiceNumber = (cancelRes as any).originalInvoiceNumber || existingInvoice?.invoiceNumber
    }

    const cleanReason = options.reason?.trim() || ''
    const todayStr = new Date().toLocaleDateString('de-DE')

    // If user chose cancel-only, record note and keep order.invoiceId pointing to the cancelled invoice
    // so background auto-invoice workers do not auto-create an unintended duplicate invoice.
    if (options.mode === 'cancel_only') {
      const noteEntry = `[Rechnungsstorno ohne Erstattung am ${todayStr}: RG ${cancelledInvoiceNumber || ''} -> Storno ${cancellationInvoiceNumber || ''}${cleanReason ? ` | ${cleanReason}` : ''}]`
      const updatedNotes = order.notes ? `${order.notes}\n${noteEntry}` : noteEntry

      await db
        .update(orders)
        .set({
          notes: updatedNotes,
          updatedAt: new Date(),
        })
        .where(and(eq(orders.id, orderId), eq(orders.companyId, companyId)))

      revalidatePath('/orders')
      revalidatePath('/invoices')

      return {
        success: true,
        mode: 'cancel_only' as const,
        cancelledInvoiceNumber,
        cancellationInvoiceId,
        cancellationInvoiceNumber,
        message: `Rechnung ${cancelledInvoiceNumber || ''} wurde ohne Erstattung storniert (Stornobeleg ${cancellationInvoiceNumber || ''}). Sie können jetzt eine neue Rechnung erstellen.`,
      }
    }

    // Step 2: Reissue a new invoice for this order (without touching order status or triggering refunds)
    const noInvoiceReason = getOrderNoInvoiceReason(order)
    if (noInvoiceReason) {
      return { error: noInvoiceReason }
    }

    const selectedTaxOption = options.taxOption || 'standard'
    const isTaxExempt = TAX_EXEMPT_OPTIONS.has(selectedTaxOption)
    const cleanVatId = options.recipientVatId
      ? options.recipientVatId.trim().replace(/\s+/g, '').toUpperCase()
      : ''
    const priceMode = options.priceMode || 'keep_net'

    const currentRaw = (order.rawPayload as Record<string, any>) || {}
    const previousInvoiceIds: string[] = Array.isArray(currentRaw.previousInvoiceIds)
      ? [...currentRaw.previousInvoiceIds]
      : []
    if (order.invoiceId && !previousInvoiceIds.includes(order.invoiceId)) {
      previousInvoiceIds.push(order.invoiceId)
    }

    const existingManualBilling = currentRaw.manualBillingAddress || {}
    const updatedManualBilling = options.billingAddress
      ? {
          ...existingManualBilling,
          name: options.billingAddress.name ?? existingManualBilling.name ?? order.buyerName ?? '',
          company: options.billingAddress.company ?? existingManualBilling.company ?? order.buyerCompany ?? '',
          addressAddition: options.billingAddress.addressAddition ?? existingManualBilling.addressAddition ?? '',
          street: options.billingAddress.street ?? existingManualBilling.street ?? order.shippingStreet ?? '',
          zip: options.billingAddress.zip ?? existingManualBilling.zip ?? order.shippingZip ?? '',
          city: options.billingAddress.city ?? existingManualBilling.city ?? order.shippingCity ?? '',
          country: (options.billingAddress.country ?? existingManualBilling.country ?? order.shippingCountry ?? 'DE').toUpperCase(),
          email: options.billingAddress.email ?? existingManualBilling.email ?? order.buyerEmail ?? '',
          phone: options.billingAddress.phone ?? existingManualBilling.phone ?? order.buyerPhone ?? '',
          vatId: cleanVatId || undefined,
        }
      : {
          ...existingManualBilling,
          ...(cleanVatId ? { vatId: cleanVatId } : {}),
        }

    const updatedRawPayload: Record<string, any> = {
      ...currentRaw,
      previousInvoiceIds,
      manualTaxOverride: isTaxExempt ? true : Boolean(currentRaw.manualTaxOverride),
      manualMetadata: {
        ...(currentRaw.manualMetadata || {}),
        taxOption: selectedTaxOption,
        recipientVatId: cleanVatId || undefined,
        customText:
          options.customText !== undefined
            ? options.customText.trim() || undefined
            : currentRaw.manualMetadata?.customText,
      },
      manualBillingAddress: updatedManualBilling,
    }

    const { calculateGrossAnchoredTotals } = await import('@/lib/invoice-totals')

    await db.transaction(async (tx) => {
      let newSubtotal = order.subtotalAmount
      let newTax = order.taxAmount
      let newTotal = order.totalAmount

      if (isTaxExempt && order.items.length > 0) {
        const recalculatedItems: { quantity: number; unitPrice: number; taxRate: number }[] = []

        for (const item of order.items) {
          const oldNetUnit = parseFloat(item.unitPrice || '0')
          const oldTaxRate = parseFloat(item.taxRate || '0')
          const qty = parseFloat(item.quantity || '1')

          const newNetUnit =
            priceMode === 'keep_gross_as_net'
              ? oldNetUnit * (1 + oldTaxRate)
              : oldNetUnit

          await tx
            .update(orderItems)
            .set({
              unitPrice: newNetUnit.toFixed(4),
              taxRate: '0.0000',
            })
            .where(and(eq(orderItems.id, item.id), eq(orderItems.companyId, companyId)))

          recalculatedItems.push({
            quantity: qty,
            unitPrice: Number(newNetUnit.toFixed(4)),
            taxRate: 0,
          })
        }

        const totals = calculateGrossAnchoredTotals(recalculatedItems)
        newSubtotal = totals.subtotalAmount.toFixed(2)
        newTax = totals.taxAmount.toFixed(2)
        newTotal = totals.totalAmount.toFixed(2)
      }

      const orderUpdateData: Record<string, any> = {
        rawPayload: updatedRawPayload,
        subtotalAmount: newSubtotal,
        taxAmount: newTax,
        totalAmount: newTotal,
        updatedAt: new Date(),
      }

      if (options.billingAddress) {
        if (options.billingAddress.name !== undefined) {
          orderUpdateData.buyerName = options.billingAddress.name
        }
        if (options.billingAddress.company !== undefined) {
          orderUpdateData.buyerCompany = options.billingAddress.company || null
        }
        if (options.billingAddress.email !== undefined) {
          orderUpdateData.buyerEmail = options.billingAddress.email || null
        }
      }

      await tx
        .update(orders)
        .set(orderUpdateData)
        .where(and(eq(orders.id, orderId), eq(orders.companyId, companyId)))
    })

    const { createInvoiceForOrder } = await import('@/lib/invoice-service')
    const invResult = await createInvoiceForOrder(orderId, companyId, {
      taxOption: selectedTaxOption,
      recipientVatId: cleanVatId || undefined,
      customText:
        options.customText !== undefined
          ? options.customText.trim() || undefined
          : undefined,
      allowReplaceCancelledInvoice: true,
      skipReconciliation: isTaxExempt || Boolean(currentRaw.manualTaxOverride),
    })

    if (!invResult || ('skipped' in invResult && invResult.skipped)) {
      const reason = (invResult as any)?.reason || 'Neue Rechnung konnte nicht erstellt werden.'
      return {
        error: cancellationInvoiceNumber
          ? `Alte Rechnung wurde storniert (${cancellationInvoiceNumber}), aber die neue Rechnung konnte nicht erstellt werden: ${reason}`
          : reason,
      }
    }

    const newInvoiceId = (invResult as any).invoiceId as string
    const newInvoiceNumber = (invResult as any).invoiceNumber as string

    // Log creation audit trail on the new invoice
    const { invoiceLogs } = await import('@/db/schema/invoices')
    const logParts = ['Neue Rechnung für Bestellung erstellt (Rechnungsstorno ohne Erstattung).']
    if (cancelledInvoiceNumber) {
      logParts.push(
        `Ersetzt stornierte Rechnung ${cancelledInvoiceNumber}${cancellationInvoiceNumber ? ` (Stornobeleg ${cancellationInvoiceNumber})` : ''}.`
      )
    }
    if (cleanVatId) {
      logParts.push(`Kunden-USt-IdNr.: ${cleanVatId}.`)
    }
    if (isTaxExempt) {
      logParts.push(`Steueroption: ${selectedTaxOption} (0% MwSt.).`)
    }
    if (cleanReason) {
      logParts.push(`Grund: ${cleanReason}`)
    }

    await db.insert(invoiceLogs).values({
      invoiceId: newInvoiceId,
      companyId,
      userId: auth.userId,
      action: 'created',
      note: logParts.join(' '),
    })

    // Append concise audit trail to order notes
    const orderNoteEntry = cancellationInvoiceNumber
      ? `[Rechnung neu erstellt am ${todayStr}: RG ${cancelledInvoiceNumber} storniert (${cancellationInvoiceNumber}) -> neue RG ${newInvoiceNumber}${cleanVatId ? ` | USt-IdNr. ${cleanVatId}` : ''}${cleanReason ? ` | ${cleanReason}` : ''}]`
      : `[Neue Rechnung erstellt am ${todayStr}: RG ${newInvoiceNumber}${cleanVatId ? ` | USt-IdNr. ${cleanVatId}` : ''}${cleanReason ? ` | ${cleanReason}` : ''}]`

    await db
      .update(orders)
      .set({
        notes: order.notes ? `${order.notes}\n${orderNoteEntry}` : orderNoteEntry,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), eq(orders.companyId, companyId)))

    revalidatePath('/orders')
    revalidatePath('/invoices')

    return {
      success: true,
      mode: options.mode,
      cancelledInvoiceNumber,
      cancellationInvoiceId,
      cancellationInvoiceNumber,
      newInvoiceId,
      newInvoiceNumber,
      message: cancellationInvoiceNumber
        ? `Rechnung ${cancelledInvoiceNumber} wurde ohne Erstattung storniert (${cancellationInvoiceNumber}) und neue Rechnung ${newInvoiceNumber} wurde erstellt.`
        : `Neue Rechnung ${newInvoiceNumber} wurde erfolgreich erstellt.`,
    }
  } catch (error: any) {
    console.error('[CancelAndReissueOrderInvoiceAction] Error:', error)
    return {
      error: error?.message || 'Fehler beim Stornieren / Neuerstellen der Rechnung.',
    }
  }
}




