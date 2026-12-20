import Papa from 'papaparse'
import { db } from '@/db/client'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { orders } from '@/db/schema/orders'
import { returnsLog, returnedItems } from '@/db/schema/returns'
import { galaxusProcessedEdiFiles } from '@/db/schema/galaxus'
import { ensureGalaxusTablesExist } from '@/db/ensure-galaxus-tables'
import { eq, and, inArray, sql } from 'drizzle-orm'
import type {
  MarketplaceAdapter,
  MarketplaceOrderItem,
  MarketplaceProduct,
  NormalizedOrder,
} from './base'
import {
  type GalaxusIntegrationConfig,
  buildGalaxusEdiFilename,
  buildGalaxusExportInvoiceFilename,
  buildGalaxusFeedFilename,
  resolveGalaxusConfigFromIntegration,
} from '@/lib/galaxus-config'
import {
  GalaxusSftpTransport,
  type GalaxusSftpClientLike,
  joinSftpPath,
} from '@/lib/galaxus-sftp'
import {
  type GalaxusParsedOrder,
  type GalaxusXmlParty,
  type GalaxusXmlProductId,
  buildGalaxusCanrXml,
  buildGalaxusDelrXml,
  buildGalaxusEolnXml,
  buildGalaxusOrdrXml,
  buildGalaxusSurnXml,
  getGalaxusLocalizedRejectionComment,
  parseGalaxusCanpXml,
  parseGalaxusOrdpXml,
  parseGalaxusRetpXml,
} from '@/lib/galaxus-xml'
import { generateGalaxusFeedsForIntegration } from '@/lib/galaxus-feeds'

export interface PendingInboundOrdp {
  fileName: string
  remotePath: string
  orderId: string
  parsed: GalaxusParsedOrder
}

function buildAddressAddition(party?: GalaxusXmlParty): string | undefined {
  if (!party) return undefined
  const parts = [
    party.name2,
    party.name3,
    party.department,
    party.boxNo && party.street ? `Postfach ${party.boxNo}` : undefined,
  ].filter((p): p is string => Boolean(p && p.trim()))
  return parts.length > 0 ? parts.join(', ') : undefined
}

function resolvePartyDisplayName(party?: GalaxusXmlParty): string {
  if (!party) return ''
  const person = [party.firstName, party.contactName].filter(Boolean).join(' ').trim()
  if (person) return person
  if (party.name2?.trim()) return party.name2.trim()
  if (party.name?.trim()) return party.name.trim()
  return ''
}

function sanitizeInboundEmail(email?: string): string | undefined {
  if (!email) return undefined
  const trimmed = email.trim()
  if (!trimmed) return undefined
  // Galaxus explicitly instructs partners never to email noreply@galaxus.ch / noreply@galaxus.de
  if (/^noreply@galaxus\.(ch|de)$/i.test(trimmed)) return undefined
  return trimmed
}

type GalaxusRawOrderItem = {
  sku?: string
  asin?: string
  quantity?: number | string
  productId?: Partial<GalaxusXmlProductId> & { supplierPid?: string }
}

function resolveProductIdFromRawPayload(
  rawOrderPayload: unknown,
  sku?: string | null
): GalaxusXmlProductId {
  const raw =
    rawOrderPayload && typeof rawOrderPayload === 'object'
      ? (rawOrderPayload as Record<string, unknown>)
      : {}
  const rawItems: GalaxusRawOrderItem[] = Array.isArray(raw.items) ? (raw.items as GalaxusRawOrderItem[]) : []
  const target = (sku || '').trim().toLowerCase()

  const match = rawItems.find((item) => {
    const pid = item?.productId || {}
    return (
      String(pid.supplierPid || '').trim().toLowerCase() === target ||
      String(pid.internationalPid || '').trim().toLowerCase() === target ||
      String(pid.buyerPid || '').trim().toLowerCase() === target
    )
  })

  if (match?.productId) {
    return {
      supplierPid: match.productId.supplierPid || sku || 'UNKNOWN',
      internationalPid: match.productId.internationalPid || undefined,
      buyerPid: match.productId.buyerPid || undefined,
    }
  }

  return {
    supplierPid: sku || 'UNKNOWN',
  }
}

export class GalaxusAdapter implements MarketplaceAdapter {
  readonly marketplace = 'galaxus' as const
  readonly config: GalaxusIntegrationConfig
  private readonly transport: GalaxusSftpTransport
  private pendingInboundOrdps: PendingInboundOrdp[] = []

  constructor(
    private readonly integration: typeof marketplaceIntegrations.$inferSelect,
    sftpClientFactory?: () => Promise<GalaxusSftpClientLike>
  ) {
    this.config = resolveGalaxusConfigFromIntegration(integration)
    this.transport = new GalaxusSftpTransport(this.config, sftpClientFactory)
  }

