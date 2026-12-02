'use server'

import { requireAuth } from '@/lib/session'
import { HermesAdapter } from '@/adapters/shipping/hermes'
import { DpdAdapter } from '@/adapters/shipping/dpd'
import { db } from '@/db/client'
import { orders, orderItems } from '@/db/schema/orders'
import { products } from '@/db/schema/products'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { companies } from '@/db/schema/companies'
import { eq, and, inArray, ne } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import type { DhlConfig } from '@/app/(dashboard)/integrations/dhl-form'
import { OttoAdapter } from '@/adapters/marketplace/otto'
import { AboutYouAdapter } from '@/adapters/marketplace/aboutyou'
import { normalizePostalCode, splitStreet } from '@/lib/postal-codes'
import { isAmazonSwitzerlandOrder } from '@/lib/orders'

export async function generateHermesLabelsAction(orderIds?: string[], parcelClassMap?: string | Record<string, string>) {
  const auth = await requireAuth()

  try {
    const hermes = await HermesAdapter.initialize(auth.activeCompanyId)

    // Find all 'pending' orders that need labels (or specific orders if orderIds is provided)
    const pendingOrders = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.companyId, auth.activeCompanyId),
          orderIds && orderIds.length > 0 ? inArray(orders.id, orderIds) : ne(orders.status, 'shipped')
        )
      )

    if (pendingOrders.length === 0) {
      return { error: 'Es wurden keine passenden Bestellungen gefunden.' }
    }

    // Fetch company info for shipper address
    const [company] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, auth.activeCompanyId))
      .limit(1)

    if (!company) {
      return { error: 'Unternehmensdaten konnten nicht geladen werden.' }
    }

    if (!company.street || !company.zip || !company.city) {
      return { error: 'Keine Rechnungsadresse hinterlegt. Bitte trage deine Rechnungsadresse in den Firmeinstellungen ein, bevor du Versandlabels erstellst.' }
    }

    // Fetch active integrations and initialize adapters dynamically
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
    const adaptersMap = new Map<string, any>()
    for (const integration of activeIntegrations) {
      const adapter = getAdapterForIntegration(integration)
      if (adapter) {
        adaptersMap.set(integration.type, adapter)
        if (integration.type === 'mirakl_custom') {
          const customName = (integration.metadata as any)?.customName
          if (customName) {
            adaptersMap.set(customName.toLowerCase(), adapter)
            adaptersMap.set(customName, adapter)
          }
        } else if (integration.type === 'mirakl_decathlon') {
          adaptersMap.set('Decathlon DE', adapter)
        }
      }
    }

    interface ShippingTaskResult {
      success: boolean;
      orderId?: string;
      error?: string;
    }

    const tasks = pendingOrders.map(order => async (): Promise<ShippingTaskResult> => {
      try {
        let orderParcelClass = typeof parcelClassMap === 'string' 
          ? parcelClassMap 
          : parcelClassMap?.[order.id]

        if (!orderParcelClass) {
          const { resolveParcelClassForOrder } = await import('@/lib/parcel-class-resolver')
          const res = await resolveParcelClassForOrder({
            order,
            orderId: order.id,
            companyId: auth.activeCompanyId,
          })
          orderParcelClass = res.parcelClass
        }

        if (!order.shippingStreet || !order.shippingCity || !order.shippingZip) {
          const missingFields: string[] = []
          if (!order.shippingStreet) missingFields.push('Straße')
          if (!order.shippingZip) missingFields.push('PLZ')
          if (!order.shippingCity) missingFields.push('Ort')
          throw new Error(`Bestellung ${order.marketplaceOrderId ?? order.id}: Lieferadresse ist unvollständig (${missingFields.join(', ')} fehlt). Bitte trage die Adresse über "Bearbeiten" nach.`)
        }

        const { labelUrl, returnLabelUrl, trackingNumber, returnTrackingNumber } = await hermes.generateLabelForOrder(order, company, orderParcelClass)
        
        // Update order status to shipped and save label data
        await db
          .update(orders)
          .set({ 
            status: 'shipped', 
            trackingNumber: trackingNumber,
            labelUrl: labelUrl,
            returnTrackingNumber: returnTrackingNumber,
            returnLabelUrl: returnLabelUrl ?? null,
            parcelClass: orderParcelClass,
            carrier: 'hermes',
            marketplaceConfirmationStatus: order.marketplace === 'manual' ? 'not_applicable' : 'pending',
            updatedAt: new Date() 
          })
          .where(eq(orders.id, order.id))

        const isReplacementLabel = order.status === 'shipped'

        if (!isReplacementLabel) {
          // Auto-generate invoice if enabled for this marketplace (e.g. Decathlon, Shopify, Amazon)
          try {
            const integration = activeIntegrations.find(i => 
              i.type === order.marketplace ||
              (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
              (i.type === 'mirakl_custom' && 
               ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
            )

            const autoInvoiceEnabledAt = (integration?.metadata as any)?.autoInvoiceEnabledAt
            const thresholdDate = autoInvoiceEnabledAt
              ? new Date(autoInvoiceEnabledAt)
              : new Date('2026-05-26T12:00:00Z') // Default threshold to today to prevent invoicing older orders
            const isOrderNew = order.createdAt >= thresholdDate

            if (integration?.autoInvoice && isOrderNew && !isAmazonSwitzerlandOrder(order)) {
              console.log(`[Hermes-Action] Auto-generating invoice for order ${order.marketplaceOrderId} during label printing...`)
              const { createInvoiceForOrder } = await import('@/lib/invoice-service')
              const invResult = await createInvoiceForOrder(order.id, auth.activeCompanyId)
              
              // Upload if enabled
              if (invResult && 'pdfBuffer' in invResult && integration.uploadInvoice) {
                const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
                const adapter = getAdapterForIntegration(integration)
                if (adapter?.uploadInvoice) {
                  console.log(`[Hermes-Action] Auto-uploading invoice for order ${order.marketplaceOrderId}...`)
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
            console.error(`[Hermes-Action] Failed to auto-generate/upload invoice for order ${order.marketplaceOrderId}:`, invError)
          }
        }

        const orderLabels: string[] = []
        if (labelUrl) orderLabels.push(labelUrl)
        if (returnLabelUrl) orderLabels.push(returnLabelUrl)
        
        let confirmError: string | undefined = undefined

        // Confirm shipment in marketplace
        if (!isReplacementLabel) {
          const adapter = adaptersMap.get(order.marketplace)
          if (adapter && typeof adapter.confirmShipment === 'function' && order.marketplaceOrderId) {
            console.log(`[Hermes-Action] Triggering confirmation for ${order.marketplaceOrderId} on ${order.marketplace} with tracking ${trackingNumber}`)
            try {
              // Otto needs extra arguments (order.rawPayload, returnAddressCarrierId)
              const isOtto = order.marketplace === 'otto'
              const ottoIntegration = activeIntegrations.find(i => i.type === 'otto')
              const ottoReturnAddressCarrierId = ottoIntegration ? (ottoIntegration.metadata as any)?.returnAddressCarrierId : undefined
              
              const targetMarketplaceOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || order.marketplaceOrderId
              await adapter.confirmShipment(
                targetMarketplaceOrderId, 
                trackingNumber, 
                'HERMES', 
                returnTrackingNumber || undefined,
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
              const integration = activeIntegrations.find(i => i.type === order.marketplace)
              const downloadInvoice = integration ? !!(integration.metadata as any)?.downloadInvoice : false
              if (downloadInvoice) {
                console.log(`[Hermes-Action] Scheduled invoice download for order ${order.marketplaceOrderId}`)
                await new Promise(resolve => setTimeout(resolve, 1000))
                try {
                  const { downloadAndSaveMarketplaceInvoice } = await import('@/workers/marketplace-sync')
                  await downloadAndSaveMarketplaceInvoice(order.id, auth.activeCompanyId, adapter)
                } catch (err) {
                  console.error(`[Hermes-Action] Immediate invoice download failed:`, err)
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
                      orderId: order.id
                    },
                    {
                      delay: 240000, // 4 minutes delay
                      removeOnComplete: true,
                      removeOnFail: true,
                    }
                  )
                  console.log(`[Hermes-Action] Enqueued delayed marketplace sync job for invoice recovery of order ${order.marketplaceOrderId}`)
                } catch (queueErr) {
                  console.error(`[Hermes-Action] Failed to enqueue delayed sync job:`, queueErr)
                }
              }
            } catch (confirmErr: any) {
              const msg = confirmErr?.message ?? String(confirmErr)
              console.error(`[${order.marketplace}] Failed to confirm shipment for ${order.marketplaceOrderId}:`, msg)

              const isAlreadyShipped = 
                msg.toLowerCase().includes('bereits auf otto als versendet') ||
                msg.toLowerCase().includes('position_item_included_in_other_shipment') ||
                msg.toLowerCase().includes('already shipped') ||
                msg.toLowerCase().includes('already fulfilled') ||
                msg.toLowerCase().includes('is already fulfilled') ||
                msg.toLowerCase().includes("current status is 'shipped'") ||
                msg.toLowerCase().includes('current status is "shipped"')

              if (isAlreadyShipped) {
                console.log(`[${order.marketplace}] Order was already marked as shipped on marketplace. Treating as confirmed.`)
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
                confirmError = `Bestätigung für ${order.marketplace} fehlgeschlagen (${order.marketplaceOrderId}): ${msg}`
                // Persist failure in DB so order is flagged in UI
                await db
                  .update(orders)
                  .set({
                    marketplaceConfirmationStatus: 'failed',
                    marketplaceConfirmationError: confirmError,
                    updatedAt: new Date(),
                  })
                  .where(eq(orders.id, order.id))
              }
            }
          }
        }

        return {
          success: true,
          orderId: order.id,
          error: confirmError
        }
      } catch (err: any) {
        const msg = err?.message ?? String(err)
        console.error(`[Hermes] Error processing order ${order.id}:`, msg)
        return {
          success: false,
          error: `Bestellung ${order.marketplaceOrderId ?? order.id}: ${msg}`
        }
      }
    })

    const results = await runWithLimit(tasks, 3)

    let successCount = 0
    const generatedIds: string[] = []
    const shippingErrors: string[] = []
    const confirmErrors: string[] = []

    for (const res of results) {
      if (res.success) {
        successCount++
        if (res.orderId) {
          generatedIds.push(res.orderId)
        }
        if (res.error) {
          confirmErrors.push(res.error)
        }
      } else if (res.error) {
        shippingErrors.push(res.error)
      }
    }

    revalidatePath('/dashboard')
    revalidatePath('/orders')
    
    if (successCount === 0) {
      const errorDetail = shippingErrors.length > 0 ? `\n\nDetails: ${shippingErrors[0]}` : ''
      return { error: `Keine Labels konnten erstellt werden.${errorDetail}` }
    }

    if (shippingErrors.length > 0 || confirmErrors.length > 0) {
      const warningParts: string[] = [`Erfolgreich: ${successCount} Hermes-Etikett(en) erstellt.`]
      if (shippingErrors.length > 0) {
        warningParts.push(`Folgende Bestellungen konnten nicht versendet werden. Bitte die Lieferadresse prüfen:\n- ${shippingErrors.join('\n- ')}`)
      }
      if (confirmErrors.length > 0) {
        warningParts.push(`Hinweis: Bei folgenden Bestellungen konnte die Versandbestätigung auf dem Marktplatz nicht automatisch abgeschlossen werden:\n- ${confirmErrors.join('\n- ')}`)
      }

      return {
        success: true,
        message: `${successCount} Versandetiketten wurden über Hermes generiert!`,
        warning: warningParts.join('\n\n'),
        generatedIds
      }
    }

    return { success: true, message: `${successCount} Versandetiketten wurden über Hermes generiert!`, generatedIds }

  } catch (error) {
    console.error('[Hermes Action] Error:', error)
    return { error: error instanceof Error ? error.message : 'Fehler bei der Hermes API Kommunikation.' }
  }
}

// Helper: normalize 2-letter to 3-letter ISO country codes
const toIso3 = (code: string | null | undefined): string => {
  const map: Record<string, string> = {
    BD: "BGD", BE: "BEL", BF: "BFA", BG: "BGR", BA: "BIH", BB: "BRB", WF: "WLF", BL: "BLM", BM: "BMU",
    BN: "BRN", BO: "BOL", BH: "BHR", BI: "BDI", BJ: "BEN", BT: "BTN", JM: "JAM", BV: "BVT", BW: "BWA",
    WS: "WSM", BQ: "BES", BR: "BRA", BS: "BHS", JE: "JEY", BY: "BLR", BZ: "BLZ", RU: "RUS", RW: "RWA",
    RS: "SRB", TL: "TLS", RE: "REU", TM: "TKM", TJ: "TJK", RO: "ROU", TK: "TKL", GW: "GNB", GU: "GUM",
    GT: "GTM", GS: "SGS", GR: "GRC", GQ: "GNQ", GP: "GLP", JP: "JPN", GY: "GUY", GG: "GGY", GF: "GUF",
    GE: "GEO", GD: "GRD", GB: "GBR", GA: "GAB", SV: "SLV", GN: "GIN", GM: "GMB", GL: "GRL", GI: "GIB",
    GH: "GHA", OM: "OMN", TN: "TUN", JO: "JOR", HR: "HRV", HT: "HTI", HU: "HUN", HK: "HKG", HN: "HND",
    HM: "HMD", VE: "VEN", PR: "PRI", PS: "PSE", PW: "PLW", PT: "PRT", SJ: "SJM", PY: "PRY", IQ: "IRQ",
    PA: "PAN", PF: "PYF", PG: "PNG", PE: "PER", PK: "PAK", PH: "PHL", PN: "PCN", PL: "POL", PM: "SPM",
    ZM: "ZMB", EH: "ESH", EE: "EST", EG: "EGY", ZA: "ZAF", EC: "ECU", IT: "ITA", VN: "VNM", SB: "SLB",
    ET: "ETH", SO: "SOM", ZW: "ZWE", SA: "SAU", ES: "ESP", ER: "ERI", ME: "MNE", MD: "MDA", MG: "MDG",
    MF: "MAF", MA: "MAR", MC: "MCO", UZ: "UZB", MM: "MMR", ML: "MLI", MO: "MAC", MN: "MNG", MH: "MHL",
    MK: "MKD", MU: "MUS", MT: "MLT", MW: "MWI", MV: "MDV", MQ: "MTQ", MP: "MNP", MS: "MSR", MR: "MRT",
    IM: "IMN", UG: "UGA", TZ: "TZA", MY: "MYS", MX: "MEX", IL: "ISR", FR: "FRA", IO: "IOT", SH: "SHN",
    FI: "FIN", FJ: "FJI", FK: "FLK", FM: "FSM", FO: "FRO", NI: "NIC", NL: "NLD", NO: "NOR", NA: "NAM",
    VU: "VUT", NC: "NCL", NE: "NER", NF: "NFK", NG: "NGA", NZ: "NZL", NP: "NPL", NR: "NRU", NU: "NIU",
    CK: "COK", XK: "XKX", CI: "CIV", CH: "CHE", CO: "COL", CN: "CHN", CM: "CMR", CL: "CHL", CC: "CCK",
    CA: "CAN", CG: "COG", CF: "CAF", CD: "COD", CZ: "CZE", CY: "CYP", CX: "CXR", CR: "CRI", CW: "CUW",
    CV: "CPV", CU: "CUB", SZ: "SWZ", SY: "SYR", SX: "SXM", KG: "KGZ", KE: "KEN", SS: "SSD", SR: "SUR",
    KI: "KIR", KH: "KHM", KN: "KNA", KM: "COM", ST: "STP", SK: "SVK", KR: "KOR", SI: "SVN", KP: "PRK",
    KW: "KWT", SN: "SEN", SM: "SMR", SL: "SLE", SC: "SYC", KZ: "KAZ", KY: "CYM", SG: "SGP", SE: "SWE",
    SD: "SDN", DO: "DOM", DM: "DMA", DJ: "DJI", DK: "DNK", VG: "VGB", DE: "DEU", YE: "YEM", DZ: "DZA",
    US: "USA", UY: "URY", YT: "MYT", UM: "UMI", LB: "LBN", LC: "LCA", LA: "LAO", TV: "TUV", TW: "TWN",
    TT: "TTO", TR: "TUR", LK: "LKA", LI: "LIE", LV: "LVA", TO: "TON", LT: "LTU", LU: "LUX", LR: "LBR",
    LS: "LSO", TH: "THA", TF: "ATF", TG: "TGO", TD: "TCD", TC: "TCA", LY: "LBY", VA: "VAT", VC: "VCT",
    AE: "ARE", AD: "AND", AG: "ATG", AF: "AFG", AI: "AIA", VI: "VIR", IS: "ISL", IR: "IRN", AM: "ARM",
    AL: "ALB", AO: "AGO", AQ: "ATA", AS: "ASM", AR: "ARG", AU: "AUS", AT: "AUT", AW: "ABW", IN: "IND",
    AX: "ALA", AZ: "AZE", IE: "IRL", ID: "IDN", UA: "UKR", QA: "QAT", MZ: "MOZ"
  }
  if (!code) return 'DEU'
  const upper = code.trim().toUpperCase()
  return map[upper] ?? (upper.length === 3 ? upper : 'DEU')
}


export async function generateDhlLabelsAction(
  orderIds?: string[],
  orderConfigMap?: Record<string, { productCode: string; weight: number; withReturnLabel?: boolean }>
) {
  const auth = await requireAuth()

  try {
    // 1. Load DHL config from DB
    const [integration] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.type, 'dhl'),
          eq(marketplaceIntegrations.isActive, true)
        )
      )
      .limit(1)

    if (!integration?.metadata) {
      return { error: 'DHL ist nicht konfiguriert. Bitte richte die DHL-Verbindung unter Integrationen ein.' }
    }

    const config = integration.metadata as DhlConfig

    if (!config || !config.username || !config.password) {
      return { error: 'DHL Zugangsdaten fehlen. Bitte überprüfe die DHL-Konfiguration unter Integrationen.' }
    }

    const apiKey = (config.apiKey || '').trim() || process.env.DHL_API_KEY
    if (!apiKey) {
      return { error: 'Systemfehler: DHL API Key fehlt. Bitte kontaktiere den Support (globale Server-Konfiguration).' }
    }

    // 1.5 Fetch company details for sender address
    const [company] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, auth.activeCompanyId))
      .limit(1)

    if (!company) {
      return { error: 'Unternehmensdaten konnten nicht geladen werden.' }
    }

    if (!company.street || !company.zip || !company.city) {
      return { error: 'Keine Rechnungsadresse hinterlegt. Bitte trage deine Rechnungsadresse in den Firmeinstellungen ein, bevor du Versandlabels erstellst.' }
    }

    // 2. Find pending orders (or specific orders if orderIds is provided)
    const pendingOrders = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.companyId, auth.activeCompanyId),
          orderIds && orderIds.length > 0 ? inArray(orders.id, orderIds) : ne(orders.status, 'shipped')
        )
      )

    if (pendingOrders.length === 0) {
      return { error: 'Es wurden keine passenden Bestellungen gefunden.' }
    }

    // 3. Find the default domestic zone (or first zone/product with a billing number)
    const matchingDomesticProduct = config.products?.find(p => p.productCode === 'V01PAK' && p.billingNumber)
      ?? config.products?.find(p => p.billingNumber)
    const domesticZone = config.zones?.find(z => z.id === 'domestic' && z.billingNumber)
      ?? config.zones?.find(z => z.billingNumber)
      ?? (matchingDomesticProduct ? {
          id: 'domestic',
          name: matchingDomesticProduct.name,
          billingNumber: matchingDomesticProduct.billingNumber!,
          returnBillingNumber: matchingDomesticProduct.returnBillingNumber || '',
          productCode: matchingDomesticProduct.productCode,
          description: ''
        } : undefined)

    if (!domesticZone?.billingNumber) {
      return { error: 'Keine DHL Abrechnungsnummer konfiguriert. Bitte trage die Produkte und Abrechnungsnummern unter Integrationen → DHL → Produkte ein.' }
    }

    // Validate billing number: DHL requires exactly 14 digits
    const billingNum = domesticZone.billingNumber.replace(/\s/g, '')
    if (billingNum.length !== 14) {
      return { error: `Die DHL Abrechnungsnummer muss exakt 14 Zeichen haben (Format: 10-stellige Kundennummer + 2-stellige Verfahrens-ID + 2-stellige Partner-ID), aktuell: ${billingNum.length} Zeichen. Beispiel: 33844215670101` }
    }

    const returnBillingNum = domesticZone.returnBillingNumber?.replace(/\s/g, '')
      || config.products?.find(p => p.productCode === 'V07PAK' && p.billingNumber)?.billingNumber?.replace(/\s/g, '')

    // Fetch active integrations and initialize adapters dynamically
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
    const adaptersMap = new Map<string, any>()
    for (const integration of activeIntegrations) {
      const adapter = getAdapterForIntegration(integration)
      if (adapter) {
        adaptersMap.set(integration.type, adapter)
        if (integration.type === 'mirakl_custom') {
          const customName = (integration.metadata as any)?.customName
          if (customName) {
            adaptersMap.set(customName.toLowerCase(), adapter)
            adaptersMap.set(customName, adapter)
          }
        } else if (integration.type === 'mirakl_decathlon') {
          adaptersMap.set('Decathlon DE', adapter)
        }
      }
    }

    const baseUrl = config.environment === 'sandbox'
      ? 'https://api-sandbox.dhl.com/parcel/de/shipping/v2'
      : 'https://api-eu.dhl.com/parcel/de/shipping/v2'

    const basicAuth = Buffer.from(`${config.username}:${config.password}`).toString('base64')

    interface ShippingTaskResult {
      success: boolean;
      orderId?: string;
      error?: string;
      labels?: string[];
    }

    const tasks = pendingOrders.map(order => async (): Promise<ShippingTaskResult> => {
      try {
        const { street: rawConsigneeStreet, houseNo: consigneeHouseNo } = splitStreet(order.shippingStreet)
        const consigneeStreet = (rawConsigneeStreet || '').replace(/[,;]+$/, '').trim()

        if (!consigneeStreet || !order.shippingCity || !order.shippingZip) {
          const missingFields: string[] = []
          if (!consigneeStreet) missingFields.push('Straße')
          if (!order.shippingZip) missingFields.push('PLZ')
          if (!order.shippingCity) missingFields.push('Ort')
          throw new Error(`Bestellung ${order.marketplaceOrderId ?? order.id}: Lieferadresse ist unvollständig (${missingFields.join(', ')} fehlt). Bitte trage die Adresse über "Bearbeiten" nach.`)
        }

        const orderConfig = orderConfigMap?.[order.id]
        const destinationCountry = toIso3(order.shippingCountry)
        const isDomestic = destinationCountry === 'DEU'

        let productCode = orderConfig?.productCode || (isDomestic ? (domesticZone.productCode || 'V01PAK') : 'V53WPAK')
        // Normalize legacy V06PAK to V53WPAK (DHL Parcel DE Shipping API v2 product code for DHL Paket International)
        if (productCode === 'V06PAK') {
          productCode = 'V53WPAK'
        }

        // Safety Guard: If shipping internationally, NEVER use domestic-only products (V01PAK, V62WP, V62KP)
        if (!isDomestic && ['V01PAK', 'V62WP', 'V62KP'].includes(productCode)) {
          // Re-route to an appropriate international product configured by user
          const preferredInt = config.products?.find(p => ['V66WPI', 'V53WPAK', 'V55PAK', 'V06PAK'].includes(p.productCode) && p.billingNumber)
            ?? config.zones?.find(z => ['V66WPI', 'V53WPAK', 'V55PAK', 'V06PAK'].includes(z.productCode) && z.billingNumber)
          if (preferredInt) {
            productCode = preferredInt.productCode === 'V06PAK' ? 'V53WPAK' : preferredInt.productCode
          } else {
            throw new Error(`Bestellung ${order.marketplaceOrderId ?? order.id}: Das Produkt ${productCode} (national) kann nicht für das Zielland ${order.shippingCountry} verwendet werden. Bitte hinterlege unter Integrationen → DHL ein Auslandsprodukt (z. B. DHL Europaket oder Warenpost International).`)
          }
        }

        const initialProduct = config.products?.find(p => p.productCode === productCode || (productCode === 'V53WPAK' && p.productCode === 'V06PAK'))

        // Determine if return label should be generated
        const platformReturnSetting = config.platformReturns?.[order.marketplace]
        let needsEnclosedReturn = false

        if (orderConfig?.withReturnLabel !== undefined) {
          needsEnclosedReturn = Boolean(orderConfig.withReturnLabel)
        } else if (initialProduct?.returnType && initialProduct.returnType !== '' && initialProduct.returnType !== 'none') {
          needsEnclosedReturn = true
        } else if (platformReturnSetting === 'enclosed_with_label') {
          needsEnclosedReturn = true
        }

        // Resolve billing number for this product code from products or zones
        const productFromConfig = config.products?.find(p => (p.productCode === productCode || (productCode === 'V53WPAK' && p.productCode === 'V06PAK')) && p.billingNumber)
        let zone = config.zones?.find(z => (z.productCode === productCode || (productCode === 'V53WPAK' && (z.productCode === 'V06PAK' || z.id === 'eu' || z.id === 'international'))) && z.billingNumber)
        if (!zone && productFromConfig?.billingNumber) {
          zone = {
            id: productCode,
            name: productFromConfig.name,
            billingNumber: productFromConfig.billingNumber,
            returnBillingNumber: productFromConfig.returnBillingNumber || '',
            productCode: productFromConfig.productCode === 'V06PAK' ? 'V53WPAK' : productFromConfig.productCode,
            description: ''
          }
        }
        if (!zone) {
          if (productCode === 'V66WPI') {
            zone = config.zones?.find(z => (z.id === 'warenpost_international' || z.productCode === 'V66WPI') && z.billingNumber)
              ?? (config.products?.find(p => p.productCode === 'V66WPI' && p.billingNumber) ? {
                  id: 'warenpost_international',
                  name: 'Warenpost International',
                  billingNumber: config.products.find(p => p.productCode === 'V66WPI' && p.billingNumber)!.billingNumber!,
                  returnBillingNumber: config.products.find(p => p.productCode === 'V66WPI' && p.billingNumber)!.returnBillingNumber || '',
                  productCode: 'V66WPI',
                  description: ''
                } : undefined)
          } else if (['V62WP', 'V62KP'].includes(productCode)) {
            zone = config.zones?.find(z => z.id === 'warenpost' && z.billingNumber)
              ?? (config.products?.find(p => ['V62WP', 'V62KP'].includes(p.productCode) && p.billingNumber) ? {
                  id: 'warenpost',
                  name: 'Warenpost / Kleinpaket',
                  billingNumber: config.products.find(p => ['V62WP', 'V62KP'].includes(p.productCode) && p.billingNumber)!.billingNumber!,
                  returnBillingNumber: '',
                  productCode,
                  description: ''
                } : undefined)
          }
        }
        if (!zone) {
          throw new Error(`Für das Produkt ${productCode} ist keine Abrechnungsnummer unter Integrationen -> DHL hinterlegt. Bitte trage die Abrechnungsnummer unter Integrationen -> DHL ein.`)
        }

        const billingNum = zone.billingNumber.replace(/\s/g, '')
        if (billingNum.length !== 14) {
          throw new Error(`Die Abrechnungsnummer für das ausgewählte Produkt ${productCode} muss exakt 14 Zeichen haben, aktuell: ${billingNum.length} Zeichen.`)
        }

        // Automatically correct productCode based on the procedure ID (Verfahrens-ID) in the billing number
        let resolvedProductCode = productCode
        const verfahrensId = billingNum.slice(10, 12)
        const verfahrensMap: Record<string, string> = {
          '01': 'V01PAK',      // DHL Paket (National)
          '55': 'V55PAK',      // DHL Paket Connect
          '54': 'V54EPAK',     // DHL Europäisches Paket
          '66': 'V66WPI',      // Warenpost International
        }
        if (verfahrensId === '53') {
          // Procedure 53 in DHL Parcel DE Shipping API v2 is V53WPAK (DHL Paket International)
          resolvedProductCode = 'V53WPAK'
        } else if (verfahrensId === '62') {
          if (productCode !== 'V62WP' && productCode !== 'V62KP') {
            resolvedProductCode = 'V62WP'
          }
        } else if (verfahrensMap[verfahrensId]) {
          resolvedProductCode = verfahrensMap[verfahrensId]
        }

        // Final sanity check for domestic vs international
        if (!isDomestic && ['V01PAK', 'V62WP', 'V62KP'].includes(resolvedProductCode)) {
          throw new Error(`Bestellung ${order.marketplaceOrderId ?? order.id}: Das Produkt ${resolvedProductCode} ist nur für innerdeutsche Sendungen zulässig und kann nicht nach ${order.shippingCountry} versendet werden.`)
        }

        // Resolve return billing number if return label is requested
        let resolvedReturnBillingNum: string | undefined = undefined
        if (needsEnclosedReturn) {
          // 1. Check current zone's return billing number
          if (zone.returnBillingNumber && zone.returnBillingNumber.replace(/\s/g, '').length === 14) {
            resolvedReturnBillingNum = zone.returnBillingNumber.replace(/\s/g, '')
          }

          // 2. If destination is DEU (national return):
          const consigneeCountry = toIso3(order.shippingCountry)
          if (!resolvedReturnBillingNum && consigneeCountry === 'DEU') {
            const retZone = config.zones?.find(z => {
              const num = (z.returnBillingNumber || (z.productCode === 'V07PAK' ? z.billingNumber : '')).replace(/\s/g, '')
              return num.length === 14 && (num.slice(10, 12) === '07' || z.id === 'domestic')
            })
            if (retZone) {
              const candidate = (retZone.returnBillingNumber || (retZone.productCode === 'V07PAK' ? retZone.billingNumber : '')).replace(/\s/g, '')
              if (candidate.length === 14) resolvedReturnBillingNum = candidate
            }
            if (!resolvedReturnBillingNum && domesticZone.returnBillingNumber) {
              const domRet = domesticZone.returnBillingNumber.replace(/\s/g, '')
              if (domRet.length === 14) resolvedReturnBillingNum = domRet
            }
          }

          // 3. If destination is international / EU:
          if (!resolvedReturnBillingNum && consigneeCountry !== 'DEU') {
            // First check if matching product in config.products has returnBillingNumber
            const prodMatch = config.products?.find(p => p.productCode === resolvedProductCode && p.returnBillingNumber?.trim())
            if (prodMatch?.returnBillingNumber && prodMatch.returnBillingNumber.replace(/\s/g, '').length === 14) {
              resolvedReturnBillingNum = prodMatch.returnBillingNumber.replace(/\s/g, '')
            }

            // Next check if any international zone has a returnBillingNumber
            if (!resolvedReturnBillingNum) {
              const intZone = config.zones?.find(z => {
                const num = (z.returnBillingNumber || (['V53WPAK', 'V06PAK', 'V66WPI'].includes(z.productCode) ? z.billingNumber : '')).replace(/\s/g, '')
                return num.length === 14 && (num.slice(10, 12) === '53' || z.id === 'eu' || z.id === 'international' || z.id === 'warenpost_international')
              })
              if (intZone) {
                const candidate = (intZone.returnBillingNumber || intZone.billingNumber).replace(/\s/g, '')
                if (candidate.length === 14) resolvedReturnBillingNum = candidate
              }
            }

            // Fallback to any configured product with valid 14-digit returnBillingNumber
            if (!resolvedReturnBillingNum) {
              const anyRetProd = config.products?.find(p => p.returnBillingNumber?.replace(/\s/g, '').length === 14)
              if (anyRetProd?.returnBillingNumber) {
                resolvedReturnBillingNum = anyRetProd.returnBillingNumber.replace(/\s/g, '')
              }
            }
          }

          if (!resolvedReturnBillingNum) {
            throw new Error(`Retouren-Abrechnungsnummer für Produkt ${resolvedProductCode} (${order.marketplace}) fehlt. Bitte trage unter Integrationen -> DHL eine Retouren-Abrechnungsnummer ein.`)
          }
        }

        // Always false to keep return label separate from the outbound label
        const useCombine = false

        // Get weight from map, fallback to order.totalWeight, fallback to product-specific default weight, fallback to defaultWeight
        let resolvedWeight = orderConfig?.weight
        if (resolvedWeight === undefined || resolvedWeight === null) {
          if (order.totalWeight && Number(order.totalWeight) > 0) {
            resolvedWeight = Number(order.totalWeight)
          } else {
            if (resolvedProductCode === 'V62WP') {
              resolvedWeight = config.defaultWeightWarenpost ?? 0.2
            } else if (resolvedProductCode === 'V66WPI') {
              resolvedWeight = config.defaultWeightWarenpostInternational ?? 0.2
            } else if (resolvedProductCode === 'V62KP') {
              resolvedWeight = config.defaultWeightKleinpaket ?? 0.5
            } else {
              resolvedWeight = config.defaultWeight ?? 1
            }
          }
        }

        // Normalize postal code according to UPU guidelines for destination country
        const upperCountry = toIso3(order.shippingCountry)
        const resolvedZip = normalizePostalCode(order.shippingZip, upperCountry)

        const matchingProduct = config.products?.find(p => p.productCode === resolvedProductCode) || config.products?.find(p => p.productCode === productCode)
        const additionalServices = matchingProduct?.additionalServices || []

        const dhlServices: any = {}
        
        if (additionalServices.includes('Premiumversand')) {
          dhlServices.premium = true
        }
        if (additionalServices.includes('Retoure sofort')) {
          dhlServices.endorsement = 'IMMEDIATE'
        }
        if (additionalServices.includes('Alterssichtprüfung')) {
          dhlServices.visualCheckOfAge = { type: 'A18' }
        }
        if (additionalServices.includes('Versandbestätigung') && order.buyerEmail) {
          dhlServices.notification = { email: order.buyerEmail }
        }
        if (additionalServices.includes('GoGreen')) {
          dhlServices.goGreen = { active: true }
        }

        const passEmail = additionalServices.includes('Paketankündigung')

        const shipperIso3 = toIso3(company.warehouseCountry || company.country) || 'DEU'
        const shipperZip = normalizePostalCode(company.warehouseZip || company.zip || '53113', shipperIso3)

        const shipmentPayload: any = {
          profile: 'STANDARD_GRUPPENPROFIL',
          combinedPrinting: useCombine,
          shipments: [{
            product: resolvedProductCode,
            billingNumber: billingNum,
            refNo: (() => {
              const raw = order.marketplaceOrderId ?? order.id.replace(/-/g, '')
              if (raw.length >= 8 && raw.length <= 35) return raw
              return raw.replace(/-/g, '').slice(0, 35).padEnd(8, '0')
            })(),
            shipper: {
              name1: (company.name || 'Absender').slice(0, 50),
              addressStreet: splitStreet(company.warehouseStreet || company.street || '').street || 'Hauptstraße',
              addressHouse: splitStreet(company.warehouseStreet || company.street || '').houseNo === '.' 
                ? '1' 
                : (splitStreet(company.warehouseStreet || company.street || '').houseNo || '1'),
              postalCode: shipperZip,
              city: company.warehouseCity || company.city || 'Bonn',
              country: shipperIso3,
            },
            consignee: {
              name1: (order.shippingCompany || order.shippingName || 'Empfänger').slice(0, 50),
              ...(order.shippingCompany && order.shippingName ? { name2: order.shippingName.slice(0, 50) } : {}),
              ...(order.shippingAddressAddition ? { additionalAddressInformation1: order.shippingAddressAddition.slice(0, 50) } : {}),
              addressStreet: consigneeStreet,
              addressHouse: consigneeHouseNo,
              postalCode: resolvedZip,
              city: order.shippingCity ?? '',
              country: toIso3(order.shippingCountry),
              ...(passEmail && order.buyerEmail ? { email: order.buyerEmail, contact: { email: order.buyerEmail } } : {}),
            },
            details: {
              weight: { uom: 'kg', value: resolvedWeight },
            },
            ...(Object.keys(dhlServices).length > 0 ? { services: dhlServices } : {})
          }],
        }

        // Add return label if requested and billing number is present
        if (needsEnclosedReturn && resolvedReturnBillingNum) {
          shipmentPayload.shipments[0].services = {
            ...shipmentPayload.shipments[0].services,
            dhlRetoure: {
              billingNumber: resolvedReturnBillingNum,
              returnAddress: shipmentPayload.shipments[0].shipper
            }
          }
        }
        
        // --- CUSTOMS LOGIC FOR NON-EU COUNTRIES (e.g., CH, NO, GB, US) ---
        const euIso3 = ['AUT', 'BEL', 'BGR', 'HRV', 'CYP', 'CZE', 'DNK', 'EST', 'FIN', 'FRA', 'DEU', 'GRC', 'HUN', 'IRL', 'ITA', 'LVA', 'LTU', 'LUX', 'MLT', 'NLD', 'POL', 'PRT', 'ROU', 'SVK', 'SVN', 'ESP', 'SWE', 'MCO']
        const destinationIso3 = toIso3(order.shippingCountry)
        const isNonEu = !euIso3.includes(destinationIso3)

        if (isNonEu) {
          const allDbItems = await db.select({
            orderItem: orderItems,
            product: products
          }).from(orderItems)
          .leftJoin(products, and(eq(orderItems.sku, products.sku), eq(products.companyId, auth.activeCompanyId)))
          .where(eq(orderItems.orderId, order.id))

          const physicalItems = allDbItems.filter((row) => {
            const upperSku = (row.orderItem.sku || '').trim().toUpperCase()
            return upperSku !== 'SHIPPING' && upperSku !== 'DISCOUNT'
          })
          const items = physicalItems.length > 0 ? physicalItems : allDbItems

          const customsCurrency = (order.currency || 'EUR').toUpperCase().slice(0, 3)
          const totalOrderItemsCount = items.reduce((sum, row) => sum + Math.max(1, Math.round(Number(row.orderItem.quantity) || 1)), 0)

          const customsItems = items.length > 0
            ? items.map((row) => {
                const rawPrice = Number(row.orderItem.unitPrice)
                const unitPrice = !isNaN(rawPrice) && rawPrice > 0 
                  ? rawPrice 
                  : (Number(order.totalAmount) > 0 ? Number(order.totalAmount) / Math.max(1, totalOrderItemsCount) : 1)

                const singleItemWeight = row.product?.weight && Number(row.product.weight) > 0
                  ? Number(row.product.weight)
                  : Math.max(0.01, Math.round((resolvedWeight / Math.max(1, totalOrderItemsCount)) * 1000) / 1000)

                const rawOrigin = row.product?.countryOfOrigin || company.warehouseCountry || company.country || 'DE'
                const originIso3 = toIso3(rawOrigin) || 'DEU'

                const rawHs = (row.product?.hsCode || '').replace(/\D/g, '')
                const validHs = rawHs.length >= 6 && rawHs.length <= 11 ? rawHs : undefined

                return {
                  itemDescription: (row.product?.title ?? row.orderItem.title ?? 'Goods').trim().slice(0, 50) || 'Goods',
                  countryOfOrigin: originIso3,
                  ...(validHs ? { hsCode: validHs } : {}),
                  itemValue: {
                    currency: customsCurrency,
                    value: Math.max(0.01, Number(unitPrice.toFixed(2)))
                  },
                  itemWeight: {
                    uom: 'kg',
                    value: Math.max(0.001, Number(singleItemWeight.toFixed(3)))
                  },
                  packagedQuantity: Math.max(1, Math.round(Number(row.orderItem.quantity) || 1))
                }
              })
            : [{
                itemDescription: 'Goods',
                countryOfOrigin: shipperIso3 || 'DEU',
                itemValue: {
                  currency: customsCurrency,
                  value: Math.max(0.01, Number((Number(order.totalAmount) || 1).toFixed(2)))
                },
                itemWeight: {
                  uom: 'kg',
                  value: Math.max(0.001, Number(resolvedWeight.toFixed(3)))
                },
                packagedQuantity: 1
              }]

          shipmentPayload.shipments[0].customs = {
            exportType: 'COMMERCIAL_GOODS',
            postalCharges: { currency: customsCurrency, value: 0 },
            items: customsItems
          }
        }

        console.log(`[DHL] Sending shipment for order ${order.id}:`, JSON.stringify(shipmentPayload, null, 2))

        const queryString = '?labelFormat=PDF'
        const response = await fetch(`${baseUrl}/orders${queryString}`, {
          method: 'POST',
          headers: {
            'Authorization': `Basic ${basicAuth}`,
            'dhl-api-key': apiKey,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify(shipmentPayload),
        })

        const responseText = await response.text()
        console.log(`[DHL] Response ${response.status}:`, responseText)

        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            return { success: false, error: `Bestellung ${order.marketplaceOrderId ?? order.id}: DHL-Authentifizierung fehlgeschlagen. Bitte überprüfe deine DHL-Zugangsdaten (Benutzername, Passwort und API-Key) unter Integrationen > DHL.` }
          }
          let apiMsg = responseText
          try {
            const parsed = JSON.parse(responseText)
            let rawMsg = parsed?.items?.[0]?.validationMessages?.map((v: any) => v.validationMessage).join('; ')
              ?? parsed?.items?.[0]?.message
              ?? parsed?.detail
              ?? parsed?.title
              ?? responseText

            if (rawMsg) {
              rawMsg = rawMsg
                .replace(/consignee\.addressHouse/g, 'Hausnummer der Lieferadresse')
                .replace(/consignee\.addressStreet/g, 'Straße der Lieferadresse')
                .replace(/consignee\.postalCode/g, 'Postleitzahl (PLZ) der Lieferadresse')
                .replace(/consignee\.city/g, 'Ort/Stadt der Lieferadresse')
                .replace(/consignee\.name1/g, 'Name der Lieferadresse')
                .replace(/delivery\.destinationAddress\.postcode/g, 'Postleitzahl (PLZ)')
                .replace(/delivery\.destinationAddress\.city/g, 'Ort/Stadt')
            }
            apiMsg = rawMsg
          } catch {/* not JSON */}
          return { success: false, error: `Bestellung ${order.marketplaceOrderId ?? order.id}: HTTP ${response.status} – ${apiMsg}` }
        }

        let data: any
        try {
          data = JSON.parse(responseText)
        } catch {
          return { success: false, error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Ungültige API-Antwort` }
        }

        const shipment = data.items?.[0]
        if (!shipment) {
          return { success: false, error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Kein Sendungsobjekt in Antwort` }
        }

        const trackingNumber = shipment.shipmentTrackingNumber || shipment.shipmentNumber || shipment.shipmentNo || shipment.barcode || ''
        const returnTrackingNumber = shipment.returnShipmentTrackingNumber || shipment.returnShipmentNo || shipment.returnBarcode || ''

        if (!trackingNumber) {
          const availableKeys = Object.keys(shipment).join(', ')
          throw new Error(`Sendungsnummer fehlt in DHL-Antwort (Verfügbare Felder: ${availableKeys})`)
        }

        // DHL returns either a URL or raw base64 PDF data
        const labelUrl = shipment.label?.url ?? (shipment.label?.b64 ? `data:application/pdf;base64,${shipment.label.b64}` : '')
        const returnLabelUrl = shipment.returnLabel?.url ?? (shipment.returnLabel?.b64 ? `data:application/pdf;base64,${shipment.returnLabel.b64}` : '')

        await db
          .update(orders)
          .set({ 
            status: 'shipped', 
            trackingNumber, 
            labelUrl, 
            returnTrackingNumber,
            returnLabelUrl,
            marketplaceConfirmationStatus: order.marketplace === 'manual' ? 'not_applicable' : 'pending',
            updatedAt: new Date() 
          })
          .where(eq(orders.id, order.id))

        const isReplacementLabel = order.status === 'shipped'

        if (!isReplacementLabel) {
          // Auto-generate invoice if enabled for this marketplace (e.g. Decathlon, Shopify, Amazon)
          try {
            const integration = activeIntegrations.find(i => 
              i.type === order.marketplace ||
              (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
              (i.type === 'mirakl_custom' && 
               ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
            )

            const autoInvoiceEnabledAt = (integration?.metadata as any)?.autoInvoiceEnabledAt
            const thresholdDate = autoInvoiceEnabledAt
              ? new Date(autoInvoiceEnabledAt)
              : new Date('2026-05-26T12:00:00Z') // Default threshold to today to prevent invoicing older orders
            const isOrderNew = order.createdAt >= thresholdDate

            if (integration?.autoInvoice && isOrderNew && !isAmazonSwitzerlandOrder(order)) {
              console.log(`[DHL-Action] Auto-generating invoice for order ${order.marketplaceOrderId} during label printing...`)
              const { createInvoiceForOrder } = await import('@/lib/invoice-service')
              const invResult = await createInvoiceForOrder(order.id, auth.activeCompanyId)
              
              // Upload if enabled
              if (invResult && 'pdfBuffer' in invResult && integration.uploadInvoice) {
                const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
                const adapter = getAdapterForIntegration(integration)
                if (adapter?.uploadInvoice) {
                  console.log(`[DHL-Action] Auto-uploading invoice for order ${order.marketplaceOrderId}...`)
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
            console.error(`[DHL-Action] Failed to auto-generate/upload invoice for order ${order.marketplaceOrderId}:`, invError)
          }
        }

        let confirmError: string | undefined = undefined

        // Confirm shipment in marketplace
        if (!isReplacementLabel) {
          const adapter = adaptersMap.get(order.marketplace)
          if (adapter && typeof adapter.confirmShipment === 'function' && order.marketplaceOrderId) {
            console.log(`[DHL-Action] Triggering confirmation for ${order.marketplaceOrderId} on ${order.marketplace} with tracking ${trackingNumber}`)
            try {
              // Otto needs extra arguments (order.rawPayload, returnAddressCarrierId)
              const isOtto = order.marketplace === 'otto'
              const ottoIntegration = activeIntegrations.find(i => i.type === 'otto')
              const ottoReturnAddressCarrierId = ottoIntegration ? (ottoIntegration.metadata as any)?.returnAddressCarrierId : undefined
              
              const targetMarketplaceOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || order.marketplaceOrderId
              await adapter.confirmShipment(
                targetMarketplaceOrderId, 
                trackingNumber, 
                'DHL', 
                returnTrackingNumber || undefined,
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
              const integration = activeIntegrations.find(i => i.type === order.marketplace)
              const downloadInvoice = integration ? !!(integration.metadata as any)?.downloadInvoice : false
              if (downloadInvoice) {
                console.log(`[DHL-Action] Scheduled invoice download for order ${order.marketplaceOrderId}`)
                await new Promise(resolve => setTimeout(resolve, 1000))
                try {
                  const { downloadAndSaveMarketplaceInvoice } = await import('@/workers/marketplace-sync')
                  await downloadAndSaveMarketplaceInvoice(order.id, auth.activeCompanyId, adapter)
                } catch (err) {
                  console.error(`[DHL-Action] Immediate invoice download failed:`, err)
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
                  console.log(`[DHL-Action] Enqueued delayed marketplace sync job for invoice recovery of order ${order.marketplaceOrderId}`)
                } catch (queueErr) {
                  console.error(`[DHL-Action] Failed to enqueue delayed sync job:`, queueErr)
                }
              }
            } catch (confirmErr: any) {
              const msg = confirmErr?.message ?? String(confirmErr)
              console.error(`[${order.marketplace}] Failed to confirm shipment for ${order.marketplaceOrderId}:`, msg)

              const isAlreadyShipped = 
                msg.toLowerCase().includes('bereits auf otto als versendet') ||
                msg.toLowerCase().includes('position_item_included_in_other_shipment') ||
                msg.toLowerCase().includes('already shipped') ||
                msg.toLowerCase().includes('already fulfilled') ||
                msg.toLowerCase().includes('is already fulfilled') ||
                msg.toLowerCase().includes("current status is 'shipped'") ||
                msg.toLowerCase().includes('current status is "shipped"')

              if (isAlreadyShipped) {
                console.log(`[${order.marketplace}] Order was already marked as shipped on marketplace. Treating as confirmed.`)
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
                confirmError = `Bestätigung für ${order.marketplace} fehlgeschlagen (${order.marketplaceOrderId}): ${msg}`
                // Persist failure in DB so order is flagged in UI
                await db
                  .update(orders)
                  .set({
                    marketplaceConfirmationStatus: 'failed',
                    marketplaceConfirmationError: confirmError,
                    updatedAt: new Date(),
                  })
                  .where(eq(orders.id, order.id))
              }
            }
          }
        }

        const orderLabels: string[] = []
        if (labelUrl) orderLabels.push(labelUrl)
        if (returnLabelUrl) orderLabels.push(returnLabelUrl)

        return {
          success: true,
          orderId: order.id,
          error: confirmError,
          labels: orderLabels,
        }
      } catch (err: any) {
        const msg = err?.message ?? String(err)
        console.error(`[DHL] Error processing order ${order.id}:`, msg)
        return { success: false, error: `Bestellung ${order.marketplaceOrderId ?? order.id}: ${msg}` }
      }
    })

    const results = await runWithLimit(tasks, 3)

    let successCount = 0
    const generatedIds: string[] = []
    const shippingErrors: string[] = []
    const confirmErrors: string[] = []
    const allLabels: string[] = []

    for (const res of results) {
      if (res.success) {
        successCount++
        if (res.orderId) {
          generatedIds.push(res.orderId)
        }
        if (res.labels && res.labels.length > 0) {
          allLabels.push(...res.labels)
        }
        if (res.error) {
          confirmErrors.push(res.error)
        }
      } else if (res.error) {
        shippingErrors.push(res.error)
      }
    }

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    if (successCount === 0) {
      // Return the actual API error to the user
      const errorDetail = shippingErrors.length > 0 ? `\n\nDetails: ${shippingErrors[0]}` : ''
      return { error: `Keine Labels konnten erstellt werden.${errorDetail}` }
    }

    if (shippingErrors.length > 0 || confirmErrors.length > 0) {
      const warningParts: string[] = [`Erfolgreich: ${successCount} DHL-Etikett(en) erstellt.`]
      if (shippingErrors.length > 0) {
        warningParts.push(`Folgende Bestellungen konnten nicht versendet werden. Bitte die Lieferadresse prüfen:\n- ${shippingErrors.join('\n- ')}`)
      }
      if (confirmErrors.length > 0) {
        warningParts.push(`Hinweis: Bei folgenden Bestellungen konnte die Versandbestätigung auf dem Marktplatz nicht automatisch abgeschlossen werden:\n- ${confirmErrors.join('\n- ')}`)
      }

      return {
        success: true,
        message: `${successCount} DHL-Versandetikett${successCount === 1 ? '' : 'en'} erstellt!`,
        warning: warningParts.join('\n\n'),
        generatedIds,
        labels: allLabels,
      }
    }

    return {
      success: true,
      message: `${successCount} DHL-Versandetikett${successCount === 1 ? '' : 'en'} erstellt!`,
      generatedIds,
      labels: allLabels,
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Fehler bei der DHL API Kommunikation.' }
  }
}

export async function generateSingleDhlReturnLabelAction(orderId: string) {
  const auth = await requireAuth()

  try {
    // 1. Load DHL config from DB
    const [integration] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.type, 'dhl'),
          eq(marketplaceIntegrations.isActive, true)
        )
      )
      .limit(1)

    if (!integration?.metadata) {
      return { error: 'DHL ist nicht konfiguriert. Bitte richte die DHL-Verbindung unter Integrationen ein.' }
    }

    const config = integration.metadata as DhlConfig

    if (!config || !config.username || !config.password) {
      return { error: 'DHL Zugangsdaten fehlen. Bitte überprüfe die DHL-Konfiguration unter Integrationen.' }
    }

    const apiKey = (config.apiKey || '').trim() || process.env.DHL_API_KEY
    if (!apiKey) {
      return { error: 'Systemfehler: DHL API Key fehlt. Bitte kontaktiere den Support.' }
    }

    // 2. Fetch order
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
      return { error: 'Bestellung konnte nicht gefunden werden.' }
    }

    if (!order.shippingStreet || !order.shippingZip || !order.shippingCity) {
      return { error: 'Lieferadresse des Kunden ist unvollständig (Straße, PLZ oder Stadt fehlt).' }
    }

    // 3. Fetch company for warehouse/shipper address
    const [company] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, auth.activeCompanyId))
      .limit(1)

    if (!company) {
      return { error: 'Unternehmensdaten konnten nicht geladen werden.' }
    }

    const warehouseStreetFull = company.warehouseStreet || company.street
    const warehouseZip = company.warehouseZip || company.zip
    const warehouseCity = company.warehouseCity || company.city
    const warehouseCountry = toIso3(company.warehouseCountry || company.country) || 'DEU'

    if (!warehouseStreetFull || !warehouseZip || !warehouseCity) {
      return { error: 'Keine Empfängeradresse/Lageradresse für Retouren in den Firmeneinstellungen hinterlegt.' }
    }

    const domesticZone = config.zones?.find(z => z.id === 'domestic' && z.billingNumber)
      ?? config.zones?.find(z => z.billingNumber)
    if (!domesticZone?.billingNumber) {
      return { error: 'Keine DHL Abrechnungsnummer hinterlegt.' }
    }

    const isDomestic = toIso3(order.shippingCountry) === 'DEU'
    if (!isDomestic) {
      return { 
        error: `Für das Zielland ${order.shippingCountry || 'Ausland'} kann über diesen DHL-Vertrag kein Retourenlabel generiert werden. Die DHL Paket API unterstützt Retourenlabels nur mit Absenderadresse in Deutschland. Bitte erstelle das Retourenlabel für dieses Land direkt im Marktplatz-Portal (z. B. About You Seller Center) oder über den lokalen Paketdienst (z. B. Post AT).` 
      }
    }

    // Reverse shipment: Customer is sender, merchant warehouse is recipient.
    let productCode = 'V01PAK'
    let zone = config.zones?.find(z => z.productCode === productCode && z.billingNumber)
    if (!zone && isDomestic) {
      zone = domesticZone
    } else if (!zone && !isDomestic) {
      zone = config.zones?.find(z => (z.id === 'eu' || z.productCode === 'V53WPAK' || z.productCode === 'V06PAK') && z.billingNumber) || domesticZone
    }

    let billingNum = (zone?.billingNumber || domesticZone.billingNumber).replace(/\s/g, '')
    if (billingNum.length !== 14) {
      return { error: `Ungültige DHL Abrechnungsnummer (${billingNum}). Sie muss 14 Zeichen lang sein.` }
    }

    // Adjust product code based on procedure ID if necessary
    const verfahrensId = billingNum.slice(10, 12)
    if (verfahrensId === '01') productCode = 'V01PAK'
    else if (verfahrensId === '53') productCode = isDomestic ? 'V01PAK' : 'V53WPAK'
    else if (verfahrensId === '55') productCode = 'V55PAK'

    const baseUrl = config.environment === 'sandbox'
      ? 'https://api-sandbox.dhl.com/parcel/de/shipping/v2'
      : 'https://api-eu.dhl.com/parcel/de/shipping/v2'

    const basicAuth = Buffer.from(`${config.username}:${config.password}`).toString('base64')

    const { street: rawCustomerStreet, houseNo: rawCustomerHouseNo } = splitStreet(order.shippingStreet)
    const { street: rawWarehouseStreet, houseNo: rawWarehouseHouseNo } = splitStreet(warehouseStreetFull)
    const customerStreet = (rawCustomerStreet || 'Hauptstraße').replace(/[,;]+$/, '').trim()
    const warehouseStreet = (rawWarehouseStreet || company.street || 'Hauptstraße').replace(/[,;]+$/, '').trim()
    const customerHouseNo = rawCustomerHouseNo === '.' ? '1' : (rawCustomerHouseNo || '1')
    const warehouseHouseNo = rawWarehouseHouseNo === '.' ? '1' : (rawWarehouseHouseNo || '1')

    const customerCountry = toIso3(order.shippingCountry)
    const customerZip = normalizePostalCode(order.shippingZip || '10115', customerCountry)

    const weight = Number(order.totalWeight) > 0 ? Number(order.totalWeight) : (config.defaultWeight ?? 1)

    const shipmentPayload: any = {
      profile: 'STANDARD_GRUPPENPROFIL',
      shipments: [{
        product: productCode,
        billingNumber: billingNum,
        refNo: (() => {
          const raw = `RET-${order.marketplaceOrderId ?? order.id.replace(/-/g, '')}`
          if (raw.length >= 8 && raw.length <= 35) return raw
          return raw.replace(/-/g, '').slice(0, 35).padEnd(8, '0')
        })(),
        // Shipper is customer
        shipper: {
          name1: (order.shippingCompany || order.shippingName || 'Kunde').slice(0, 50),
          ...(order.shippingCompany && order.shippingName ? { name2: order.shippingName.slice(0, 50) } : {}),
          ...(order.shippingAddressAddition ? { additionalAddressInformation1: order.shippingAddressAddition.slice(0, 50) } : {}),
          addressStreet: customerStreet,
          addressHouse: customerHouseNo,
          postalCode: customerZip,
          city: order.shippingCity ?? 'Berlin',
          country: customerCountry,
          ...(order.buyerEmail ? { email: order.buyerEmail } : {}),
        },
        // Consignee is merchant's warehouse
        consignee: {
          name1: (company.name || 'Empfänger').slice(0, 50),
          addressStreet: warehouseStreet || 'Hauptstraße',
          addressHouse: warehouseHouseNo === '.' ? '1' : (warehouseHouseNo || '1'),
          postalCode: normalizePostalCode(warehouseZip, warehouseCountry),
          city: warehouseCity,
          country: warehouseCountry,
        },
        details: {
          weight: { uom: 'kg', value: weight },
        }
      }]
    }

    console.log(`[DHL Return Action] Requesting return label for order ${order.id}:`, JSON.stringify(shipmentPayload, null, 2))

    const response = await fetch(`${baseUrl}/orders?labelFormat=PDF`, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'dhl-api-key': apiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(shipmentPayload),
    })

    const responseText = await response.text()
    console.log(`[DHL Return Action] Response ${response.status}:`, responseText)

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        return { error: 'DHL-Authentifizierung fehlgeschlagen. Bitte überprüfe deine DHL-Zugangsdaten unter Integrationen > DHL.' }
      }
      let apiMsg = responseText
      try {
        const parsed = JSON.parse(responseText)
        let rawMsg = parsed?.items?.[0]?.validationMessages?.map((v: any) => v.validationMessage).join('; ')
          ?? parsed?.items?.[0]?.message
          ?? parsed?.detail
          ?? parsed?.title
          ?? responseText

        if (rawMsg) {
          rawMsg = rawMsg
            .replace(/consignee\.addressHouse/g, 'Hausnummer des Lagers')
            .replace(/consignee\.addressStreet/g, 'Straße des Lagers')
            .replace(/consignee\.postalCode/g, 'Postleitzahl des Lagers')
            .replace(/shipper\.addressHouse/g, 'Hausnummer der Kundenadresse')
            .replace(/shipper\.addressStreet/g, 'Straße der Kundenadresse')
            .replace(/shipper\.postalCode/g, 'Postleitzahl der Kundenadresse')
        }
        apiMsg = rawMsg
      } catch {}
      return { error: `DHL API-Fehler (HTTP ${response.status}): ${apiMsg}` }
    }

    let data: any
    try {
      data = JSON.parse(responseText)
    } catch {
      return { error: 'Ungültige Antwort von der DHL API erhalten.' }
    }

    const shipment = data.items?.[0]
    if (!shipment) {
      return { error: 'Kein Sendungsobjekt in der DHL-Antwort vorhanden.' }
    }

    // Check item-level error status or validation messages
    if (shipment.sstatus?.statusCode && Number(shipment.sstatus.statusCode) >= 400) {
      let rawMsg = shipment.validationMessages?.map((v: any) => v.validationMessage).filter(Boolean).join('; ')
        || shipment.sstatus.detail
        || shipment.sstatus.title
        || 'Unbekannter Fehler bei der DHL-Validierung.'

      rawMsg = rawMsg
        .replace(/consignee\.addressHouse/g, 'Hausnummer des Lagers')
        .replace(/consignee\.addressStreet/g, 'Straße des Lagers')
        .replace(/consignee\.postalCode/g, 'Postleitzahl des Lagers')
        .replace(/shipper\.addressHouse/g, 'Hausnummer der Kundenadresse')
        .replace(/shipper\.addressStreet/g, 'Straße der Kundenadresse')
        .replace(/shipper\.postalCode/g, 'Postleitzahl der Kundenadresse')

      return { error: `DHL Validierungsfehler: ${rawMsg}` }
    }

    const returnTrackingNumber =
      shipment.shipmentNo ||
      shipment.shipmentTrackingNumber ||
      shipment.shipmentNumber ||
      shipment.barcode ||
      shipment.returnShipmentNo ||
      shipment.returnShipmentTrackingNumber ||
      shipment.returnBarcode ||
      ''

    const returnLabelUrl =
      shipment.label?.url ||
      (shipment.label?.b64 ? `data:application/pdf;base64,${shipment.label.b64}` : '') ||
      shipment.returnLabel?.url ||
      (shipment.returnLabel?.b64 ? `data:application/pdf;base64,${shipment.returnLabel.b64}` : '') ||
      ''

    if (!returnTrackingNumber || !returnLabelUrl) {
      const msgs = shipment.validationMessages?.map((v: any) => v.validationMessage).filter(Boolean).join('; ')
      if (msgs) {
        return { error: `DHL API-Meldung: ${msgs}` }
      }
      return { error: 'Sendungsnummer oder PDF-Label fehlt in der DHL-Antwort.' }
    }

    // Save return tracking number and label on order
    await db
      .update(orders)
      .set({
        returnTrackingNumber,
        returnLabelUrl,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, order.id))

    // If marketplace confirmation was failed or pending, attempt to confirm to marketplace with the new return tracking number
    let confirmationSuffix = ''
    if (order.marketplaceConfirmationStatus === 'failed' || order.marketplaceConfirmationStatus === 'pending') {
      try {
        const { marketplaceIntegrations } = await import('@/db/schema/integrations')
        const [integration] = await db
          .select()
          .from(marketplaceIntegrations)
          .where(and(eq(marketplaceIntegrations.companyId, auth.activeCompanyId), eq(marketplaceIntegrations.type, order.marketplace as any)))
          .limit(1)

        if (integration) {
          const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
          const adapter = getAdapterForIntegration(integration)
          if (adapter && typeof adapter.confirmShipment === 'function') {
            const isOtto = order.marketplace === 'otto'
            const ottoReturnAddressCarrierId = isOtto ? (integration.metadata as any)?.returnAddressCarrierId : undefined
            const targetMarketplaceOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || order.marketplaceOrderId

            let carrier = 'DHL'
            if (order.trackingNumber) {
              const tn = order.trackingNumber.trim()
              if (tn.startsWith('0034') || tn.startsWith('05') || tn.length === 14) {
                carrier = 'DHL'
              } else if (tn.length >= 16) {
                carrier = 'HERMES'
              }
            }

            await adapter.confirmShipment(
              targetMarketplaceOrderId,
              order.trackingNumber || '',
              carrier,
              returnTrackingNumber,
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

            confirmationSuffix = ` & Marktplatz (${order.marketplace.toUpperCase()}) bestätigt!`
          }
        }
      } catch (confirmErr: any) {
        const msg = confirmErr?.message ?? String(confirmErr)
        console.warn('[DHL Return Action] Auto-confirm shipment with return label:', msg)
        const isAlreadyShipped = 
          msg.toLowerCase().includes('bereits auf otto als versendet') ||
          msg.toLowerCase().includes('position_item_included_in_other_shipment') ||
          msg.toLowerCase().includes('already shipped') ||
          msg.toLowerCase().includes('already fulfilled') ||
          msg.toLowerCase().includes('is already fulfilled') ||
          msg.toLowerCase().includes("current status is 'shipped'") ||
          msg.toLowerCase().includes('current status is "shipped"')

        if (isAlreadyShipped) {
          await db
            .update(orders)
            .set({
              marketplaceConfirmationStatus: 'confirmed',
              marketplaceConfirmationError: null,
              marketplaceConfirmedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, order.id))
          confirmationSuffix = ` & Marktplatz-Status auf bestätigt aktualisiert!`
        }
      }
    }

    revalidatePath('/orders')
    revalidatePath('/dashboard')

    return {
      success: true,
      returnTrackingNumber,
      returnLabelUrl,
      message: `DHL-Retourenlabel erfolgreich erstellt: ${returnTrackingNumber}${confirmationSuffix}`,
    }
  } catch (error) {
    console.error('[DHL Return Action] Error:', error)
    return { error: error instanceof Error ? error.message : 'Fehler bei der DHL Retourenlabel-Erstellung.' }
  }
}