  private getSupplierIdForFiles(): string {
    return this.config.supplierId || this.config.providerName || this.config.username || 'SUPPLIER'
  }

  private async updateIntegrationGalaxusMeta(patch: Record<string, unknown>): Promise<void> {
    try {
      const patchJson = JSON.stringify(patch)
      await db
        .update(marketplaceIntegrations)
        .set({
          metadata: sql`jsonb_set(
            COALESCE(${marketplaceIntegrations.metadata}, '{}'::jsonb),
            '{galaxus}',
            COALESCE(${marketplaceIntegrations.metadata}->'galaxus', '{}'::jsonb) || ${patchJson}::jsonb,
            true
          )`,
          updatedAt: new Date(),
        })
        .where(eq(marketplaceIntegrations.id, this.integration.id))
    } catch (err) {
      console.warn('[GalaxusAdapter] Failed to update integration metadata:', err)
    }
  }

  private async recordProcessedFile(params: {
    companyId: string
    fileName: string
    messageType: string
    direction: 'inbound' | 'outbound'
    marketplaceOrderId?: string
    status?: 'processed' | 'error'
    errorMessage?: string
    deletedFromSftp?: boolean
  }): Promise<void> {
    try {
      await ensureGalaxusTablesExist()
      await db
        .insert(galaxusProcessedEdiFiles)
        .values({
          companyId: params.companyId,
          integrationId: this.integration.id,
          fileName: params.fileName,
          messageType: params.messageType,
          direction: params.direction,
          marketplaceOrderId: params.marketplaceOrderId || null,
          status: params.status || 'processed',
          errorMessage: params.errorMessage || null,
          deletedFromSftp: Boolean(params.deletedFromSftp),
        })
        .onConflictDoUpdate({
          target: [galaxusProcessedEdiFiles.integrationId, galaxusProcessedEdiFiles.fileName],
          set: {
            status: params.status || 'processed',
            errorMessage: params.errorMessage || null,
            deletedFromSftp: Boolean(params.deletedFromSftp),
            processedAt: new Date(),
          },
        })
    } catch (err) {
      console.warn('[GalaxusAdapter] Could not record processed EDI file:', err)
    }
  }

  /**
   * Fetches unshipped ORDP XML files from SFTP `ediInboundDir`.
   * Files are NOT deleted here; call `acknowledgeImportedOrders` after DB persistence succeeds.
   */
  async fetchUnshippedOrders(
    companyId: string
  ): Promise<NormalizedOrder[]> {
    if (!this.config.syncOrders) {
      console.log(`[GalaxusAdapter] Order sync disabled for company ${companyId}.`)
      return []
    }

    await ensureGalaxusTablesExist()
    this.pendingInboundOrdps = []

    const processedRows = await db
      .select({ fileName: galaxusProcessedEdiFiles.fileName })
      .from(galaxusProcessedEdiFiles)
      .where(
        and(
          eq(galaxusProcessedEdiFiles.integrationId, this.integration.id),
          eq(galaxusProcessedEdiFiles.direction, 'inbound'),
          eq(galaxusProcessedEdiFiles.status, 'processed')
        )
      )
    const alreadyProcessed = new Set(processedRows.map((r) => r.fileName))

    const normalizedOrders: NormalizedOrder[] = []

    await this.transport.withSession(
      async (client) => {
        const entries = await this.transport.listFiles(
          this.config.ediInboundDir,
          (e) => /^GORDP_.*\.xml$/i.test(e.name),
          client
        )

        console.log(`[GalaxusAdapter] Found ${entries.length} ORDP file(s) in ${this.config.ediInboundDir}.`)

        for (const entry of entries) {
          if (alreadyProcessed.has(entry.name)) {
            continue
          }

          const remotePath = joinSftpPath(this.config.ediInboundDir, entry.name)
          try {
            const buf = await this.transport.downloadFile(remotePath, client)
            const xml = buf.toString('utf8')
            const parsed = parseGalaxusOrdpXml(xml)

            const delivery = parsed.deliveryParty || parsed.buyerParty
            const buyer = parsed.buyerParty || parsed.deliveryParty

            const deliveryPerson = resolvePartyDisplayName(delivery)
            const buyerDisplayName =
              buyer?.name?.trim() || resolvePartyDisplayName(buyer) || deliveryPerson || 'Galaxus'

            const street =
              delivery?.street?.trim() || (delivery?.boxNo ? `Postfach ${delivery.boxNo.trim()}` : '')

            const items: MarketplaceOrderItem[] = parsed.items.map((item) => {
              const net = item.unitPriceExclVat
              const taxPerUnit = item.taxAmountPerUnit
              const gross = Number((net + taxPerUnit).toFixed(4))
              const taxRate =
                net > 0 ? Math.round((taxPerUnit / net) * 10000) / 10000 : 0

              const sku =
                item.productId.supplierPid ||
                item.productId.internationalPid ||
                item.productId.buyerPid ||
                'UNKNOWN'

              return {
                sku,
                asin: item.productId.buyerPid || item.productId.internationalPid || undefined,
                title: item.productId.descriptionShort || `Galaxus Artikel ${sku}`,
                quantity: item.quantity,
                unitPrice: gross,
                taxRate,
              }
            })

            const totalAmount = Number(
              items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0).toFixed(2)
            )
            const taxAmount = Number(
              parsed.items.reduce((sum, i) => sum + i.taxAmountPerUnit * i.quantity, 0).toFixed(2)
            )

            normalizedOrders.push({
              marketplaceOrderId: parsed.orderId,
              marketplace: 'galaxus',
              purchaseDate: new Date(parsed.orderDate || parsed.generationDate || Date.now()),
              buyer: {
                name: buyerDisplayName,
                email: sanitizeInboundEmail(buyer?.email),
                phone: buyer?.phone || delivery?.phone || undefined,
              },
              shippingAddress: {
                name: deliveryPerson || delivery?.name || buyerDisplayName,
                company:
                  delivery?.name && deliveryPerson && delivery.name !== deliveryPerson
                    ? delivery.name
                    : delivery?.name && !deliveryPerson
                    ? delivery.name
                    : undefined,
                addressAddition: buildAddressAddition(delivery),
                phone: delivery?.phone || undefined,
                street,
                city: delivery?.city || '',
                zip: delivery?.zip || '',
                country: delivery?.countryCoded || delivery?.country || 'DE',
              },
              currency: parsed.currency || this.config.currency || 'EUR',
              items,
              totalAmount,
              taxAmount,
              rawPayload: {
                ...parsed,
                _sftpFileName: entry.name,
                _sftpFilePath: remotePath,
                _supplierId: this.getSupplierIdForFiles(),
              },
            })

            this.pendingInboundOrdps.push({
              fileName: entry.name,
              remotePath,
              orderId: parsed.orderId,
              parsed,
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[GalaxusAdapter] Failed to parse ORDP file ${entry.name}:`, msg)
            await this.recordProcessedFile({
              companyId,
              fileName: entry.name,
              messageType: 'ORDP',
              direction: 'inbound',
              status: 'error',
              errorMessage: msg,
              deletedFromSftp: false,
            })
          }
        }
      },
      { maxTransientRetries: 1 }
    )

    return normalizedOrders
  }

  /**
   * Called after `persistOrders` completes: sends ORDR responses (if enabled),
   * marks ORDP files as processed, and deletes imported ORDP files from SFTP.
   */
  async acknowledgeImportedOrders(companyId: string): Promise<{ acknowledged: number; deleted: number }> {
    if (this.pendingInboundOrdps.length === 0) {
      return { acknowledged: 0, deleted: 0 }
    }

    const batch = [...this.pendingInboundOrdps]
    this.pendingInboundOrdps = []

    const orderIds = batch.map((b) => b.orderId)
    const dbOrders =
      orderIds.length > 0
        ? await db
            .select({
              id: orders.id,
              marketplaceOrderId: orders.marketplaceOrderId,
              deliveryNoteNumber: orders.deliveryNoteNumber,
            })
            .from(orders)
            .where(
              and(
                eq(orders.companyId, companyId),
                eq(orders.marketplace, 'galaxus'),
                inArray(orders.marketplaceOrderId, orderIds)
              )
            )
        : []
    const dbOrderMap = new Map(dbOrders.map((o) => [o.marketplaceOrderId, o]))

    let acknowledged = 0
    let deleted = 0

    await this.transport.withSession(
      async (client) => {
        for (const item of batch) {
          const dbOrder = dbOrderMap.get(item.orderId)
          if (!dbOrder) {
            continue
          }

          const docNo = dbOrder.deliveryNoteNumber || item.orderId

          if (this.config.autoOrderResponse) {
            const ordrXml = buildGalaxusOrdrXml({
              orderId: item.orderId,
              supplierOrderId: docNo,
              items: item.parsed.items.map((line) => ({
                productId: line.productId,
                quantity: line.quantity,
                deliveryStartDate: line.deliveryStartDate,
                deliveryEndDate: line.deliveryEndDate || line.deliveryStartDate,
              })),
            })
            const ordrFilename = buildGalaxusEdiFilename({
              type: 'ORDR',
              supplierId: this.getSupplierIdForFiles(),
              orderId: item.orderId,
              documentNo: docNo,
            })
            await this.transport.uploadFileAtomic(this.config.ediOutboundDir, ordrFilename, ordrXml, {
              overwrite: false,
              existingClient: client,
            })
            await this.recordProcessedFile({
              companyId,
              fileName: ordrFilename,
              messageType: 'ORDR',
              direction: 'outbound',
              marketplaceOrderId: item.orderId,
              status: 'processed',
            })
          }

          let wasDeleted = false
          if (this.config.deleteProcessedEdi) {
            await this.transport.deleteFile(item.remotePath, client)
            wasDeleted = true
            deleted++
          }

          await this.recordProcessedFile({
            companyId,
            fileName: item.fileName,
            messageType: 'ORDP',
            direction: 'inbound',
            marketplaceOrderId: item.orderId,
            status: 'processed',
            deletedFromSftp: wasDeleted,
          })
          acknowledged++
        }
      },
      { maxTransientRetries: 1 }
    )

    return { acknowledged, deleted }
  }

  /**
   * Processes incoming CANP (Cancel Request) and RETP (Return Registration) files from SFTP.
   */
  async processInboundEdiEvents(companyId: string): Promise<{
    processedCancels: number
    processedReturns: number
  }> {
    if (!this.config.syncOrders) {
      return { processedCancels: 0, processedReturns: 0 }
    }

    await ensureGalaxusTablesExist()

    const processedRows = await db
      .select({ fileName: galaxusProcessedEdiFiles.fileName })
      .from(galaxusProcessedEdiFiles)
      .where(
        and(
          eq(galaxusProcessedEdiFiles.integrationId, this.integration.id),
          eq(galaxusProcessedEdiFiles.direction, 'inbound'),
          eq(galaxusProcessedEdiFiles.status, 'processed')
        )
      )
    const alreadyProcessed = new Set(processedRows.map((r) => r.fileName))

    let processedCancels = 0
    let processedReturns = 0

    await this.transport.withSession(
      async (client) => {
        const entries = await this.transport.listFiles(
          this.config.ediInboundDir,
          (e) => /^(GCANP|GRETP)_.*\.xml$/i.test(e.name),
          client
        )

        for (const entry of entries) {
          if (alreadyProcessed.has(entry.name)) continue
          const remotePath = joinSftpPath(this.config.ediInboundDir, entry.name)

          if (/^GCANP_/i.test(entry.name)) {
            try {
              const xml = (await this.transport.downloadFile(remotePath, client)).toString('utf8')
              const canp = parseGalaxusCanpXml(xml)

              const order = await db.query.orders.findFirst({
                where: and(
                  eq(orders.companyId, companyId),
                  eq(orders.marketplace, 'galaxus'),
                  eq(orders.marketplaceOrderId, canp.orderId)
                ),
                with: { items: true },
              })

              const isAlreadyShipped = Boolean(
                order && (order.status === 'shipped' || Boolean(order.trackingNumber))
              )
              const accepted = Boolean(order && !isAlreadyShipped)
              const comment = accepted
                ? undefined
                : getGalaxusLocalizedRejectionComment(canp.language, 'cancel')

              const canrXml = buildGalaxusCanrXml({
                orderId: canp.orderId,
                items: canp.items.map((item) => ({
                  productId: item.productId,
                  quantity: item.quantity,
                  accepted,
                  responseComment: comment,
                })),
              })

              const docNo = order?.deliveryNoteNumber || canp.orderId
              const canrFilename = buildGalaxusEdiFilename({
                type: 'CANR',
                supplierId: this.getSupplierIdForFiles(),
                orderId: canp.orderId,
                documentNo: docNo,
              })

              await this.transport.uploadFileAtomic(this.config.ediOutboundDir, canrFilename, canrXml, {
                overwrite: false,
                existingClient: client,
              })

              await this.recordProcessedFile({
                companyId,
                fileName: canrFilename,
                messageType: 'CANR',
                direction: 'outbound',
                marketplaceOrderId: canp.orderId,
                status: 'processed',
              })

              if (order) {
                const totalOrderedQty = (order.items || []).reduce(
                  (sum, it) => sum + (Number(it.quantity) || 0),
                  0
                )
                const totalCancelledQty = canp.items.reduce((sum, it) => sum + it.quantity, 0)
                const isFullCancel = accepted && totalCancelledQty >= totalOrderedQty

                const existingNote = order.notes ? `${order.notes} | ` : ''
                const statusNote = accepted
                  ? `[Galaxus CANP Stornierungsanfrage akzeptiert (${totalCancelledQty} Stk.)]`
                  : `[Galaxus CANP Stornierungsanfrage abgelehnt: ${comment}]`

                await db
                  .update(orders)
                  .set({
                    ...(isFullCancel ? { status: 'cancelled' } : {}),
                    notes: `${existingNote}${statusNote}`,
                    updatedAt: new Date(),
                  })
                  .where(eq(orders.id, order.id))
              }

              let wasDeleted = false
              if (this.config.deleteProcessedEdi) {
                await this.transport.deleteFile(remotePath, client)
                wasDeleted = true
              }

              await this.recordProcessedFile({
                companyId,
                fileName: entry.name,
                messageType: 'CANP',
                direction: 'inbound',
                marketplaceOrderId: canp.orderId,
                status: 'processed',
                deletedFromSftp: wasDeleted,
              })
              processedCancels++
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              console.error(`[GalaxusAdapter] Failed to process CANP ${entry.name}:`, msg)
              await this.recordProcessedFile({
                companyId,
                fileName: entry.name,
                messageType: 'CANP',
                direction: 'inbound',
                status: 'error',
                errorMessage: msg,
              })
            }
          } else if (/^GRETP_/i.test(entry.name)) {
            try {
              const xml = (await this.transport.downloadFile(remotePath, client)).toString('utf8')
              const retp = parseGalaxusRetpXml(xml)

              const order = await db.query.orders.findFirst({
                where: and(
                  eq(orders.companyId, companyId),
                  eq(orders.marketplace, 'galaxus'),
                  eq(orders.marketplaceOrderId, retp.orderId)
                ),
              })

              const existingReturn = retp.returnRegistrationId
                ? await db.query.returnsLog.findFirst({
                    where: and(
                      eq(returnsLog.companyId, companyId),
                      eq(returnsLog.marketplace, 'galaxus'),
                      sql`${returnsLog.metadata}->>'returnRegistrationId' = ${retp.returnRegistrationId}`
                    ),
                  })
                : null

              if (!existingReturn) {
                const reasonSummary = retp.items
                  .map((i) => `${i.productId.supplierPid}: ${i.returnReasonLabel}`)
                  .join('; ')

                const [logEntry] = await db
                  .insert(returnsLog)
                  .values({
                    companyId,
                    orderId: order?.id || null,
                    orderNumber: retp.orderId,
                    customerName: order?.shippingName || order?.buyerName || 'Galaxus Kunde',
                    shippingAddress: order
                      ? `${order.shippingStreet || ''}, ${order.shippingZip || ''} ${order.shippingCity || ''}`.trim()
                      : undefined,
                    status: 'neu',
                    marketplace: 'galaxus',
                    metadata: {
                      returnRegistrationId: retp.returnRegistrationId,
                      shipmentId: retp.shipmentId,
                      trackingTracingUrl: retp.trackingTracingUrl,
                      language: retp.language,
                      retpPayload: retp,
                    },
                    notes: `Galaxus Retourenanmeldung ${retp.returnRegistrationId || ''}${reasonSummary ? ` (${reasonSummary})` : ''}`.trim(),
                  })
                  .returning({ id: returnsLog.id })

                if (retp.items.length > 0) {
                  await db.insert(returnedItems).values(
                    retp.items.map((item) => ({
                      returnLogId: logEntry.id,
                      skuOrProductName:
                        item.productId.supplierPid ||
                        item.productId.internationalPid ||
                        item.productId.buyerPid ||
                        'UNKNOWN',
                      quantity: Math.max(1, Math.round(item.quantity)),
                      condition: 'new',
                      notes: `Galaxus Rücksendegrund ${item.returnReasonCode}: ${item.returnReasonLabel}`,
                    }))
                  )
                }
              }

              let wasDeleted = false
              if (this.config.deleteProcessedEdi) {
                await this.transport.deleteFile(remotePath, client)
                wasDeleted = true
              }

              await this.recordProcessedFile({
                companyId,
                fileName: entry.name,
                messageType: 'RETP',
                direction: 'inbound',
                marketplaceOrderId: retp.orderId,
                status: 'processed',
                deletedFromSftp: wasDeleted,
              })
              processedReturns++
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              console.error(`[GalaxusAdapter] Failed to process RETP ${entry.name}:`, msg)
              await this.recordProcessedFile({
                companyId,
                fileName: entry.name,
                messageType: 'RETP',
                direction: 'inbound',
                status: 'error',
                errorMessage: msg,
              })
            }
          }
        }
      },
      { maxTransientRetries: 1 }
    )

    await this.updateIntegrationGalaxusMeta({
      lastEdiSync: {
        timestamp: Date.now(),
        status: 'success',
        processedCancels,
        processedReturns,
      },
    })

    return { processedCancels, processedReturns }
  }

  /**
   * Sends DELR (DISPATCHNOTIFICATION) XML via SFTP with carrier & tracking number.
   */
  async confirmShipment(
    marketplaceOrderId: string,
    trackingNumber: string,
    carrier: string,
    _returnTrackingNumber?: string,
    rawOrderPayload?: unknown
  ): Promise<void> {
    const dbOrder = await db.query.orders.findFirst({
      where: and(
        eq(orders.companyId, this.integration.companyId),
        eq(orders.marketplace, 'galaxus'),
        eq(orders.marketplaceOrderId, marketplaceOrderId)
      ),
      with: { items: true },
    })

    const effectiveRaw = rawOrderPayload ?? dbOrder?.rawPayload
    const raw = effectiveRaw && typeof effectiveRaw === 'object' ? (effectiveRaw as Record<string, unknown>) : {}
    const deliveryParty: GalaxusXmlParty | undefined = (raw.deliveryParty as GalaxusXmlParty | undefined) ||
      (dbOrder
        ? {
            role: 'delivery',
            name: dbOrder.shippingCompany || dbOrder.shippingName || undefined,
            contactName: dbOrder.shippingName || undefined,
            street: dbOrder.shippingStreet || undefined,
            zip: dbOrder.shippingZip || undefined,
            city: dbOrder.shippingCity || undefined,
            countryCoded: dbOrder.shippingCountry || 'DE',
          }
        : undefined)

    const rawItems: GalaxusRawOrderItem[] = Array.isArray(raw.items) ? (raw.items as GalaxusRawOrderItem[]) : []
    const items =
      rawItems.length > 0
        ? rawItems.map((it) => ({
            productId: it.productId?.supplierPid
              ? {
                  supplierPid: it.productId.supplierPid,
                  internationalPid: it.productId.internationalPid,
                  buyerPid: it.productId.buyerPid,
                  descriptionShort: it.productId.descriptionShort,
                }
              : { supplierPid: it.sku || 'UNKNOWN' },
            quantity: Number(it.quantity) || 1,
            orderId: marketplaceOrderId,
          }))
        : (dbOrder?.items || [])
            .filter((i) => !['SHIPPING', 'DISCOUNT', 'GIFTWRAP'].includes((i.sku || '').toUpperCase()))
            .map((i) => ({
              productId: {
                supplierPid: i.sku || 'UNKNOWN',
                internationalPid: undefined,
                buyerPid: i.asin || undefined,
              },
              quantity: Number(i.quantity) || 1,
              orderId: marketplaceOrderId,
            }))

    if (items.length === 0) {
      throw new Error(`Galaxus DELR für Bestellung ${marketplaceOrderId} nicht möglich: Keine Artikelpositionen gefunden.`)
    }

    const docNo = dbOrder?.deliveryNoteNumber || marketplaceOrderId
    const delrXml = buildGalaxusDelrXml({
      dispatchNotificationId: docNo,
      orderId: marketplaceOrderId,
      trackingNumber,
      carrier,
      deliveryParty,
      items,
    })

    const delrFilename = buildGalaxusEdiFilename({
      type: 'DELR',
      supplierId: this.getSupplierIdForFiles(),
      orderId: marketplaceOrderId,
      documentNo: docNo,
    })

    await this.transport.uploadFileAtomic(this.config.ediOutboundDir, delrFilename, delrXml, {
      overwrite: false,
    })

    await this.recordProcessedFile({
      companyId: this.integration.companyId,
      fileName: delrFilename,
      messageType: 'DELR',
      direction: 'outbound',
      marketplaceOrderId,
      status: 'processed',
    })
  }

  /**
   * Sends EOLN (SUPPLIERCANCELNOTIFICATION) XML when supplier cancels an order / item.
   */
  async cancelOrder(
    marketplaceOrderId: string,
    rawOrderPayload?: unknown,
    items?: { sku?: string | null; quantity?: number | string }[]
  ): Promise<{ success: boolean; message?: string }> {
    const raw =
      rawOrderPayload && typeof rawOrderPayload === 'object' ? (rawOrderPayload as Record<string, unknown>) : {}
    const rawItems: GalaxusRawOrderItem[] = Array.isArray(raw.items) ? (raw.items as GalaxusRawOrderItem[]) : []

    const cancelItems =
      items && items.length > 0
        ? items.map((it) => ({
            productId: resolveProductIdFromRawPayload(rawOrderPayload, it.sku),
            quantity: Number(it.quantity) || 1,
          }))
        : rawItems.map((it) => ({
            productId: it.productId?.supplierPid
              ? {
                  supplierPid: it.productId.supplierPid,
                  internationalPid: it.productId.internationalPid,
                  buyerPid: it.productId.buyerPid,
                  descriptionShort: it.productId.descriptionShort,
                }
              : { supplierPid: it.sku || 'UNKNOWN' },
            quantity: Number(it.quantity) || 1,
          }))

    if (cancelItems.length === 0) {
      return { success: false, message: 'Keine Positionen für Galaxus EOLN Stornierung vorhanden.' }
    }

    const eolnXml = buildGalaxusEolnXml({
      orderId: marketplaceOrderId,
      items: cancelItems,
    })

    const eolnFilename = buildGalaxusEdiFilename({
      type: 'EOLN',
      supplierId: this.getSupplierIdForFiles(),
      orderId: marketplaceOrderId,
      documentNo: marketplaceOrderId,
    })

    await this.transport.uploadFileAtomic(this.config.ediOutboundDir, eolnFilename, eolnXml, {
      overwrite: false,
    })

    await this.recordProcessedFile({
      companyId: this.integration.companyId,
      fileName: eolnFilename,
      messageType: 'EOLN',
      direction: 'outbound',
      marketplaceOrderId,
      status: 'processed',
    })

    return {
      success: true,
      message: `Galaxus EOLN Stornomeldung (${eolnFilename}) übermittelt.`,
    }
  }

  /**
   * Sends SURN (SUPPLIERRETURNNOTIFICATION) XML to confirm or reject a customer return.
   */
  async sendSupplierReturnNotification(params: {
    marketplaceOrderId: string
    items: { sku: string; quantity: number; returnReasonCode?: number }[]
    rawOrderPayload?: unknown
    accepted: boolean
    responseComment?: string
    language?: string
  }): Promise<{ fileName: string }> {
    let accepted = params.accepted
    // Galaxus Rule: RETURNREASON 8 (Widerruf) darf nicht abgelehnt werden!
    const hasWiderruf = params.items.some((i) => i.returnReasonCode === 8)
    if (!accepted && hasWiderruf) {
      accepted = true
    }

    const comment = !accepted
      ? params.responseComment || getGalaxusLocalizedRejectionComment(params.language, 'return')
      : params.responseComment

    const surnXml = buildGalaxusSurnXml({
      orderId: params.marketplaceOrderId,
      items: params.items.map((it) => ({
        productId: resolveProductIdFromRawPayload(params.rawOrderPayload, it.sku),
        quantity: it.quantity,
        accepted,
        responseComment: comment,
      })),
    })

    const surnFilename = buildGalaxusEdiFilename({
      type: 'SURN',
      supplierId: this.getSupplierIdForFiles(),
      orderId: params.marketplaceOrderId,
      documentNo: params.marketplaceOrderId,
    })

    await this.transport.uploadFileAtomic(this.config.ediOutboundDir, surnFilename, surnXml, {
      overwrite: false,
    })

    await this.recordProcessedFile({
      companyId: this.integration.companyId,
      fileName: surnFilename,
      messageType: 'SURN',
      direction: 'outbound',
      marketplaceOrderId: params.marketplaceOrderId,
      status: 'processed',
    })

    return { fileName: surnFilename }
  }

  async refundOrder(
    marketplaceOrderId: string,
    refundItems: { sku: string; quantity: number; title?: string }[],
    rawOrderPayload?: unknown
  ): Promise<boolean> {
    await this.sendSupplierReturnNotification({
      marketplaceOrderId,
      items: refundItems,
      rawOrderPayload,
      accepted: true,
    })
    return true
  }

  /**
   * Optional EXPINV export invoice PDF upload (<OrderId>_<InvoiceNoPartner>.pdf).
   * Only relevant for cross-border CH export shipments.
   */
  async uploadInvoice(
    marketplaceOrderId: string,
    pdfBuffer: Buffer,
    fileName: string
  ): Promise<boolean> {
    const dbOrder = await db.query.orders.findFirst({
      where: and(
        eq(orders.companyId, this.integration.companyId),
        eq(orders.marketplace, 'galaxus'),
        eq(orders.marketplaceOrderId, marketplaceOrderId)
      ),
      columns: { shippingCountry: true },
    })

    const country = (dbOrder?.shippingCountry || 'DE').toUpperCase()
    if (country !== 'CH' && country !== 'LI') {
      // Domestic / EU shipments do not require EXPINV PDFs on Galaxus
      return false
    }

    const invoiceNo = fileName.replace(/\.pdf$/i, '')
    const expinvFilename = buildGalaxusExportInvoiceFilename(marketplaceOrderId, invoiceNo)
    await this.transport.uploadFileAtomic(this.config.ediOutboundDir, expinvFilename, pdfBuffer, {
      overwrite: false,
    })
    await this.recordProcessedFile({
      companyId: this.integration.companyId,
      fileName: expinvFilename,
      messageType: 'EXPINV',
      direction: 'outbound',
      marketplaceOrderId,
      status: 'processed',
    })
    return true
  }

  /**
   * Reads existing StockPricingData_[ProviderName].csv from SFTP if present (for optional product import).
   */
  async fetchProducts(): Promise<MarketplaceProduct[]> {
    const providerName = this.config.providerName || this.config.supplierId
    if (!providerName) return []

    const fileName = buildGalaxusFeedFilename('StockPricingData', providerName)
    const remotePath = joinSftpPath(this.config.productFeedDir, fileName)

    return await this.transport.withSession(
      async (client) => {
        const exists = await client.exists(remotePath)
        if (!exists) return []
        const csvStr = (await this.transport.downloadFile(remotePath, client)).toString('utf8')
        const parsed = Papa.parse<Record<string, string>>(csvStr, {
          header: true,
          delimiter: ';',
          skipEmptyLines: true,
        })
        return parsed.data
          .filter((row) => Boolean(row.ProviderKey?.trim()))
          .map((row) => {
            const sku = row.ProviderKey.trim()
            const netPrice = parseFloat(row.PriceExclVat_EUR || row.PriceExclVat_CHF || '0') || 0
            const vatPct = parseFloat(row.VatRatePercentage || String(this.config.vatRate)) || 0
            const grossPrice = Number((netPrice * (1 + vatPct / 100)).toFixed(2))
            const stock = parseInt(row.QuantityOnStock || '0', 10) || 0
            return {
              marketplaceProductId: sku,
              sku,
              title: sku,
              price: grossPrice,
              stock,
              rawPayload: row,
            }
          })
      },
      { maxTransientRetries: 1 }
    )
  }

  /**
   * Uploads Stage 1 StockPricingData_[ProviderName].csv when listings change.
   */
  async updateListings(
    companyId: string,
    updates: {
      sku: string
      marketplaceProductId?: string
      stock?: number
      price?: number
      reducedPrice?: number
      fallbackPrice?: number
      msrp?: number
    }[]
  ): Promise<{ uploaded: boolean; rowCount: number; fileName?: string; warnings?: string[] }> {
    if (!this.config.syncStockPrice) {
      return { uploaded: false, rowCount: 0 }
    }

    const overrideMap = new Map<
      string,
      { stock?: number; price?: number; reducedPrice?: number; msrp?: number }
    >()
    for (const u of updates) {
      overrideMap.set(u.sku, {
        stock: u.stock,
        price: u.price,
        reducedPrice: u.reducedPrice,
        msrp: u.msrp,
      })
    }

    const feeds = await generateGalaxusFeedsForIntegration(companyId, this.integration, {
      overrideUpdatesBySku: overrideMap,
    })

    if (feeds.stockPricingCsv.rowCount === 0) {
      return { uploaded: false, rowCount: 0, warnings: feeds.warnings }
    }

    await this.transport.uploadFileAtomic(
      this.config.productFeedDir,
      feeds.stockPricingCsv.fileName,
      feeds.stockPricingCsv.content,
      { overwrite: true }
    )

    await this.updateIntegrationGalaxusMeta({
      lastFeedSync: {
        ...(this.config.lastFeedSync || {}),
        timestamp: Date.now(),
        status: 'success',
        stockPricingCount: feeds.stockPricingCsv.rowCount,
      },
    })

    return {
      uploaded: true,
      rowCount: feeds.stockPricingCsv.rowCount,
      fileName: feeds.stockPricingCsv.fileName,
      warnings: feeds.warnings,
    }
  }

  /**
   * Uploads Stage 2 CSV feeds (ProductData, MediaData, SpecificationData, optional AccessoryData).
   */
  async syncProductDataFeeds(companyId: string): Promise<{
    uploadedFiles: string[]
    itemsCount: number
    warnings: string[]
  }> {
    if (!this.config.syncProductData) {
      return { uploadedFiles: [], itemsCount: 0, warnings: [] }
    }

    const feeds = await generateGalaxusFeedsForIntegration(companyId, this.integration)
    if (feeds.itemsCount === 0) {
      return { uploadedFiles: [], itemsCount: 0, warnings: feeds.warnings }
    }

    const filesToUpload: { fileName: string; content: string }[] = [
      feeds.productDataCsv,
      ...(feeds.mediaDataCsv.rowCount > 0 ? [feeds.mediaDataCsv] : []),
      ...(feeds.specificationDataCsv.rowCount > 0 ? [feeds.specificationDataCsv] : []),
      ...(feeds.accessoryDataCsv && feeds.accessoryDataCsv.rowCount > 0 ? [feeds.accessoryDataCsv] : []),
    ]

    await this.transport.withSession(
      async (client) => {
        for (const f of filesToUpload) {
          await this.transport.uploadFileAtomic(this.config.productFeedDir, f.fileName, f.content, {
            overwrite: true,
            existingClient: client,
          })
        }
      },
      { maxTransientRetries: 1 }
    )

    await this.updateIntegrationGalaxusMeta({
      lastFeedSync: {
        ...(this.config.lastFeedSync || {}),
        timestamp: Date.now(),
        status: 'success',
        productDataCount: feeds.productDataCsv.rowCount,
        mediaDataCount: feeds.mediaDataCsv.rowCount,
        specificationDataCount: feeds.specificationDataCsv.rowCount,
        accessoryDataCount: feeds.accessoryDataCsv?.rowCount || 0,
      },
    })

    return {
      uploadedFiles: filesToUpload.map((f) => f.fileName),
      itemsCount: feeds.itemsCount,
      warnings: feeds.warnings,
    }
  }
}