export async function generateDpdLabelsAction(
  orderIds?: string[],
  orderConfigMap?: Record<string, { weight: number }>
) {
  const auth = await requireAuth()

  try {
    const dpd = await DpdAdapter.initialize(auth.activeCompanyId)

    // Find all 'pending' orders that need labels (or specific orders if orderIds is provided)
    const pendingOrders = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.companyId, auth.activeCompanyId),
          orderIds && orderIds.length > 0 ? inArray(orders.id, orderIds) : ne(orders.status, 'shipped')
        )
      )

    if (pendingOrders.length === 0) {
      return { error: 'Es wurden keine passenden Bestellungen gefunden.' }
    }

    // Fetch company info for shipper address
    const [company] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, auth.activeCompanyId))
      .limit(1)

    if (!company) {
      return { error: 'Unternehmensdaten konnten nicht geladen werden.' }
    }

    if (!company.street || !company.zip || !company.city) {
      return { error: 'Keine Rechnungsadresse hinterlegt. Bitte trage deine Rechnungsadresse in den Firmeinstellungen ein, bevor du Versandlabels erstellst.' }
    }

    // Fetch active integrations and initialize adapters dynamically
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
    const adaptersMap = new Map<string, any>()
    for (const integration of activeIntegrations) {
      const adapter = getAdapterForIntegration(integration)
      if (adapter) {
        adaptersMap.set(integration.type, adapter)
        if (integration.type === 'mirakl_custom') {
          const customName = (integration.metadata as any)?.customName
          if (customName) {
            adaptersMap.set(customName.toLowerCase(), adapter)
            adaptersMap.set(customName, adapter)
          }
        } else if (integration.type === 'mirakl_decathlon') {
          adaptersMap.set('Decathlon DE', adapter)
        }
      }
    }

    interface ShippingTaskResult {
      success: boolean
      orderId?: string
      error?: string
    }

    const tasks = pendingOrders.map(order => async (): Promise<ShippingTaskResult> => {
      try {
        if (!order.shippingStreet || !order.shippingCity || !order.shippingZip) {
          const missingFields: string[] = []
          if (!order.shippingStreet) missingFields.push('Straße')
          if (!order.shippingZip) missingFields.push('PLZ')
          if (!order.shippingCity) missingFields.push('Ort')
          throw new Error(`Bestellung ${order.marketplaceOrderId ?? order.id}: Lieferadresse ist unvollständig (${missingFields.join(', ')} fehlt). Bitte trage die Adresse über "Bearbeiten" nach.`)
        }

        const customWeight = orderConfigMap?.[order.id]?.weight
        const { labelUrl, trackingNumber } = await dpd.generateLabelForOrder(order, company, {
          weight: customWeight,
        })

        // Update order status to shipped and save label
        await db
          .update(orders)
          .set({
            status: 'shipped',
            trackingNumber,
            labelUrl,
            marketplaceConfirmationStatus: order.marketplace === 'manual' ? 'not_applicable' : 'pending',
            updatedAt: new Date(),
          })
          .where(eq(orders.id, order.id))

        const isReplacementLabel = order.status === 'shipped'

        // Auto-generate invoice if enabled for this marketplace (e.g. Decathlon, Shopify, Amazon)
        if (!isReplacementLabel) {
          try {
            const integration = activeIntegrations.find(i =>
              i.type === order.marketplace ||
              (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
              (i.type === 'mirakl_custom' &&
                ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
            )

            const autoInvoiceEnabledAt = (integration?.metadata as any)?.autoInvoiceEnabledAt
            const thresholdDate = autoInvoiceEnabledAt
              ? new Date(autoInvoiceEnabledAt)
              : new Date('2026-05-26T12:00:00Z') // Default threshold to today to prevent invoicing older orders
            const isOrderNew = order.createdAt >= thresholdDate

            if (integration?.autoInvoice && isOrderNew && !isAmazonSwitzerlandOrder(order)) {
              console.log(`[DPD-Action] Auto-generating invoice for order ${order.marketplaceOrderId} during label printing...`)
              const { createInvoiceForOrder } = await import('@/lib/invoice-service')
              const invResult = await createInvoiceForOrder(order.id, auth.activeCompanyId)

              // Upload if enabled
              if (invResult && 'pdfBuffer' in invResult && integration.uploadInvoice) {
                const adapter = getAdapterForIntegration(integration)
                if (adapter?.uploadInvoice) {
                  console.log(`[DPD-Action] Auto-uploading invoice for order ${order.marketplaceOrderId}...`)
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
            console.error(`[DPD-Action] Failed to auto-generate/upload invoice for order ${order.marketplaceOrderId}:`, invError)
          }
        }

        let confirmError: string | undefined = undefined

        // Confirm shipment in marketplace
        if (!isReplacementLabel) {
          const adapter = adaptersMap.get(order.marketplace)
          if (adapter && typeof adapter.confirmShipment === 'function' && order.marketplaceOrderId) {
            console.log(`[DPD-Action] Triggering confirmation for ${order.marketplaceOrderId} on ${order.marketplace} with tracking ${trackingNumber}`)
            try {
              const isOtto = order.marketplace === 'otto'
              const ottoIntegration = activeIntegrations.find(i => i.type === 'otto')
              const ottoReturnAddressCarrierId = ottoIntegration ? (ottoIntegration.metadata as any)?.returnAddressCarrierId : undefined

              const targetMarketplaceOrderId = (order.rawPayload as any)?.originalMarketplaceOrderId || order.marketplaceOrderId
              await adapter.confirmShipment(
                targetMarketplaceOrderId,
                trackingNumber,
                'DPD',
                undefined,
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
            } catch (confirmErr: any) {
              const msg = confirmErr?.message ?? String(confirmErr)
              console.error(`[${order.marketplace}] Failed to confirm DPD shipment for ${order.marketplaceOrderId}:`, msg)

              const isAlreadyShipped =
                msg.toLowerCase().includes('bereits auf otto als versendet') ||
                msg.toLowerCase().includes('position_item_included_in_other_shipment') ||
                msg.toLowerCase().includes('already shipped') ||
                msg.toLowerCase().includes('already fulfilled') ||
                msg.toLowerCase().includes('is already fulfilled') ||
                msg.toLowerCase().includes("current status is 'shipped'") ||
                msg.toLowerCase().includes('current status is "shipped"')

              if (isAlreadyShipped) {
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
                confirmError = `Bestätigung für ${order.marketplace} fehlgeschlagen (${order.marketplaceOrderId}): ${msg}`
                await db
                  .update(orders)
                  .set({
                    marketplaceConfirmationStatus: 'failed',
                    marketplaceConfirmationError: msg.slice(0, 500),
                    updatedAt: new Date(),
                  })
                  .where(eq(orders.id, order.id))
              }
            }
          }
        }

        return { success: true, orderId: order.id, error: confirmError }
      } catch (err: any) {
        console.error(`[DPD-Action] Error creating label for order ${order.id}:`, err)
        return { success: false, orderId: order.id, error: err.message || 'DPD Labelerstellung fehlgeschlagen' }
      }
    })

    const results = await runWithLimit(tasks, 3)

    let successCount = 0
    const generatedIds: string[] = []
    const shippingErrors: string[] = []
    const confirmErrors: string[] = []

    for (const res of results) {
      if (res.success) {
        successCount++
        if (res.orderId) {
          generatedIds.push(res.orderId)
        }
        if (res.error) {
          confirmErrors.push(res.error)
        }
      } else if (res.error) {
        shippingErrors.push(res.error)
      }
    }

    revalidatePath('/dashboard')
    revalidatePath('/orders')

    if (successCount === 0) {
      const errorDetail = shippingErrors.length > 0 ? `\n\nDetails: ${shippingErrors[0]}` : ''
      return { error: `Keine DPD-Labels konnten erstellt werden.${errorDetail}` }
    }

    if (shippingErrors.length > 0 || confirmErrors.length > 0) {
      const warningParts: string[] = [`Erfolgreich: ${successCount} DPD-Etikett(en) erstellt.`]
      if (shippingErrors.length > 0) {
        warningParts.push(`Folgende Bestellungen konnten nicht versendet werden:\n- ${shippingErrors.join('\n- ')}`)
      }
      if (confirmErrors.length > 0) {
        warningParts.push(`Hinweis: Bei folgenden Bestellungen konnte die Versandbestätigung auf dem Marktplatz nicht automatisch abgeschlossen werden:\n- ${confirmErrors.join('\n- ')}`)
      }

      return {
        success: true,
        message: `${successCount} Versandetiketten wurden über DPD generiert!`,
        warning: warningParts.join('\n\n'),
        generatedIds,
      }
    }

    return {
      success: true,
      message: `${successCount} Versandetiketten wurden über DPD generiert!`,
      generatedIds,
    }
  } catch (error) {
    console.error('[DPD Action] Error:', error)
    return { error: error instanceof Error ? error.message : 'Fehler bei der DPD API Kommunikation.' }
  }
}

async function runWithLimit<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let index = 0;
  async function worker() {
    while (index < tasks.length) {
      const currentIndex = index++;
      results[currentIndex] = await tasks[currentIndex]();
    }
  }
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

