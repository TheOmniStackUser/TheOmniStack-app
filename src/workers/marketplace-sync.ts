// ============================================================================
// BULLMQ WORKER — Marketplace Sync Engine
// Processes jobs enqueued by the sync API route.
// This file is meant to run as a separate Node.js process (or serverless worker).
// ============================================================================

import { Worker, Queue, type Job } from 'bullmq'
import { sendSyncNotificationEmail } from '@/lib/email'
import IORedis from 'ioredis'
import { db } from '@/db/client'
import { orders, orderItems } from '@/db/schema/orders'
import { customers } from '@/db/schema/customers'
import { companies } from '@/db/schema/companies'
import { vatSettings } from '@/db/schema/vat-settings'
import { auditLog } from '@/lib/audit'
import { eq, and, desc, isNull, inArray, gte, sql, notInArray, or, ne, ilike } from 'drizzle-orm'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { invoices, invoiceItems, invoiceLogs } from '@/db/schema/invoices'
import { returnsLog, returnedItems } from '@/db/schema/returns'
import { products, productMappings } from '@/db/schema/products'
import { pushUpdatesToMarketplaces } from '@/workers/product-sync'
import { buildInvoiceKey, buildDeliveryNoteKey, documentExists, uploadDocument } from '@/lib/storage'
import { OttoAdapter } from '@/adapters/marketplace/otto'
import { MiraklAdapter } from '@/adapters/marketplace/mirakl'
import { AmazonAdapter } from '@/adapters/marketplace/amazon'
import { AboutYouAdapter } from '@/adapters/marketplace/aboutyou'
import { ShopifyAdapter } from '@/adapters/marketplace/shopify'
import { KauflandAdapter } from '@/adapters/marketplace/kaufland'
import { EbayAdapter } from '@/adapters/marketplace/ebay'
import { WooCommerceAdapter } from '@/adapters/marketplace/woocommerce'
import { ShopwareAdapter } from '@/adapters/marketplace/shopware'
import { EtsyAdapter } from '@/adapters/marketplace/etsy'
import { GalaxusAdapter } from '@/adapters/marketplace/galaxus'
import { LoomAdapter } from '@/adapters/marketplace/loom'
import { formatLoomDisplayName, getLoomOrderMarketplaceKey, isLoomMarketplace, isValidLoomBaseUrl } from '@/lib/loom-config'
import type { NormalizedOrder, MarketplaceAdapter } from '@/adapters/marketplace/base'
import { createInvoiceForOrder, formatDocumentNumber, getDefaultSettings, extractPaymentInfo } from '@/lib/invoice-service'
import { calculateGrossAnchoredTotals } from '@/lib/invoice-totals'
import { isAmazonSwitzerlandOrder, getOrderNoInvoiceReason } from '@/lib/orders'
import { SQL_ORDER_IS_BILLABLE } from '@/lib/order-filters'
import { formatMarketplaceName } from '@/lib/marketplaces'
import { get2LetterCountryCode } from '@/lib/countries'
import { normalizePostalCode } from '@/lib/postal-codes'

// ─── Queue Name Constants ─────────────────────────────────────────────────────
export const QUEUE_MARKETPLACE_SYNC = process.env.NODE_ENV === 'production' ? 'marketplace-sync' : 'marketplace-sync-dev'

export type MarketplaceSyncJobData = {
  companyId: string
  marketplace?: NormalizedOrder['marketplace'] | null
  triggeredByUserId?: string | null
  fromDate?: string
  toDate?: string
  integrationId?: string | null
  isInvoiceSync?: boolean
  orderId?: string
  syncGroupId?: string
  marketplaceDisplayName?: string
  isWebhook?: boolean
}

// ─── Lazy Redis Connection & Queue Initialization ─────────────────────────────
let _redisConnection: IORedis | null = null
export function getRedisConnection(): IORedis {
  if (!_redisConnection) {
    _redisConnection = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: null, // Required by BullMQ
    })
    _redisConnection.on('error', (err) => {
      console.error('[Redis Error in marketplace-sync]', err)
    })
  }
  return _redisConnection
}

let _queue: Queue | null = null
export const marketplaceSyncQueue = new Proxy({} as Queue<MarketplaceSyncJobData>, {
  get(target, prop, receiver) {
    if (!_queue) {
      _queue = new Queue<MarketplaceSyncJobData>(
        QUEUE_MARKETPLACE_SYNC,
        { 
          connection: getRedisConnection(),
          defaultJobOptions: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
          },
        }
      )
    }
    const val = Reflect.get(_queue, prop)
    if (typeof val === 'function') {
      return val.bind(_queue)
    }
    return val
  }
})

// ─── Unified Email Reporting Logic ───────────────────────────────────────────────
async function reportChildResult(
  companyId: string,
  companyName: string,
  syncNotificationEmail: string,
  syncGroupId: string,
  result: { marketplace: string; success: boolean; count?: number; newCount?: number; laterCount?: number; error?: string }
) {
  // Only process daily scheduled sync groups
  if (!syncGroupId || !syncGroupId.startsWith('daily-')) return

  const redis = getRedisConnection()
  const groupKey = `sync-group:${companyId}:${syncGroupId}`
  
  // Check if we already sent the combined email for this group to prevent duplicates
  const alreadySent = await redis.get(`${groupKey}:sent`)
  if (alreadySent) return

  // Fetch existing to aggregate if delayed sync adds to the same marketplace
  const existingStr = await redis.hget(`${groupKey}:results`, result.marketplace)
  if (existingStr) {
    const existing = JSON.parse(existingStr)
    result.count = result.count !== undefined ? result.count : existing.count
    result.newCount = (existing.newCount || 0) + (result.newCount || 0)
    result.laterCount = result.laterCount !== undefined ? result.laterCount : existing.laterCount
    // If one succeeds and the other fails, keep the failure error message
    result.success = existing.success && result.success
    result.error = existing.error || result.error
  }
  
  // Store this child's aggregated result
  await redis.hset(`${groupKey}:results`, result.marketplace, JSON.stringify(result))
  
  // Increment completed count
  const doneCount = await redis.incr(`${groupKey}:done`)
  const totalStr = await redis.get(`${groupKey}:total`)
  const total = totalStr ? parseInt(totalStr, 10) : 0
  
  if (total > 0 && doneCount >= total) {
    // All jobs are done! Fetch all results
    const resultsMap = await redis.hgetall(`${groupKey}:results`)
    const resultsArray = Object.values(resultsMap).map(v => JSON.parse(v))
    
    // Mark as sent to prevent any delayed or retried jobs from triggering a second email
    await redis.set(`${groupKey}:sent`, '1', 'EX', 86400)
    
    // Send unified email
    await sendSyncNotificationEmail({
      toEmail: syncNotificationEmail,
      companyName,
      results: resultsArray
    })
    
    // We don't delete the keys anymore, they have a 24h expiration on the total key. 
    // We can explicitly set expiration on them to be clean.
    await redis.expire(`${groupKey}:done`, 86400)
    await redis.expire(`${groupKey}:results`, 86400)
  }
}

// ─── Worker ───────────────────────────────────────────────────────────────────
export function createMarketplaceSyncWorker() {
  return new Worker<MarketplaceSyncJobData>(
    QUEUE_MARKETPLACE_SYNC,
    async (job: Job<MarketplaceSyncJobData>) => {
      const { companyId, marketplace, triggeredByUserId } = job.data

      if (job.name === 'daily-marketplace-sync') {
        // Fetch company config
        const [company] = await db
          .select({
            name: companies.name,
            fetchOrdersDaily: companies.fetchOrdersDaily,
            fetchOrdersMarketplaces: companies.fetchOrdersMarketplaces,
            syncNotificationEmail: companies.syncNotificationEmail,
          })
          .from(companies)
          .where(eq(companies.id, companyId))
          .limit(1)

        if (!company || !company.fetchOrdersDaily || !company.fetchOrdersMarketplaces || company.fetchOrdersMarketplaces.length === 0) {
          return { success: true, message: 'Daily sync is disabled or no marketplaces configured.' }
        }

        // Fetch all active integrations for this company
        const allActiveIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(
            and(
              eq(marketplaceIntegrations.companyId, companyId),
              eq(marketplaceIntegrations.isActive, true)
            )
          )

        // Filter to only those selected in the daily sync settings (and never auto-pull Loom if its order sync toggle is OFF)
        const toSync = allActiveIntegrations.filter(integration => {
          if (!company.fetchOrdersMarketplaces.includes(integration.id)) return false
          if (integration.type === 'loom') {
            const loomMeta = ((integration.metadata as any)?.loom || {}) as Record<string, any>
            return Boolean(loomMeta.syncOrders && integration.apiKey && isValidLoomBaseUrl(loomMeta.baseUrl || integration.environment))
          }
          return true
        })

        if (company.syncNotificationEmail) {
          const syncGroupId = `daily-${Date.now()}`
          const redis = getRedisConnection()
          const groupKey = `sync-group:${companyId}:${syncGroupId}`
          await redis.set(`${groupKey}:total`, toSync.length, 'EX', 86400) // 24h expire

          const getMarketplaceDisplayName = (integ: any) => formatMarketplaceName(integ, toSync)

          for (const integration of toSync) {
            await marketplaceSyncQueue.add(
              `sync-${integration.type}`,
              {
                companyId,
                marketplace: integration.type as any,
                triggeredByUserId: null,
                integrationId: integration.id,
                syncGroupId,
                marketplaceDisplayName: getMarketplaceDisplayName(integration),
              },
              {
                jobId: `sync-${integration.type}-${integration.id}-${companyId}-${Date.now()}`
              }
            )
          }
        } else {
          const getMarketplaceDisplayName = (integ: any) => formatMarketplaceName(integ, toSync)

          for (const integration of toSync) {
            await marketplaceSyncQueue.add(
              `sync-${integration.type}`,
              {
                companyId,
                marketplace: integration.type as any,
                triggeredByUserId: null,
                integrationId: integration.id,
                marketplaceDisplayName: getMarketplaceDisplayName(integration),
              },
              {
                jobId: `sync-${integration.type}-${integration.id}-${companyId}-${Date.now()}`
              }
            )
          }
        }

        return { success: true, message: `Dispatched daily sync for ${toSync.length} marketplaces.` }
      }

      if (job.name === 'hourly-invoice-sync') {
        // Fetch all active integrations that have autoInvoice or downloadInvoice enabled
        const allActiveIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(eq(marketplaceIntegrations.isActive, true))

        const toSync = allActiveIntegrations.filter(integration => {
          const downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
          const autoInvoice = integration.autoInvoice
          return downloadInvoice || autoInvoice
        })

        for (const integration of toSync) {
          await marketplaceSyncQueue.add(
            `sync-invoices-${integration.type}`,
            {
              companyId: integration.companyId,
              marketplace: integration.type as any,
              triggeredByUserId: null,
              integrationId: integration.id,
              isInvoiceSync: true,
            },
            {
              jobId: `sync-invoices-${integration.type}-${integration.id}-${integration.companyId}-${Date.now()}`
            }
          )
        }

        return { success: true, message: `Dispatched hourly invoice sync for ${toSync.length} marketplaces.` }
      }

      if (job.name === 'auto-questions-sync') {
        const { syncAllCompaniesQuestions } = await import('@/lib/sync-questions')
        const result = await syncAllCompaniesQuestions()
        return { success: true, message: `Auto-synced ${result.totalSynced} questions across ${result.companiesProcessed} companies.` }
      }

      if (job.name === 'galaxus-stock-pricing-sync') {
        const galaxusIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(and(eq(marketplaceIntegrations.type, 'galaxus'), eq(marketplaceIntegrations.isActive, true)))

        let synced = 0
        for (const integ of galaxusIntegrations) {
          const gMeta = ((integ.metadata as any)?.galaxus || {}) as Record<string, any>
          if (gMeta.syncStockPrice === false) continue
          const adapter = getAdapterForIntegration(integ) as GalaxusAdapter | null
          if (adapter) {
            await adapter.updateListings(integ.companyId, []).catch((err) => {
              console.error(`[Galaxus StockPricing Sync] Failed for ${integ.companyId}:`, err)
            })
            synced++
          }
        }
        return { success: true, message: `Synced Stage 1 StockPricingData for ${synced} Galaxus integrations.` }
      }

      if (job.name === 'galaxus-product-data-sync') {
        const galaxusIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(and(eq(marketplaceIntegrations.type, 'galaxus'), eq(marketplaceIntegrations.isActive, true)))

        let synced = 0
        for (const integ of galaxusIntegrations) {
          const gMeta = ((integ.metadata as any)?.galaxus || {}) as Record<string, any>
          if (gMeta.syncProductData === false) continue
          const adapter = getAdapterForIntegration(integ) as GalaxusAdapter | null
          if (adapter) {
            await adapter.syncProductDataFeeds(integ.companyId).catch((err) => {
              console.error(`[Galaxus ProductData Sync] Failed for ${integ.companyId}:`, err)
            })
            synced++
          }
        }
        return { success: true, message: `Synced Stage 2 ProductData feeds for ${synced} Galaxus integrations.` }
      }

      if (job.name === 'galaxus-edi-orders-sync') {
        const galaxusIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(and(eq(marketplaceIntegrations.type, 'galaxus'), eq(marketplaceIntegrations.isActive, true)))

        let dispatched = 0
        for (const integ of galaxusIntegrations) {
          const gMeta = ((integ.metadata as any)?.galaxus || {}) as Record<string, any>
          if (gMeta.syncOrders === false) continue
          await marketplaceSyncQueue.add(
            'sync-galaxus',
            {
              companyId: integ.companyId,
              marketplace: 'galaxus' as any,
              triggeredByUserId: null,
              integrationId: integ.id,
              marketplaceDisplayName: 'Galaxus (DE)',
            },
            {
              jobId: `sync-galaxus-${integ.id}-${integ.companyId}-${Date.now()}`,
              removeOnComplete: true,
            }
          )
          dispatched++
        }
        return { success: true, message: `Dispatched EDI order sync for ${dispatched} Galaxus integrations.` }
      }

      if (job.name === 'loom-orders-poll') {
        const loomIntegrations = await db
          .select()
          .from(marketplaceIntegrations)
          .where(and(eq(marketplaceIntegrations.type, 'loom'), eq(marketplaceIntegrations.isActive, true)))

        let dispatched = 0
        for (const integ of loomIntegrations) {
          const loomMeta = ((integ.metadata as any)?.loom || {}) as Record<string, any>
          if (!loomMeta.syncOrders) continue
          const baseUrl = String(loomMeta.baseUrl || integ.environment || '').trim()
          if (!integ.apiKey || !isValidLoomBaseUrl(baseUrl)) continue

          await marketplaceSyncQueue.add(
            'sync-loom',
            {
              companyId: integ.companyId,
              marketplace: 'loom' as any,
              triggeredByUserId: null,
              integrationId: integ.id,
              marketplaceDisplayName: formatLoomDisplayName(integ),
            },
            {
              jobId: `loom-poll-${integ.id}`,
              removeOnComplete: true,
              removeOnFail: true,
            }
          )
          dispatched++
        }
        return { success: true, message: `Dispatched Loom order poll for ${dispatched} shop(s).` }
      }

      const isInvoiceSync = job.name.includes('-invoices-') || (job.data as any).isInvoiceSync === true

      if (!isInvoiceSync) {
        await auditLog({
          companyId,
          userId: triggeredByUserId ?? null,
          action: 'sync_start',
          entityType: 'marketplace_sync',
          entityId: marketplace || 'unknown',
          nextState: { marketplace, startedAt: new Date().toISOString() },
        })
      }

      // Fetch company notification settings
      const [companySettings] = await db
        .select({
          name: companies.name,
          syncNotificationEmail: companies.syncNotificationEmail,
        })
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1)

      try {
        // Fetch credentials from the database
        let integration = null
        if (job.data.integrationId) {
          const [found] = await db
            .select()
            .from(marketplaceIntegrations)
            .where(
              and(
                eq(marketplaceIntegrations.companyId, companyId),
                eq(marketplaceIntegrations.id, job.data.integrationId),
                eq(marketplaceIntegrations.isActive, true)
              )
            )
            .limit(1)
          integration = found
        } else {
          // Try exact match first
          const [found] = await db
            .select()
            .from(marketplaceIntegrations)
            .where(
              and(
                eq(marketplaceIntegrations.companyId, companyId),
                eq(marketplaceIntegrations.type, marketplace as any),
                eq(marketplaceIntegrations.isActive, true)
              )
            )
            .limit(1)
          integration = found

          // If not found, try custom Mirakl integrations matching customName
          if (!integration && marketplace) {
            const customIntegrations = await db
              .select()
              .from(marketplaceIntegrations)
              .where(
                and(
                  eq(marketplaceIntegrations.companyId, companyId),
                  eq(marketplaceIntegrations.type, 'mirakl_custom'),
                  eq(marketplaceIntegrations.isActive, true)
                )
              )
            integration = customIntegrations.find(i => 
              ((i.metadata as any)?.customName || '').toLowerCase() === marketplace.toLowerCase()
            ) || null
          }
        }

        if (!integration) {
          throw new Error(`No active integration found for ${marketplace}`)
        }

        let rawOrders: NormalizedOrder[] = []
        let newlyImportedCount = 0
        const adapter = getAdapterForIntegration(integration)

        if (!adapter) {
          throw new Error(`Adapter for ${marketplace} could not be initialized (missing config or credentials).`)
        }

        if (!isInvoiceSync) {
          if (marketplace === 'otto') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (
            marketplace === 'mirakl_decathlon' ||
            marketplace === 'mirakl_decathlon_eu' ||
            marketplace === 'mirakl_mediamarkt' ||
            marketplace === 'mirakl_custom'
          ) {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'amazon') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'shopify') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'aboutyou') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'kaufland') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'ebay') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'woocommerce') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'shopware') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else if (marketplace === 'etsy' || typeof (adapter as any).fetchUnshippedOrders === 'function') {
            rawOrders = await adapter.fetchUnshippedOrders(companyId, {
              fromDate: job.data.fromDate,
              toDate: job.data.toDate
            })
          } else {
            throw new Error(`Adapter for ${marketplace} is not fully implemented yet`)
          }


          if (rawOrders.length > 0) {
            const isManualSync = job.name.startsWith('manual-sync') || job.id?.startsWith('manual-sync') || job.data.syncGroupId?.startsWith('manual-')
            const result = await persistOrders(companyId, rawOrders, isManualSync, integration, adapter)
            newlyImportedCount = result.affected
          }

          if (integration.type === 'galaxus' && adapter instanceof GalaxusAdapter) {
            await adapter.acknowledgeImportedOrders(companyId)
          }

          if ((adapter as any).hasPendingAcceptances) {
            console.log(`[Worker] Adapter has pending acceptances. Enqueueing a delayed sync job in 10 mins for ${marketplace}`)
            
            if (job.data.syncGroupId) {
              const redis = getRedisConnection()
              const groupKey = `sync-group:${companyId}:${job.data.syncGroupId}`
              await redis.incr(`${groupKey}:total`)
            }

            await marketplaceSyncQueue.add(
              `delayed-sync-${integration.type}`,
              {
                companyId: companyId,
                marketplace: integration.type as any,
                triggeredByUserId,
                integrationId: integration.id,
                syncGroupId: job.data.syncGroupId,
                marketplaceDisplayName: job.data.marketplaceDisplayName,
              },
              {
                delay: 10 * 60 * 1000, // 10 minutes
                jobId: `delayed-sync-${integration.type}-${integration.id}-${Date.now()}`,
                removeOnComplete: true
              }
            )
          }
        }

        // Recovery: download invoices for shipped orders that are missing invoices
        await syncShippedOrdersInvoices(companyId, marketplace as any, integration.id, (job.data as any).orderId)

        // Also sync returns for Mirakl integrations
        if (integration.type.startsWith('mirakl_') || integration.type === 'mirakl_custom') {
          await syncMiraklReturns(companyId, integration, adapter as MiraklAdapter)
        }

        // Auto-download credit notes for Otto
        if (integration.type === 'otto') {
          await syncOttoCreditNotes(companyId, integration, adapter as OttoAdapter, (job.data as any).orderId)
        }

        // Process Galaxus inbound CANP (cancel requests) & RETP (return registrations)
        if (!isInvoiceSync && integration.type === 'galaxus' && adapter instanceof GalaxusAdapter) {
          await adapter.processInboundEdiEvents(companyId)
        }

        if (!isInvoiceSync) {
          await auditLog({
            companyId,
            userId: triggeredByUserId,
            action: 'sync_complete',
            entityType: 'marketplace_sync',
            entityId: marketplace,
            nextState: { marketplace, completedAt: new Date().toISOString(), ordersImported: rawOrders.length },
          })
          
          const isWebhook =
            job.name.includes('webhook') ||
            job.id?.includes('webhook') ||
            Boolean(job.data.isWebhook)

          const isDailyScheduledSync = Boolean(
            job.data.syncGroupId && job.data.syncGroupId.startsWith('daily-')
          )

          if (companySettings?.syncNotificationEmail && !isWebhook && isDailyScheduledSync) {
            const customName = (integration.metadata as any)?.customName
            const possibleKeys = Array.from(new Set([
              integration.type,
              integration.type.toLowerCase(),
              integration.type === 'loom' ? getLoomOrderMarketplaceKey(integration) : null,
              customName,
              customName?.toLowerCase(),
              marketplace,
              job.data.marketplaceDisplayName,
              job.data.marketplaceDisplayName?.toLowerCase()
            ].filter(Boolean))) as string[]

            const [openCountRow] = await db.select({ 
              openCount: sql<number>`count(*) filter (where ${orders.status} in ('pending', 'processing'))::int`,
              laterCount: sql<number>`count(*) filter (where ${orders.status} = 'later_shipment')::int`
            })
              .from(orders)
              .where(and(
                eq(orders.companyId, companyId),
                eq(orders.isArchived, false),
                ne(orders.status, 'draft'),
                inArray(orders.status, ['pending', 'processing', 'later_shipment']),
                inArray(orders.marketplace, possibleKeys)
              ))

            const openOrdersCount = openCountRow?.openCount ?? 0
            const laterOrdersCount = openCountRow?.laterCount ?? 0

            await reportChildResult(
              companyId, 
              companySettings.name, 
              companySettings.syncNotificationEmail, 
              job.data.syncGroupId!, 
              { 
                marketplace: job.data.marketplaceDisplayName || marketplace || 'Unbekannt', 
                success: true, 
                count: openOrdersCount, 
                newCount: newlyImportedCount,
                laterCount: laterOrdersCount
              }
            )
          }
        }
        
        return { success: true, ordersImported: rawOrders?.length || 0 }
      } catch (error) {
        if (!isInvoiceSync) {
          await auditLog({
            companyId,
            userId: triggeredByUserId,
            action: 'sync_error',
            entityType: 'marketplace_sync',
            entityId: marketplace,
            nextState: {
              marketplace,
              error: error instanceof Error ? error.message : String(error),
            },
          })
          
          const isWebhook =
            job.name.includes('webhook') ||
            job.id?.includes('webhook') ||
            Boolean(job.data.isWebhook)

          const isDailyScheduledSync = Boolean(
            job.data.syncGroupId && job.data.syncGroupId.startsWith('daily-')
          )

          // Only send failure email on the LAST attempt to avoid spamming during retries, and only for scheduled daily syncs
          if (companySettings?.syncNotificationEmail && job.attemptsMade >= (job.opts.attempts || 1) - 1 && !isWebhook && isDailyScheduledSync) {
            await reportChildResult(
              companyId, 
              companySettings.name, 
              companySettings.syncNotificationEmail, 
              job.data.syncGroupId!, 
              { marketplace: job.data.marketplaceDisplayName || marketplace || 'Unbekannt', success: false, error: error instanceof Error ? error.message : String(error) }
            )
          }
        }
        throw error // Re-throw so BullMQ marks the job as failed and retries
      }
    },
    {
      connection: getRedisConnection(),
      concurrency: 5,
    }
  )
}

export function getAdapterForIntegration(
  integration: typeof marketplaceIntegrations.$inferSelect
): MarketplaceAdapter | null {
  if (integration.type === 'otto') {
    if (!integration.clientId || !integration.clientSecret) return null
    return new OttoAdapter({
      clientId: integration.clientId,
      clientSecret: integration.clientSecret,
      environment: (integration.environment as 'sandbox' | 'production') || 'production',
      installationId: (integration.metadata as any)?.installationId,
      appId: (integration.metadata as any)?.appId,
      connectionType: (integration.metadata as any)?.connectionType || 'service_partner'
    })
  }
  if (
    integration.type === 'mirakl_decathlon' ||
    integration.type === 'mirakl_decathlon_eu' ||
    integration.type === 'mirakl_mediamarkt' ||
    integration.type === 'mirakl_custom'
  ) {
    if (!integration.clientId) return null
    const customName = integration.type === 'mirakl_custom'
      ? ((integration.metadata as any)?.customName || 'mirakl_custom')
      : integration.type
    return new MiraklAdapter({
      instance: customName.toLowerCase(),
      baseUrl: integration.environment!,
      clientId: integration.clientId,
      clientSecret: integration.clientSecret || '',
      apiKey: integration.apiKey || undefined,
      shopId: (integration.metadata as any)?.shopId || undefined
    })
  }
  if (integration.type === 'amazon') {
    if (!integration.sellerId || !integration.clientId || !integration.clientSecret || !integration.refreshToken) return null
    return new AmazonAdapter({
      sellerId: integration.sellerId,
      clientId: integration.clientId,
      clientSecret: integration.clientSecret,
      refreshToken: integration.refreshToken,
      importFba: (integration.metadata as any)?.importFba || false
    })
  }
  if (integration.type === 'shopify') {
    if (!integration.environment) return null
    return new ShopifyAdapter(integration)
  }
  if (integration.type === 'etsy') {
    if (!integration.clientId || !integration.clientSecret) return null
    return new EtsyAdapter(integration)
  }
  if (integration.type === 'aboutyou') {
    if (!integration.apiKey) return null
    return new AboutYouAdapter({
      apiKey: integration.apiKey,
      environment: (integration.environment as 'sandbox' | 'production') || 'production'
    })
  }
  if (integration.type === 'kaufland') {
    if (!integration.clientId || !integration.clientSecret) return null
    return new KauflandAdapter({
      clientId: integration.clientId,
      clientSecret: integration.clientSecret,
      environment: (integration.environment as 'sandbox' | 'production') || 'production'
    })
  }
  if (integration.type === 'ebay') {
    return new EbayAdapter()
  }
  if (integration.type === 'woocommerce') {
    if (!integration.environment || !integration.clientId || !integration.clientSecret) return null
    return new WooCommerceAdapter({
      shopUrl: integration.environment,
      consumerKey: integration.clientId,
      consumerSecret: integration.clientSecret,
    })
  }
  if (integration.type === 'shopware') {
    if (!integration.environment || !integration.clientId || !integration.clientSecret) return null
    return new ShopwareAdapter({
      shopUrl: integration.environment,
      clientId: integration.clientId,
      clientSecret: integration.clientSecret,
    })
  }
  if (integration.type === 'galaxus') {
    const hasKey = Boolean((integration.metadata as any)?.galaxus?.encryptedPrivateKey)
    if (!integration.clientId || (!integration.clientSecret && !hasKey)) return null
    return new GalaxusAdapter(integration)
  }
  if (integration.type === 'loom') {
    const loomMeta = ((integration.metadata as any)?.loom || {}) as Record<string, any>
    const baseUrl = String(loomMeta.baseUrl || integration.environment || '').trim()
    if (!integration.apiKey || !baseUrl) return null
    return new LoomAdapter(integration)
  }
  return null
}

export async function syncShippedOrdersInvoices(
  companyId: string,
  marketplace?: NormalizedOrder['marketplace'] | null,
  integrationId?: string | null,
  specificOrderId?: string
) {
  console.log(`[Worker] Starting syncShippedOrdersInvoices for company ${companyId}...`)
  try {
    let query: any = and(
      eq(marketplaceIntegrations.companyId, companyId),
      eq(marketplaceIntegrations.isActive, true)
    )

    if (integrationId) {
      query = and(query, eq(marketplaceIntegrations.id, integrationId))
    } else if (marketplace) {
      query = and(query, eq(marketplaceIntegrations.type, marketplace as any))
    }

    const activeIntegrations = await db.select().from(marketplaceIntegrations).where(query)

    for (const integration of activeIntegrations) {
      const downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
      const autoInvoice = integration.autoInvoice
      if (!downloadInvoice && !autoInvoice) {
        continue
      }

      const autoInvoiceEnabledAt = (integration.metadata as any)?.autoInvoiceEnabledAt
      const thresholdDate = autoInvoiceEnabledAt
        ? new Date(autoInvoiceEnabledAt)
        : new Date('2026-05-01T00:00:00Z') // Default threshold to May 1st to prevent invoicing very old orders
      const windowStartDate = new Date(Math.max(thresholdDate.getTime(), Date.now() - 14 * 24 * 60 * 60 * 1000))
      const orderMarketplaceName =
        integration.type === 'loom'
          ? getLoomOrderMarketplaceKey(integration)
          : integration.type === 'mirakl_custom'
          ? ((integration.metadata as any)?.customName || 'mirakl_custom').toLowerCase()
          : integration.type

      // For Mirakl integrations (e.g. Limango), reconcile recent uninvoiced pending/processing orders
      // whose state became SHIPPED/RECEIVED externally so they are picked up for auto-invoicing.
      if (integration.type.startsWith('mirakl_') || integration.type === 'mirakl_custom') {
        try {
          const pendingMiraklOrders = await db
            .select({ id: orders.id, marketplaceOrderId: orders.marketplaceOrderId })
            .from(orders)
            .where(
              and(
                eq(orders.companyId, companyId),
                eq(orders.marketplace, orderMarketplaceName),
                inArray(orders.status, ['pending', 'processing']),
                isNull(orders.invoiceId),
                eq(orders.isArchived, false),
                SQL_ORDER_IS_BILLABLE,
                gte(orders.createdAt, windowStartDate),
                specificOrderId ? eq(orders.id, specificOrderId) : undefined
              )
            )
            .limit(100)

          if (pendingMiraklOrders.length > 0) {
            const miraklAdapter = getAdapterForIntegration(integration)
            if (miraklAdapter && 'fetchOrderStates' in miraklAdapter && typeof (miraklAdapter as any).fetchOrderStates === 'function') {
              const states = await (miraklAdapter as any).fetchOrderStates(
                pendingMiraklOrders.map(o => o.marketplaceOrderId).filter(Boolean)
              )
              const nowShippedIds = pendingMiraklOrders
                .filter(o => {
                  const st = states.get(o.marketplaceOrderId)
                  return st === 'SHIPPED' || st === 'RECEIVED'
                })
                .map(o => o.id)

              if (nowShippedIds.length > 0) {
                await db
                  .update(orders)
                  .set({ status: 'shipped', updatedAt: new Date() })
                  .where(inArray(orders.id, nowShippedIds))
                console.log(`[Worker] Reconciled ${nowShippedIds.length} externally shipped ${orderMarketplaceName} order(s) to shipped.`)
              }
            }
          }
        } catch (miraklStateErr) {
          console.warn(`[Worker] Non-fatal Mirakl state reconciliation error for ${orderMarketplaceName}:`, miraklStateErr)
        }
      }

      console.log(`[Worker Debug] Querying candidateOrders for company=${companyId}, marketplace=${integration.type}`)
      console.log(`[Worker Debug] thresholdDate=${thresholdDate.toISOString()}, autoInvoice=${autoInvoice}`)

      const candidateOrders = await db.query.orders.findMany({
        where: and(
          eq(orders.companyId, companyId),
          eq(orders.marketplace, orderMarketplaceName),
          eq(orders.status, 'shipped'),
          isNull(orders.invoiceId),
          eq(orders.isArchived, false),
          SQL_ORDER_IS_BILLABLE,
          gte(orders.createdAt, windowStartDate),
          specificOrderId ? eq(orders.id, specificOrderId) : undefined
        ),
        with: {
          items: true
        },
        limit: 200
      })

      // Amazon Switzerland & non-billable (replacement / 0 EUR) orders: skip invoicing
      let effectiveCandidateOrders = candidateOrders.filter(o => !getOrderNoInvoiceReason(o))
      if (integration.type === 'amazon') {
        effectiveCandidateOrders = effectiveCandidateOrders.filter(o => !isAmazonSwitzerlandOrder(o))
      }

      if (effectiveCandidateOrders.length === 0) {
        // Log to help debug why there are no candidates
        const rawShippedOrdersCount = await db
          .select({ count: sql<number>`count(*)` })
          .from(orders)
          .where(
            and(
              eq(orders.companyId, companyId),
              integration.type === 'loom'
                ? eq(orders.marketplace, getLoomOrderMarketplaceKey(integration))
                : integration.type === 'mirakl_custom'
                ? eq(orders.marketplace, ((integration.metadata as any)?.customName || 'mirakl_custom').toLowerCase())
                : eq(orders.marketplace, integration.type),
              eq(orders.status, 'shipped')
            )
          )
        
        console.log(`[Worker Debug] No candidateOrders found. Total shipped orders for marketplace: ${rawShippedOrdersCount[0]?.count}`)
        
        continue
      }

      console.log(`[Worker] Found ${effectiveCandidateOrders.length} shipped orders without invoice for marketplace ${integration.type}`)

      const adapter = getAdapterForIntegration(integration)

      // Bulk optimize: If adapter supports checking available receipts in bulk, filter candidate orders!
      // Only do this if we are NOT fetching for a specific order (to allow manual recovery to try anyway).
      let filteredCandidateOrders = effectiveCandidateOrders
      if (adapter && adapter.getAvailableReceipts && !specificOrderId) {
        try {
          // Fetch receipts starting from the oldest candidate order's createdAt
          const oldestDate = new Date(Math.min(...effectiveCandidateOrders.map(o => o.createdAt?.getTime() || Date.now())))
          const availableReceipts = await adapter.getAvailableReceipts(oldestDate)
          const availableSalesOrderIds = new Set(availableReceipts.map(r => r.salesOrderId))
          
          filteredCandidateOrders = effectiveCandidateOrders.filter(order => availableSalesOrderIds.has(order.marketplaceOrderId))
          console.log(`[Worker] Bulk optimization: Filtered down to ${filteredCandidateOrders.length} orders that have receipts ready on the marketplace.`)
        } catch (err) {
          console.error(`[Worker] Bulk optimization failed, proceeding with all candidates:`, err)
        }
      }

      for (const order of filteredCandidateOrders) {
        if (isAmazonSwitzerlandOrder(order) || getOrderNoInvoiceReason(order)) {
          console.log(`[Worker] Skipping invoice for excluded/Amazon CH order ${order.marketplaceOrderId}`)
          continue
        }
        try {
          if (downloadInvoice) {
            if (adapter) {
              const success = await downloadAndSaveMarketplaceInvoice(order, companyId, adapter)
              if (success === true && (integration.metadata as any)?.autoEmailInvoice) {
                const { autoSendInvoiceEmailForOrder } = await import('@/lib/invoice-email-service')
                await autoSendInvoiceEmailForOrder({
                  orderId: order.id,
                  companyId,
                  integration,
                })
              }
              // Delay a bit to prevent rate limit
              await new Promise(resolve => setTimeout(resolve, 500))
              if (success === 'RATE_LIMIT') {
                break // Stop processing this marketplace's orders for now to respect rate limit
              }
            } else {
              console.error(`[Worker] Failed to initialize adapter for ${integration.type} during syncShippedOrdersInvoices download`)
            }
          } else if (autoInvoice) {
            console.log(`[Worker] Recovery: Auto-generating invoice for order ${order.marketplaceOrderId}...`)
            const invResult = await createInvoiceForOrder(order.id, companyId)
            if (invResult && 'pdfBuffer' in invResult && integration.uploadInvoice && adapter?.uploadInvoice) {
              await adapter.uploadInvoice(
                order.marketplaceOrderId,
                invResult.pdfBuffer,
                `${invResult.invoiceNumber}.pdf`
              )
            }
            if (integration && (integration.metadata as any)?.autoEmailInvoice) {
              const { autoSendInvoiceEmailForOrder } = await import('@/lib/invoice-email-service')
              await autoSendInvoiceEmailForOrder({
                orderId: order.id,
                companyId,
                invoiceId: invResult && 'invoiceId' in invResult ? invResult.invoiceId : undefined,
                pdfBuffer: invResult && 'pdfBuffer' in invResult ? invResult.pdfBuffer : undefined,
                invoiceNumber: invResult && 'invoiceNumber' in invResult ? invResult.invoiceNumber : undefined,
                integration
              })
            }
          }
        } catch (err) {
          console.error(`[Worker] Failed to generate/download invoice for order ${order.marketplaceOrderId}:`, err)
        }
      }
    }
  } catch (err) {
    console.error(`[Worker] Error in syncShippedOrdersInvoices:`, err)
  }
}

// ─── Pre-cache Delivery Notes and Download Marketplace Invoices ───────────────
export async function generateOrDownloadDeliveryNote(
  orderId: string,
  companyId: string,
  adapter?: MarketplaceAdapter | null
) {
  const cacheKey = buildDeliveryNoteKey(companyId, orderId)
  try {
    const exists = await documentExists(cacheKey)
    if (exists) {
      console.log(`[Worker] Delivery note already exists for order ${orderId}, skipping.`)
      return
    }
  } catch (err) {
    console.warn(`[Worker] Failed to check if delivery note exists:`, err)
  }

  console.log(`[Worker] Generating or downloading delivery note for order ${orderId}...`)

  // Fetch order and items
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, orderId), eq(orders.companyId, companyId)),
    with: { items: true }
  })

  if (!order) {
    console.error(`[Worker] Order ${orderId} not found when generating delivery note.`)
    return
  }

  const [company] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1)

  if (!company) {
    console.error(`[Worker] Company ${companyId} not found when generating delivery note.`)
    return
  }

  let pdfBuffer: Buffer
  if ((order.marketplace === 'aboutyou' || order.marketplace === 'limango') && adapter && 'getDeliveryNote' in adapter && typeof (adapter as any).getDeliveryNote === 'function') {
    try {
      pdfBuffer = await (adapter as any).getDeliveryNote(order.marketplaceOrderId, order.rawPayload)
    } catch (err) {
      console.error(`[Worker] Failed to download delivery note from ${order.marketplace} for order ${order.marketplaceOrderId}:`, err)
      return
    }
  } else {
    try {
      const { renderToBuffer } = await import('@react-pdf/renderer')
      const { DeliveryNoteDocument } = await import('@/components/pdf/delivery-note')
      const React = await import('react')

      const orderWithItems = {
        ...order,
        items: order.items.map((i) => ({
          ...i,
          quantity: Number(i.quantity)
        }))
      }

      pdfBuffer = await renderToBuffer(
        React.createElement(DeliveryNoteDocument, {
          order: orderWithItems,
          company: company
        }) as any
      )
    } catch (err) {
      console.error(`[Worker] Failed to generate delivery note for order ${order.marketplaceOrderId}:`, err)
      return
    }
  }

  try {
    await uploadDocument(cacheKey, pdfBuffer)
    console.log(`[Worker] Successfully uploaded delivery note for order ${order.marketplaceOrderId}`)
  } catch (err) {
    console.error(`[Worker] Failed to upload delivery note PDF to storage for order ${order.marketplaceOrderId}:`, err)
  }
}

export async function downloadAndSaveMarketplaceInvoice(
  orderOrId: string | any,
  companyId: string,
  adapter?: MarketplaceAdapter | null
): Promise<boolean | 'RATE_LIMIT'> {
  let order = typeof orderOrId === 'string' ? null : orderOrId;

  if (typeof orderOrId === 'string') {
    // Load order and items if just ID is passed
    order = await db.query.orders.findFirst({
      where: and(eq(orders.id, orderOrId), eq(orders.companyId, companyId)),
      with: { items: true }
    })
  } else if (!order.items) {
    // If order object is passed but missing items, reload it
    order = await db.query.orders.findFirst({
      where: and(eq(orders.id, order.id), eq(orders.companyId, companyId)),
      with: { items: true }
    })
  }

  if (!order) {
    console.error(`[Worker] Order ${typeof orderOrId === 'string' ? orderOrId : orderOrId?.id} not found when downloading invoice.`)
    return false
  }

  if (!adapter || !adapter.getInvoice) {
    console.log(`[Worker] Adapter does not support getInvoice for order ${order.id}`)
    return false
  }

  if (order.invoiceId) {
    console.log(`[Worker] Order ${order.id} already has an invoice ${order.invoiceId}, skipping.`)
    return true
  }

  console.log(`[Worker] Downloading marketplace invoice for order ${order.marketplaceOrderId}...`)
  try {
    const result = await adapter.getInvoice(order.marketplaceOrderId, order.rawPayload)
    if (!result) {
      console.log(`[Worker] Adapter returned no invoice for order ${order.marketplaceOrderId}`)
      return false
    }

    let pdfBuffer: Buffer
    let invoiceNumber: string
    let wasAutoGenerated = false

    if (Buffer.isBuffer(result)) {
      pdfBuffer = result
      
      const [company] = await db
        .select()
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1)

      if (!company) {
        console.error(`[Worker] Company ${companyId} not found when generating invoice number.`)
        return false
      }

      const dbSettings = company.documentNumberSettings as any
      const config = dbSettings?.invoice || getDefaultSettings('invoice', company)

      if (config && config.auto) {
        wasAutoGenerated = true
        const nextNum = parseInt(config.next, 10) || 1
        const padding = config.padding || 5
        const customerNumber = order.customerNumber || ''
        
        invoiceNumber = formatDocumentNumber(
          config.format,
          nextNum,
          padding,
          customerNumber,
          ''
        )
      } else {
        // Fallback to legacy sequence generation
        const [lastInvoice] = await db
          .select({ invoiceNumber: invoices.invoiceNumber })
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.documentType, 'invoice')))
          .orderBy(desc(invoices.invoiceNumber))
          .limit(1)

        let nextNumber = 1
        if (lastInvoice) {
          const match = lastInvoice.invoiceNumber.match(/(\d+)$/)
          if (match) nextNumber = parseInt(match[1]) + 1
        }
        invoiceNumber = `INV-${new Date().getFullYear()}-${nextNumber.toString().padStart(5, '0')}`
      }
    } else {
      pdfBuffer = result.pdfBuffer
      invoiceNumber = result.receiptNumber || `INV-${order.marketplaceOrderId}`
    }

    const storageKey = buildInvoiceKey(companyId, invoiceNumber)
    await uploadDocument(storageKey, pdfBuffer)

    await db.transaction(async (tx) => {
      // Re-verify inside transaction to avoid race conditions
      const currentOrder = await tx.query.orders.findFirst({
        where: and(eq(orders.id, order.id), eq(orders.companyId, companyId)),
        columns: { invoiceId: true }
      })
      if (currentOrder?.invoiceId) return

      if (wasAutoGenerated) {
        const [dbCompany] = await tx
          .select()
          .from(companies)
          .where(eq(companies.id, companyId))
          .for('update')

        if (dbCompany) {
          const currentSettings = dbCompany.documentNumberSettings as any || {}
          const config = currentSettings.invoice || getDefaultSettings('invoice', dbCompany)
          if (config && config.auto) {
            const nextNum = parseInt(config.next, 10) || 1
            const updatedSettings = {
              ...currentSettings,
              invoice: {
                ...config,
                next: (nextNum + 1).toString()
              }
            }
            
            const updateData: any = {
              documentNumberSettings: updatedSettings,
              nextInvoiceNumber: (nextNum + 1).toString(),
              updatedAt: new Date()
            }

            await tx.update(companies)
              .set(updateData)
              .where(eq(companies.id, companyId))
          }
        }
      }

      const targetGross = order.totalAmount ? parseFloat(order.totalAmount) : undefined
      const anchoredTotals = calculateGrossAnchoredTotals(order.items, {
        targetGrossTotal: Number.isFinite(targetGross) && (targetGross ?? 0) > 0 ? targetGross : undefined,
      })
      const calculatedSubtotal = anchoredTotals.subtotalAmount
      const calculatedTax = anchoredTotals.taxAmount
      const calculatedTotal = anchoredTotals.totalAmount
      const averageTaxRate = anchoredTotals.averageTaxRate

      const { isPaid } = extractPaymentInfo(order)

      const [newInvoice] = await tx
        .insert(invoices)
        .values({
          companyId,
          documentType: 'invoice',
          invoiceNumber,
          status: 'issued',
          recipientName: order.shippingName || order.buyerName || '',
          recipientStreet: order.shippingStreet || '',
          recipientZip: order.shippingZip || '',
          recipientCity: order.shippingCity || '',
          recipientCountry: order.shippingCountry || 'DE',
          recipientEmail: order.buyerEmail || null,
          currency: order.currency || 'EUR',
          subtotalAmount: calculatedSubtotal.toFixed(2),
          taxAmount: calculatedTax.toFixed(2),
          totalAmount: calculatedTotal.toFixed(2),
          taxRate: averageTaxRate.toFixed(4),
          dueAt: order.marketplacePurchaseDate || new Date(),
          pdfStorageKey: storageKey,
          pdfGeneratedAt: new Date(),
          issuedAt: new Date(),
          paidAt: isPaid ? (order.marketplacePurchaseDate || new Date()) : null
        })
        .returning({ id: invoices.id })

      if (newInvoice && order.items.length > 0) {
        await tx.insert(invoiceItems).values(
          order.items.map((item: any, index: number) => ({
            invoiceId: newInvoice.id,
            companyId,
            position: (index + 1).toString(),
            sku: item.sku,
            description: item.title || 'Produkt',
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            taxRate: item.taxRate,
            lineTotal: (parseFloat(item.unitPrice) * parseFloat(item.quantity)).toFixed(2),
          }))
        )
      }

      // Link order to invoice and update status to shipped since the invoice is now available
      const newStatus = order.status === 'pending' || order.status === 'invoiced' ? 'shipped' : order.status
      await tx.update(orders)
        .set({ 
          invoiceId: newInvoice.id,
          status: newStatus
        })
        .where(eq(orders.id, order.id))
    })

    console.log(`[Worker] Saved downloaded invoice ${invoiceNumber} for order ${order.marketplaceOrderId}`)
    return true
  } catch (err) {
    console.error(`[Worker] Error downloading and saving invoice for order ${order.marketplaceOrderId}:`, err)
    if (err instanceof Error && err.message.startsWith('RATE_LIMIT')) {
      if (err.message === 'RATE_LIMIT_403') {
        await auditLog({
          companyId,
          userId: null,
          action: 'sync_error',
          entityType: 'marketplace_sync',
          entityId: order.marketplace,
          nextState: {
            marketplace: order.marketplace,
            error: `Otto API Error (403): Missing permissions for receipts or rate limited. Order: ${order.marketplaceOrderId}`,
          },
        }).catch(e => console.error("Failed to write audit log:", e))
      }
      return 'RATE_LIMIT'
    }
    return false
  }
}

/**
 * Auto-download Otto credit notes.
 */
export async function syncOttoCreditNotes(
  companyId: string,
  integration: any,
  adapter: OttoAdapter,
  specificOrderId?: string
) {
  const downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
  if (!downloadInvoice) {
    return
  }

  console.log(`[OttoCreditNoteSync] Fetching global receipts to find credit notes for integration ${integration.id}...`)

  try {
    let downloadedCount = 0
    const resourcesToProcess: any[] = []

    if (specificOrderId) {
      // If we are triggered for a specific order (e.g. delayed job after refund), fetch exactly that order's refund receipt
      console.log(`[OttoCreditNoteSync] Fetching refund receipt for specific order ${specificOrderId}...`)
      
      const orderInDb = await db.query.orders.findFirst({
        where: eq(orders.id, specificOrderId)
      })
      
      if (orderInDb && orderInDb.marketplaceOrderId) {
        // Find if we already have a credit note
        let needsCreditNote = false
        if (orderInDb.invoiceId) {
          const creditNote = await db.query.invoices.findFirst({
            where: and(
              eq(invoices.cancelsInvoiceId, orderInDb.invoiceId), 
              eq(invoices.isCreditNote, true),
              eq(invoices.companyId, companyId)
            )
          })
          if (!creditNote) needsCreditNote = true
        }

        if (needsCreditNote) {
          const result = await adapter.getRefundReceipt(orderInDb.marketplaceOrderId)
          if (result && result.receiptNumber) {
            resourcesToProcess.push({ receiptType: 'REFUND', salesOrderId: orderInDb.marketplaceOrderId, receiptNumber: result.receiptNumber })
          } else {
            console.log(`[OttoCreditNoteSync] No refund receipt ready yet for order ${orderInDb.marketplaceOrderId}.`)
          }
        }
      }
    } else {
      // Hourly fallback: bulk fetch all receipts using fromDate (last 3 days)
      const thresholdDate = new Date();
      thresholdDate.setDate(thresholdDate.getDate() - 3);
      
      if (adapter.getAvailableReceipts) {
        const availableReceipts = await adapter.getAvailableReceipts(thresholdDate)
        const refundReceipts = availableReceipts.filter(r => r.receiptType === 'REFUND')
        resourcesToProcess.push(...refundReceipts)
      }
    }

    if (resourcesToProcess.length === 0) {
      console.log(`[OttoCreditNoteSync] No refund receipts found to process.`)
      return
    }

    for (const receipt of resourcesToProcess) {
      if (receipt.receiptType === 'REFUND') {
        // Check if this order is in our DB
        const orderInDb = await db.query.orders.findFirst({
            where: and(
              eq(orders.marketplace, 'otto'), 
              eq(orders.marketplaceOrderId, receipt.salesOrderId),
              eq(orders.companyId, companyId)
            )
          });

          if (!orderInDb) {
            continue; // Order not in DB, probably before OmniStack
          }

          // Check if the credit note is already in the database by its number
          const existingByNumber = await db.query.invoices.findFirst({
            where: and(
              eq(invoices.companyId, companyId),
              eq(invoices.invoiceNumber, receipt.receiptNumber)
            )
          });

          if (existingByNumber) {
            console.log(`[OttoCreditNoteSync] Credit note ${receipt.receiptNumber} already exists in DB. Skipping.`);
            continue;
          }

          // Check if it already has a credit note
          let needsCreditNote = false;
          if (!orderInDb.invoiceId) {
            // No invoice at all, so no credit note either
            needsCreditNote = true;
          } else {
            const creditNote = await db.query.invoices.findFirst({
              where: and(
                eq(invoices.cancelsInvoiceId, orderInDb.invoiceId), 
                eq(invoices.isCreditNote, true),
                eq(invoices.companyId, companyId)
              )
            });
            if (!creditNote) {
              needsCreditNote = true;
            }
          }

          if (needsCreditNote) {
            console.log(`[OttoCreditNoteSync] Missing credit note for order ${orderInDb.marketplaceOrderId}. Downloading ${receipt.receiptNumber}...`);
            const result = await adapter.getReceiptPdfByNumber(receipt.receiptNumber);
            
            if (result && result.pdfBuffer) {
              const originalInvoice = orderInDb.invoiceId ? await db.query.invoices.findFirst({
                where: eq(invoices.id, orderInDb.invoiceId)
              }) : null;

              const creditNoteNumber = result.receiptNumber;
              const storageKey = buildInvoiceKey(companyId, creditNoteNumber);
              await uploadDocument(storageKey, result.pdfBuffer);

              await db.transaction(async (tx) => {
                const [newInvoice] = await tx.insert(invoices).values({
                  companyId,
                  documentType: 'invoice',
                  invoiceNumber: creditNoteNumber,
                  status: 'issued',
                  recipientName: originalInvoice ? originalInvoice.recipientName : (orderInDb.shippingName || orderInDb.buyerName || ''),
                  recipientStreet: originalInvoice ? originalInvoice.recipientStreet : (orderInDb.shippingStreet || ''),
                  recipientZip: originalInvoice ? originalInvoice.recipientZip : (orderInDb.shippingZip || ''),
                  recipientCity: originalInvoice ? originalInvoice.recipientCity : (orderInDb.shippingCity || ''),
                  recipientCountry: originalInvoice ? originalInvoice.recipientCountry : (orderInDb.shippingCountry || 'DE'),
                  recipientEmail: originalInvoice ? originalInvoice.recipientEmail : (orderInDb.buyerEmail || null),
                  currency: orderInDb.currency || 'EUR',
                  subtotalAmount: '0.00',
                  taxAmount: '0.00',
                  totalAmount: '0.00',
                  taxRate: '0.0000',
                  isCreditNote: true,
                  cancelsInvoiceId: originalInvoice ? originalInvoice.id : null,
                  dueAt: new Date(),
                  pdfStorageKey: storageKey,
                  pdfGeneratedAt: new Date(),
                  issuedAt: new Date(),
                  paidAt: new Date()
                }).returning({ id: invoices.id });

                await tx.insert(invoiceItems).values({
                  invoiceId: newInvoice.id,
                  companyId,
                  position: '1',
                  sku: 'REFUND',
                  description: `Vom Marktplatz heruntergeladene Gutschrift für ${orderInDb.marketplaceOrderId}`,
                  quantity: '1',
                  unitPrice: '0.00',
                  taxRate: '0.00',
                  lineTotal: '0.00',
                });
              });
              downloadedCount++;
            }
          }
        }
      }
    console.log(`[OttoCreditNoteSync] Finished checking. Downloaded ${downloadedCount} new credit notes.`);
  } catch (error) {
    console.error(`[OttoCreditNoteSync] Error checking for Otto credit notes:`, error);
  }
}

/**
 * Sync refunded returns from Mirakl and create credit notes.
 */
export async function syncMiraklReturns(
  companyId: string,
  integration: any,
  adapter: MiraklAdapter
) {
  const autoCreditNote = !!(integration.metadata as any)?.autoCreditNote
  const downloadInvoice = !!(integration.metadata as any)?.downloadInvoice
  if (!autoCreditNote && !downloadInvoice) {
    console.log(`[MiraklReturnSync] Auto credit note and Auto-Download are both disabled for integration ${integration.id}.`)
    return
  }

  console.log(`[MiraklReturnSync] Fetching refunded returns for integration ${integration.id} (${integration.type})...`)

  try {
    const refundedReturns = await adapter.fetchRefundedReturns()
    if (!refundedReturns || refundedReturns.length === 0) {
      console.log(`[MiraklReturnSync] No returns found for integration ${integration.id}.`)
      return
    }

    const orderMarketplaceName = integration.type === 'mirakl_custom'
      ? ((integration.metadata as any)?.customName || 'mirakl_custom').toLowerCase()
      : integration.type

    // Fetch all local return logs to check for existing records
    const existingLogs = await db
      .select({ metadata: returnsLog.metadata })
      .from(returnsLog)
      .where(eq(returnsLog.companyId, companyId))

    const processedReturnIds = new Set<string>()
    for (const log of existingLogs) {
      if (log.metadata && typeof log.metadata === 'object') {
        const returnId = (log.metadata as any).return_id
        if (returnId) processedReturnIds.add(returnId)
      }
    }

    for (const ret of refundedReturns) {
      const returnId = ret.return_id
      if (!returnId) continue

      if (processedReturnIds.has(returnId)) {
        console.log(`[MiraklReturnSync] Return ${returnId} has already been processed, skipping.`)
        continue
      }

      console.log(`[MiraklReturnSync] Processing new return ${returnId} for order ${ret.order_id}...`)

      // Find the order
      const order = await db.query.orders.findFirst({
        where: and(
          eq(orders.companyId, companyId),
          eq(orders.marketplaceOrderId, ret.order_id),
          eq(orders.marketplace, orderMarketplaceName)
        ),
        with: { items: true }
      })

      if (!order) {
        console.warn(`[MiraklReturnSync] Matching order ${ret.order_id} not found in DB for company ${companyId}.`)
        continue
      }

      if (!order.invoiceId) {
        console.warn(`[MiraklReturnSync] Order ${ret.order_id} has no linked invoice yet. Cannot generate credit note.`)
        continue
      }

      // 1) Fetch original invoice
      const originalInvoice = await db.query.invoices.findFirst({
        where: and(eq(invoices.id, order.invoiceId), eq(invoices.companyId, companyId))
      })

      if (!originalInvoice) {
        console.warn(`[MiraklReturnSync] Original invoice for order ${ret.order_id} not found in DB.`)
        continue
      }

      if (originalInvoice.status === 'cancelled') {
        console.warn(`[MiraklReturnSync] Original invoice ${originalInvoice.invoiceNumber} is already cancelled. Skipping.`)
        continue
      }

      // Check if this integration should generate credit notes or download them
      // As per new requirements, Limango / Decathlon (Mirakl) create credit notes themselves, so we download them
      if (integration.type === 'mirakl_custom' || integration.type === 'mirakl_decathlon') {
        console.log(`[MiraklReturnSync] Mirakl marketplace creates credit notes itself. Attempting to download for order ${order.marketplaceOrderId}...`)
        const adapter = getAdapterForIntegration(integration) as any
        
        try {
          const token = await adapter.getAccessToken()
          const headers: any = { 'Accept': 'application/json' }
          if (token) headers['Authorization'] = `Bearer ${token}`
          else headers['Authorization'] = adapter.config.apiKey

          const docUrl = `${adapter.config.baseUrl}/api/orders/documents?order_ids=${order.marketplaceOrderId}`
          const res = await fetch(docUrl, { headers })
          if (res.ok) {
            const data = await res.json()
            const documents = data.order_documents || []
            const creditNoteDoc = documents.find((d: any) => d.type_code === 'CUSTOMER_CREDIT_NOTE' || d.type_code === 'REFUND')
            
            if (creditNoteDoc) {
              const dlUrl = `${adapter.config.baseUrl}/api/orders/documents/download?document_ids=${creditNoteDoc.id}`
              const dlRes = await fetch(dlUrl, { headers })
              if (dlRes.ok) {
                const pdfBuffer = await dlRes.arrayBuffer()
                const creditNoteNumber = creditNoteDoc.document_number || `GS-MIRAKL-${order.marketplaceOrderId}`
                const storageKey = buildInvoiceKey(companyId, creditNoteNumber)
                await uploadDocument(storageKey, Buffer.from(pdfBuffer))
                
                // Save downloaded credit note to DB
                await db.transaction(async (tx) => {
                  const [newCreditNoteInvoice] = await tx.insert(invoices).values({
                    companyId,
                    invoiceNumber: creditNoteNumber,
                    status: 'issued',
                    documentType: 'invoice',
                    recipientName: originalInvoice.recipientName,
                    currency: order.currency || 'EUR',
                    subtotalAmount: '0',
                    taxAmount: '0',
                    totalAmount: '0',
                    taxRate: '0.19',
                    isCreditNote: true,
                    cancelsInvoiceId: originalInvoice.id,
                    dueAt: new Date(),
                    pdfStorageKey: storageKey,
                    pdfGeneratedAt: new Date(),
                    issuedAt: new Date()
                  }).returning({ id: invoices.id })

                  const [logEntry] = await tx.insert(returnsLog).values({
                    companyId,
                    orderId: order.id,
                    orderNumber: order.marketplaceOrderId,
                    customerName: order.buyerName,
                    status: 'erfolgt',
                    marketplace: order.marketplace,
                    metadata: { return_id: returnId, mirakl_payload: ret, creditNoteId: newCreditNoteInvoice.id },
                    notes: `Vom Marktplatz heruntergeladene Gutschrift ${creditNoteNumber} für Mirakl Retoure.`
                  }).returning({ id: returnsLog.id })

                  await tx.insert(returnedItems).values(
                    (ret.return_items || ret.return_lines || []).map((item: any) => ({
                      returnLogId: logEntry.id,
                      skuOrProductName: item.product_sku || item.sku || 'UNKNOWN',
                      quantity: item.quantity || 1,
                      condition: 'new',
                      notes: 'Importiert von Mirakl Retoure'
                    }))
                  )
                })
                
                console.log(`[MiraklReturnSync] Successfully downloaded and saved Mirakl credit note ${creditNoteNumber}.`)
                continue // Done with this return
              }
            } else {
              console.warn(`[MiraklReturnSync] No CREDIT_NOTE document found for order ${order.marketplaceOrderId} yet.`)
            }
          }
        } catch(e) {
          console.error(`[MiraklReturnSync] Error downloading credit note:`, e)
        }
        
        // If we fail to download, we skip generation and wait for the next sync cycle
        console.warn(`[MiraklReturnSync] Could not download credit note for ${order.marketplaceOrderId}. Skipping local generation.`)
        continue
      }

      // Get return items
      const returnItemsList = ret.return_items || ret.return_lines || []
      if (returnItemsList.length === 0) {
        console.warn(`[MiraklReturnSync] Return ${returnId} has no items. Skipping.`)
        continue
      }

      // Map returned items to order items and construct credit note line items
      const creditNoteItems: { sku: string; title: string; quantity: number; unitPrice: number; taxRate: number; description: string }[] = []
      let totalAmount = 0
      let subtotalAmount = 0
      let taxAmount = 0

      for (const retItem of returnItemsList) {
        const productSku = retItem.product_sku || retItem.sku
        if (!productSku) continue

        // Find match in order items
        const matchedItem = order.items.find(
          item => item.sku?.toLowerCase() === productSku.toLowerCase()
        )

        if (!matchedItem) {
          console.warn(`[MiraklReturnSync] Returned item ${productSku} not found in order ${order.marketplaceOrderId} items.`)
          continue
        }

        const qty = retItem.quantity || 1
        const netUnitPrice = parseFloat(matchedItem.unitPrice)
        const taxRate = parseFloat(matchedItem.taxRate)

        const lineNet = netUnitPrice * qty
        const lineTax = lineNet * taxRate
        const lineGross = lineNet + lineTax

        subtotalAmount += lineNet
        taxAmount += lineTax
        totalAmount += lineGross

        creditNoteItems.push({
          sku: matchedItem.sku || 'UNKNOWN',
          title: matchedItem.title,
          quantity: qty,
          unitPrice: netUnitPrice,
          taxRate: taxRate,
          description: matchedItem.title || 'Produkt'
        })
      }

      if (creditNoteItems.length === 0) {
        console.warn(`[MiraklReturnSync] No matching return items found in order. Skipping.`)
        continue
      }

      // Generate document number (creditNote sequence)
      const [company] = await db.select().from(companies).where(eq(companies.id, companyId)).limit(1)
      if (!company) {
        console.error(`[MiraklReturnSync] Company not found.`)
        continue
      }

      const dbSettings = company.documentNumberSettings as any
      const config = dbSettings?.creditNote || getDefaultSettings('creditNote', company)

      let creditNoteNumber = ''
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

      let pdfBuffer: Buffer | null = null
      let wasDownloaded = false

      if (downloadInvoice && adapter.getCreditNote) {
        try {
          console.log(`[MiraklReturnSync] Attempting to download credit note from marketplace for order ${order.marketplaceOrderId}...`)
          const result = await adapter.getCreditNote(order.marketplaceOrderId)
          if (result && result.pdfBuffer) {
            pdfBuffer = result.pdfBuffer
            creditNoteNumber = result.receiptNumber || `GS-${order.marketplaceOrderId}`
            wasDownloaded = true
            console.log(`[MiraklReturnSync] Successfully downloaded credit note ${creditNoteNumber}.`)
          } else {
            console.log(`[MiraklReturnSync] Marketplace returned no credit note document for order ${order.marketplaceOrderId}.`)
          }
        } catch (err) {
          console.warn(`[MiraklReturnSync] Failed to download credit note from marketplace:`, err)
        }
      }

      if (!pdfBuffer && autoCreditNote) {
        // Render PDF Buffer
        const { renderToBuffer } = await import('@react-pdf/renderer')
        const { InvoiceDocument } = await import('@/components/pdf/invoice')
        const React = await import('react')

        console.log(`[MiraklReturnSync] Rendering credit note PDF for ${creditNoteNumber}...`)

        pdfBuffer = await renderToBuffer(
          React.createElement(InvoiceDocument, {
            invoiceNumber: creditNoteNumber,
            date: new Date(),
            dueDate: new Date(),
            orderNumber: order.marketplaceOrderId,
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
              logoUrl: company.logoUrl || undefined,
              paymentRecipient: company.paymentRecipient || undefined,
              management: company.management || undefined,
              registrationCourt: company.registrationCourt || undefined,
              internationalLanguage: company.internationalLanguage || undefined,
              footerText: company.invoiceFooter || undefined,
              footerTextEn: company.invoiceFooterEn || undefined,
            },
            recipient: {
              name: originalInvoice.recipientName,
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
          }) as any
        )
      }

      if (!pdfBuffer) {
        console.warn(`[MiraklReturnSync] No PDF could be generated or downloaded for return ${returnId}. Skipping.`)
        continue
      }

      // Upload PDF to S3/Storage
      const storageKey = buildInvoiceKey(companyId, creditNoteNumber)
      await uploadDocument(storageKey, pdfBuffer)

      // Save database records
      await db.transaction(async (tx) => {
        // Increment creditNote number sequence if generated by us
        if (!wasDownloaded) {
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
        }

        // Insert Credit Note Invoice
        const [newCreditNoteInvoice] = await tx
          .insert(invoices)
          .values({
            companyId,
            invoiceNumber: creditNoteNumber,
            status: 'issued',
            documentType: 'invoice',
            recipientName: originalInvoice.recipientName,
            recipientStreet: originalInvoice.recipientStreet,
            recipientZip: originalInvoice.recipientZip,
            recipientCity: originalInvoice.recipientCity,
            recipientCountry: originalInvoice.recipientCountry,
            recipientEmail: originalInvoice.recipientEmail,
            currency: order.currency || 'EUR',
            subtotalAmount: subtotalAmount.toFixed(2),
            taxAmount: taxAmount.toFixed(2),
            totalAmount: totalAmount.toFixed(2),
            taxRate: (taxAmount / subtotalAmount || 0).toFixed(4),
            isCreditNote: true,
            cancelsInvoiceId: originalInvoice.id,
            dueAt: new Date(),
            pdfStorageKey: storageKey,
            pdfGeneratedAt: new Date(),
            issuedAt: new Date()
          })
          .returning({ id: invoices.id })

        // Insert Credit Note Items
        await tx.insert(invoiceItems).values(
          creditNoteItems.map((item, index) => ({
            invoiceId: newCreditNoteInvoice.id,
            companyId,
            position: (index + 1).toString(),
            sku: item.sku,
            description: item.description,
            quantity: item.quantity.toString(),
            unitPrice: item.unitPrice.toFixed(2),
            taxRate: item.taxRate.toString(),
            lineTotal: (item.unitPrice * item.quantity).toFixed(2),
          }))
        )

        // Insert return log record
        const [logEntry] = await tx.insert(returnsLog).values({
          companyId,
          orderId: order.id,
          orderNumber: order.marketplaceOrderId,
          customerName: order.buyerName,
          shippingAddress: `${order.shippingStreet || ''}, ${order.shippingZip || ''} ${order.shippingCity || ''}`,
          status: 'erfolgt',
          marketplace: order.marketplace,
          metadata: { return_id: returnId, mirakl_payload: ret, creditNoteId: newCreditNoteInvoice.id },
          notes: wasDownloaded 
            ? `Vom Marktplatz heruntergeladene Gutschrift ${creditNoteNumber} für Mirakl Retoure.`
            : `Automatisch erstellte Gutschrift ${creditNoteNumber} für Mirakl Retoure.`
        }).returning({ id: returnsLog.id })

        // Insert returned items
        await tx.insert(returnedItems).values(
          creditNoteItems.map(item => ({
            returnLogId: logEntry.id,
            skuOrProductName: item.sku || item.description,
            quantity: item.quantity,
            condition: 'new',
            notes: 'Importiert von Mirakl Retoure'
          }))
        )

        // Insert Invoice Logs
        await tx.insert(invoiceLogs).values([
          {
            invoiceId: originalInvoice.id,
            companyId,
            action: 'edited',
            note: `Gutschrift ${creditNoteNumber} für diese Rechnung wurde automatisch erzeugt.`
          },
          {
            invoiceId: newCreditNoteInvoice.id,
            companyId,
            action: 'edited',
            note: `Gutschrift für Mirakl Retoure ${returnId} erzeugt.`
          }
        ])
      })

      console.log(`[MiraklReturnSync] Credit note ${creditNoteNumber} saved successfully.`)

      // Upload Credit Note back to Mirakl if auto-upload is active
      if (integration.uploadInvoice && adapter.uploadInvoice) {
        try {
          console.log(`[MiraklReturnSync] Uploading credit note ${creditNoteNumber} to Mirakl...`)
          await adapter.uploadInvoice(
            order.marketplaceOrderId,
            pdfBuffer,
            `${creditNoteNumber}.pdf`,
            true // isCreditNote = true
          )
        } catch (uploadErr) {
          console.error(`[MiraklReturnSync] Failed to upload credit note to Mirakl:`, uploadErr)
        }
      }
    }
  } catch (err) {
    console.error(`[MiraklReturnSync] Error syncing returns:`, err)
    throw err
  }
}

/**
 * Strips common marketplace prefixes (e.g. AZ-, AMZ-, FBA-, EB-, OT-)
 * and suffixes (e.g. -MP, -FBA, -MV, -DE) from an SKU to find the core catalog SKU.
 */
export function normalizeMarketplaceSku(rawSku: string): string[] {
  const skus = new Set<string>()
  const trimmed = rawSku.trim()
  if (!trimmed) return []
  skus.add(trimmed)

  // Strip prefixes like AZ-, AMZ-, FBA-, EB-, OT-, etc.
  const prefixMatch = trimmed.match(/^(?:AZ|AMZ|FBA|EB|OT)[-_](.+)$/i)
  if (prefixMatch && prefixMatch[1]) {
    skus.add(prefixMatch[1])
  }

  // Strip suffixes like -MP, -FBA, -MV, -DE, etc.
  const suffixMatch = trimmed.match(/^(.+)[-_](?:MP|FBA|MV|DE)$/i)
  if (suffixMatch && suffixMatch[1]) {
    skus.add(suffixMatch[1])
  }

  // Also check prefix + suffix combined (e.g. AZ-GC-GG-100-MP)
  if (prefixMatch && prefixMatch[1]) {
    const combinedSuffix = prefixMatch[1].match(/^(.+)[-_](?:MP|FBA|MV|DE)$/i)
    if (combinedSuffix && combinedSuffix[1]) {
      skus.add(combinedSuffix[1])
    }
  }

  return Array.from(skus)
}

// ─── Persist Orders ───────────────────────────────────────────────────────────
/**
 * Upsert normalized orders into the database.
 * Uses (companyId, marketplaceOrderId) as the idempotency key.
 */
export async function persistOrders(
  companyId: string,
  normalizedOrders: NormalizedOrder[],
  isManualSync: boolean = false,
  integration?: any,
  adapter?: MarketplaceAdapter | null
): Promise<{ checked: number, affected: number }> {
  let affected = 0

  for (const order of normalizedOrders) {
    // ── Step 1: Check if order already exists ──────────────────────────────
    let existingOrder = await db.query.orders.findFirst({
      where: and(
        eq(orders.companyId, companyId),
        or(
          eq(orders.marketplaceOrderId, order.marketplaceOrderId),
          ilike(orders.marketplaceOrderId, order.marketplaceOrderId),
          eq(orders.marketplaceOrderId, `${order.marketplaceOrderId}-1`),
          sql`${orders.rawPayload}->>'originalMarketplaceOrderId' = ${order.marketplaceOrderId}`
        )
      )
    })

    // Cross-channel guard: prevent importing the same Secret Sales order twice across Mirakl and Loom
    if (!existingOrder && (isLoomMarketplace(order.marketplace) || order.marketplace.toLowerCase().includes('secret sales'))) {
      const commercialId = order.marketplaceOrderId.replace(/-[a-z0-9]+$/i, '')
      const crossMatchConditions: any[] = [
        ilike(orders.marketplaceOrderId, order.marketplaceOrderId),
      ]
      if (commercialId && commercialId !== order.marketplaceOrderId) {
        crossMatchConditions.push(
          ilike(orders.marketplaceOrderId, commercialId),
          sql`${orders.rawPayload}->>'commercial_id' = ${commercialId}`
        )
      }
      const crossDuplicate = await db.query.orders.findFirst({
        where: and(
          eq(orders.companyId, companyId),
          or(
            ilike(orders.marketplace, '%secret sales%'),
            eq(orders.marketplace, 'loom'),
            ilike(orders.marketplace, 'loom_%')
          ),
          or(...crossMatchConditions)
        )
      })
      if (crossDuplicate) {
        console.log(
          `[Worker] Cross-channel duplicate guard: skipping ${order.marketplace} order ${order.marketplaceOrderId} (already imported under ${crossDuplicate.marketplace} as ${crossDuplicate.marketplaceOrderId}).`
        )
        existingOrder = crossDuplicate
      }
    }

    // Pre-flight check for Otto positionItems to avoid duplicates from v3 -> v4 migration
    // or splitting anomalies where the same position item might be returned again.
    if (!existingOrder && order.marketplace === 'otto' && (order.rawPayload as any)?.positionItems?.length > 0) {
      const positionItems = (order.rawPayload as any).positionItems
      for (const item of positionItems) {
        if (!item.positionItemId) continue
        
        const duplicate = await db.query.orders.findFirst({
          where: and(
            eq(orders.companyId, companyId),
            eq(orders.marketplace, 'otto'),
            sql`${orders.rawPayload}->'positionItems' @> ${JSON.stringify([{ positionItemId: item.positionItemId }])}::jsonb`
          )
        })
        
        if (duplicate) {
          console.log(`[Worker] Skipping order ${order.marketplaceOrderId} because positionItemId ${item.positionItemId} is already imported in order ${duplicate.marketplaceOrderId}.`)
          existingOrder = duplicate
          break
        }
      }
    }

    if (existingOrder) {
      // If a cross-channel duplicate (e.g. Mirakl already imported this Secret Sales order), do not mutate it from Loom
      if (
        existingOrder.marketplace !== order.marketplace &&
        (isLoomMarketplace(order.marketplace) || isLoomMarketplace(existingOrder.marketplace))
      ) {
        continue
      }

      // Backfill missing shipping address / email if previously synced without PII (e.g. Etsy prior to commercial approval)
      const incomingStreet = (order.shippingAddress.street || '').trim()
      if (!existingOrder.shippingStreet?.trim() && incomingStreet) {
        const backfilledCountry = get2LetterCountryCode(order.shippingAddress.country) || existingOrder.shippingCountry || 'DE'
        const backfillUpdate: Record<string, any> = {
          shippingStreet: incomingStreet,
          shippingCity: order.shippingAddress.city || existingOrder.shippingCity || '',
          shippingZip: normalizePostalCode(order.shippingAddress.zip, backfilledCountry) || existingOrder.shippingZip || '',
          shippingCountry: backfilledCountry,
          rawPayload: order.rawPayload,
          updatedAt: new Date(),
        }
        if (order.shippingAddress.name && !existingOrder.shippingName?.trim()) {
          backfillUpdate.shippingName = order.shippingAddress.name
        }
        if (order.buyer.email && !existingOrder.buyerEmail?.trim()) {
          backfillUpdate.buyerEmail = order.buyer.email
        }
        await db.update(orders)
          .set(backfillUpdate)
          .where(eq(orders.id, existingOrder.id))
        affected++
      }

      // Restore archived order if manual sync
      if (isManualSync && existingOrder.isArchived) {
        await db.update(orders)
          .set({ isArchived: false })
          .where(eq(orders.id, existingOrder.id))
        affected++
      }

      // Reconcile status if incoming payload indicates the order is already fulfilled or cancelled
      if (existingOrder.status === 'pending' || existingOrder.status === 'processing') {
        const raw = order.rawPayload as any
        const isCancelled = !!raw?.cancelled_at
        const isFulfilled =
          order.fulfillmentType === 'FBA' ||
          raw?.rawOrder?.OrderStatus === 'Shipped' ||
          raw?.fulfillment_status === 'fulfilled' ||
          raw?.closed_at != null ||
          raw?.order_state === 'SHIPPED' ||
          raw?.order_state === 'RECEIVED'

        if (isCancelled) {
          await db.update(orders)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(orders.id, existingOrder.id))
        } else if (isFulfilled) {
          const updateData: any = { status: 'shipped', updatedAt: new Date() }
          const trackingNumber =
            raw?.fulfillments?.[0]?.tracking_number ||
            raw?.fulfillments?.[0]?.tracking_numbers?.[0]
          if (trackingNumber && !existingOrder.trackingNumber) {
            updateData.trackingNumber = trackingNumber
          }
          await db.update(orders)
            .set(updateData)
            .where(eq(orders.id, existingOrder.id))
        }
      }

      // Pre-cache/download delivery note for existing orders
      await generateOrDownloadDeliveryNote(existingOrder.id, companyId, adapter)
      
      // Note: Invoices are only created or downloaded on shipping confirmation.
      // So we do not generate any invoices here for existing orders.
      // Skip the rest (don't re-insert)
      continue
    }

    // ── Step 2: It's a new order — insert it in a transaction ─────────────
    let newOrderId: string | null = null

    await db.transaction(async (tx) => {
      // Determine Customer Number
      let customerNumber: string | null = null
      if (order.buyer.email) {
        const prevOrder = await tx.query.orders.findFirst({
          where: and(
            eq(orders.companyId, companyId),
            eq(orders.buyerEmail, order.buyer.email)
          ),
          columns: { customerNumber: true }
        })
        if (prevOrder?.customerNumber) {
          customerNumber = prevOrder.customerNumber
        }
      }

      if (!customerNumber) {
        const [comp] = await tx
          .select({ nextCustomerNumber: companies.nextCustomerNumber })
          .from(companies)
          .where(eq(companies.id, companyId))
        customerNumber = comp.nextCustomerNumber
        const nextVal = (parseInt(customerNumber) + 1).toString()
        await tx.update(companies).set({ nextCustomerNumber: nextVal }).where(eq(companies.id, companyId))
      }

      // Automatically sync customer details to the customers table so they are searchable in Address Book
      if (customerNumber) {
        await tx.insert(customers)
          .values({
            companyId,
            customerNumber,
            name: order.buyer.name || order.shippingAddress.name || 'Unbekannt',
            companyName: order.shippingAddress.company || null,
            email: order.buyer.email || null,
            phone: order.buyer.phone || order.shippingAddress.phone || null,
            street: order.shippingAddress.street || null,
            zip: order.shippingAddress.zip || null,
            city: order.shippingAddress.city || null,
            country: get2LetterCountryCode(order.shippingAddress.country) || 'DE',
          })
          .onConflictDoUpdate({
            target: [customers.companyId, customers.customerNumber],
            set: {
              name: order.buyer.name || order.shippingAddress.name || 'Unbekannt',
              companyName: order.shippingAddress.company || null,
              email: order.buyer.email || null,
              phone: order.buyer.phone || order.shippingAddress.phone || null,
              street: order.shippingAddress.street || null,
              zip: order.shippingAddress.zip || null,
              city: order.shippingAddress.city || null,
              country: get2LetterCountryCode(order.shippingAddress.country) || 'DE',
              updatedAt: new Date()
            }
          })
      }

      // Determine Delivery Note Number and Tax Rate Source
      const [compDN] = await tx
        .select({ 
          nextDeliveryNoteNumber: companies.nextDeliveryNoteNumber,
          taxRateSource: companies.taxRateSource 
        })
        .from(companies)
        .where(eq(companies.id, companyId))
      const deliveryNoteNumber = compDN.nextDeliveryNoteNumber
      const nextDN = (parseInt(deliveryNoteNumber) + 1).toString()
      await tx.update(companies).set({ nextDeliveryNoteNumber: nextDN }).where(eq(companies.id, companyId))

      const companyTaxRateSource = (compDN?.taxRateSource as 'platform' | 'product') || 'platform'
      const integrationMeta = (integration?.metadata as any) || {}
      const effectiveTaxRateSource: 'platform' | 'product' = 
        (integrationMeta.taxRateSource && integrationMeta.taxRateSource !== 'default') 
          ? integrationMeta.taxRateSource 
          : companyTaxRateSource

      // Pre-fetch product tax rates from TheOmniStack catalog for all items in order
      const rawItemSkus = order.items
        .map(i => i.sku)
        .filter((s): s is string => Boolean(s && s !== 'N/A' && s !== 'UNKNOWN'))
      const itemAsins = order.items
        .map(i => (i as any).asin)
        .filter((a): a is string => Boolean(a && a !== 'N/A'))
      const allCandidateSkus = Array.from(new Set([
        ...rawItemSkus.flatMap(s => normalizeMarketplaceSku(s)),
        ...itemAsins
      ]))
      const productTaxRatesBySku: Record<string, number> = {}

      if (allCandidateSkus.length > 0) {
        const matchingCatalogProducts = await tx
          .select({
            sku: products.sku,
            taxRate: products.taxRate,
            mappingSku: productMappings.marketplaceSku,
            mappingProductId: productMappings.marketplaceProductId,
          })
          .from(products)
          .leftJoin(productMappings, eq(products.id, productMappings.productId))
          .where(
            and(
              eq(products.companyId, companyId),
              or(
                inArray(products.sku, allCandidateSkus),
                inArray(productMappings.marketplaceSku, allCandidateSkus),
                inArray(productMappings.marketplaceProductId, allCandidateSkus)
              )
            )
          )

        for (const p of matchingCatalogProducts) {
          if (p.taxRate !== null && p.taxRate !== undefined) {
            const parsed = parseFloat(p.taxRate)
            if (!isNaN(parsed)) {
              if (p.sku) productTaxRatesBySku[p.sku] = parsed
              if (p.mappingSku) productTaxRatesBySku[p.mappingSku] = parsed
              if (p.mappingProductId) productTaxRatesBySku[p.mappingProductId] = parsed
            }
          }
        }
      }

      // Lookup VAT Settings
      const shippingCountryCode = get2LetterCountryCode(order.shippingAddress.country)
      const countryVat = await tx.query.vatSettings.findFirst({
        where: and(
          eq(vatSettings.companyId, companyId),
          eq(vatSettings.countryCode, shippingCountryCode)
        )
      })

      // Resolve standard default VAT rate
      let defaultVatRate = 0.19 // Default to German standard VAT
      if (countryVat) {
        if (countryVat.vatType === 'below_threshold') {
          defaultVatRate = 0.19 // below threshold uses German VAT (19%)
        } else if (countryVat.vatType === 'third_country') {
          defaultVatRate = 0.00 // Third country uses 0%
        } else {
          defaultVatRate = parseFloat(countryVat.vatRate)
        }
      }

      const isThirdCountry = countryVat?.vatType === 'third_country'
      const isOssCountry = countryVat?.vatType === 'oss'

      // Helper to resolve tax rate for a regular product item
      const isAuxiliaryItem = (sku?: string) => {
        const upper = (sku || '').trim().toUpperCase()
        return upper === 'SHIPPING' || upper === 'DISCOUNT' || upper === 'GIFTWRAP'
      }

      const resolveProductTaxRate = (item: typeof order.items[number]): number => {
        const skuCandidates = item.sku ? normalizeMarketplaceSku(item.sku) : []
        let productTaxRate: number | undefined = undefined
        for (const candidate of skuCandidates) {
          if (productTaxRatesBySku[candidate] !== undefined) {
            productTaxRate = productTaxRatesBySku[candidate]
            break
          }
        }
        if (productTaxRate === undefined && (item as any).asin && productTaxRatesBySku[(item as any).asin] !== undefined) {
          productTaxRate = productTaxRatesBySku[(item as any).asin]
        }

        const hasPlatformRate = typeof item.taxRate === 'number' && !isNaN(item.taxRate) && item.taxRate >= 0
        const platformRate = hasPlatformRate ? item.taxRate : undefined

        if (isThirdCountry) {
          return 0.00
        } else if (effectiveTaxRateSource === 'product') {
          if (productTaxRate !== undefined) return productTaxRate
          if (platformRate !== undefined) return platformRate
          return defaultVatRate
        } else if (isOssCountry) {
          if (platformRate !== undefined && platformRate > 0) return platformRate
          return defaultVatRate
        } else {
          // platform-first:
          // If the product has an explicitly configured tax rate in TheOmniStack (e.g. 7% or 0%),
          // and platform didn't provide a tax rate or is the standard 19%, honor the merchant's explicit product tax rate!
          if (platformRate !== undefined && (productTaxRate === undefined || productTaxRate === platformRate)) {
            return platformRate
          } else if (productTaxRate !== undefined) {
            return productTaxRate
          } else if (platformRate !== undefined) {
            return platformRate
          } else {
            return defaultVatRate
          }
        }
      }

      // Determine dominant product tax rate (by gross value) for auxiliary SHIPPING / DISCOUNT lines
      // when the marketplace did not provide an explicit tax rate (German VAT "Nebenleistung" rule).
      const grossByProductRate = new Map<number, number>()
      for (const item of order.items) {
        if (isAuxiliaryItem(item.sku)) continue
        const rate = resolveProductTaxRate(item)
        const gross = Math.max(0, item.unitPrice * item.quantity)
        grossByProductRate.set(rate, (grossByProductRate.get(rate) || 0) + gross)
      }
      let dominantProductTaxRate = defaultVatRate
      let maxGross = -1
      for (const [rate, gross] of grossByProductRate.entries()) {
        if (gross > maxGross) {
          maxGross = gross
          dominantProductTaxRate = rate
        }
      }

      // Calculate each item's tax rate and net amounts
      const resolvedProductRates = Array.from(grossByProductRate.keys())
      const calculatedItems = order.items.map((item) => {
        let appliedRate: number
        if (isAuxiliaryItem(item.sku)) {
          const upperSku = (item.sku || '').trim().toUpperCase()
          const hasPositivePlatformRate = typeof item.taxRate === 'number' && !isNaN(item.taxRate) && item.taxRate > 0
          if (isThirdCountry) {
            appliedRate = 0.00
          } else if (
            hasPositivePlatformRate &&
            (upperSku !== 'SHIPPING' ||
              resolvedProductRates.length === 0 ||
              resolvedProductRates.some((r) => Math.abs(r - item.taxRate!) < 0.001))
          ) {
            appliedRate = item.taxRate!
          } else {
            appliedRate = dominantProductTaxRate
          }
        } else {
          appliedRate = resolveProductTaxRate(item)
        }

        const grossUnitPrice = item.unitPrice
        const netUnitPrice = grossUnitPrice / (1 + appliedRate)
        const itemGrossTotal = grossUnitPrice * item.quantity
        const itemNetTotal = netUnitPrice * item.quantity
        const itemTaxTotal = itemGrossTotal - itemNetTotal

        return {
          sku: item.sku || 'N/A',
          asin: item.asin || null,
          title: item.title,
          quantity: item.quantity,
          grossUnitPrice,
          netUnitPrice,
          appliedRate,
          itemGrossTotal,
          itemNetTotal,
          itemTaxTotal
        }
      })

      const anchoredOrderTotals = calculateGrossAnchoredTotals(
        calculatedItems.map((i) => ({
          quantity: i.quantity,
          unitPrice: parseFloat(i.netUnitPrice.toFixed(4)),
          taxRate: i.appliedRate,
        })),
        {
          targetGrossTotal:
            order.totalAmount && order.totalAmount > 0 ? order.totalAmount : undefined,
        }
      )
      const calculatedSubtotal = anchoredOrderTotals.subtotalAmount
      const calculatedTax = anchoredOrderTotals.taxAmount
      const calculatedTotal = anchoredOrderTotals.totalAmount

      // Insert Order
      const [inserted] = await tx
        .insert(orders)
        .values({
          companyId,
          marketplace: order.marketplace,
          marketplaceOrderId: order.marketplaceOrderId,
          marketplacePurchaseDate: order.purchaseDate,
          buyerName: order.buyer.name,
          buyerEmail: order.buyer.email,
          buyerPhone: order.buyer.phone,
          shippingName: order.shippingAddress.name,
          shippingCompany: order.shippingAddress.company,
          shippingAddressAddition: order.shippingAddress.addressAddition,
          shippingPhone: order.shippingAddress.phone,
          shippingStreet: order.shippingAddress.street,
          shippingCity: order.shippingAddress.city,
          shippingZip: normalizePostalCode(order.shippingAddress.zip, shippingCountryCode),
          shippingCountry: shippingCountryCode,
          currency: order.currency,
          subtotalAmount: String(calculatedSubtotal.toFixed(2)),
          totalAmount: String(order.totalAmount || calculatedTotal.toFixed(2)),
          taxAmount: String(calculatedTax.toFixed(2)),
          status: (() => {
            const raw = order.rawPayload as any
            if (raw?.cancelled_at) return 'cancelled'
            if (
              order.fulfillmentType === 'FBA' ||
              raw?.rawOrder?.OrderStatus === 'Shipped' ||
              raw?.fulfillment_status === 'fulfilled' ||
              raw?.closed_at != null ||
              raw?.order_state === 'SHIPPED' ||
              raw?.order_state === 'RECEIVED'
            ) {
              return 'shipped'
            }
            return 'pending'
          })(),
          rawPayload: order.shippingAddress.state
            ? (order.rawPayload && typeof order.rawPayload === 'object' && !Array.isArray(order.rawPayload)
                ? { ...(order.rawPayload as Record<string, unknown>), shippingState: order.shippingAddress.state }
                : order.rawPayload)
            : order.rawPayload,
          customerNumber,
          deliveryNoteNumber,
        })
        .returning({ id: orders.id })

      if (!inserted) return
      newOrderId = inserted.id
      affected++

      // Insert Order Items
      if (calculatedItems.length > 0) {
        await tx.insert(orderItems).values(
          calculatedItems.map((item, index) => {
            return {
              orderId: inserted.id,
              companyId,
              position: index.toString(),
              sku: item.sku,
              asin: item.asin,
              title: item.title,
              quantity: item.quantity.toString(),
              unitPrice: item.netUnitPrice.toFixed(4), // Store with more precision to avoid rounding errors
              taxRate: item.appliedRate.toString(),
            }
          })
        )
        
        // Deduct stock for each item (matching direct SKU or via productMappings)
        for (const item of order.items) {
          if (!item.sku || item.sku === 'N/A' || item.sku === 'UNKNOWN' || isAuxiliaryItem(item.sku)) continue;
          const candidates = normalizeMarketplaceSku(item.sku)
          if ((item as any).asin && !candidates.includes((item as any).asin)) {
            candidates.push((item as any).asin)
          }
          
          await tx.execute(sql`
            UPDATE ${products}
            SET current_stock = GREATEST(0, current_stock - ${item.quantity})
            WHERE company_id = ${companyId}
              AND (
                sku IN (${sql.join(candidates.map(s => sql`${s}`), sql`, `)})
                OR id IN (
                  SELECT product_id FROM ${productMappings}
                  WHERE company_id = ${companyId}
                    AND (
                      marketplace_sku IN (${sql.join(candidates.map(s => sql`${s}`), sql`, `)})
                      OR marketplace_product_id IN (${sql.join(candidates.map(s => sql`${s}`), sql`, `)})
                    )
                )
              )
          `);
        }
      }
    })

    // ── Step 3: Generate or download invoice + delivery note AFTER the transaction is committed ────────
    // This avoids holding a DB lock during expensive PDF generation + S3 upload.
    if (newOrderId) {
      // 1. Always generate or download delivery note
      await generateOrDownloadDeliveryNote(newOrderId, companyId, adapter)
      
      // 2. Trigger pushUpdatesToMarketplaces for the updated stock
      const rawUpdates = order.items
        .filter(i => {
          const upper = (i.sku || '').trim().toUpperCase()
          return i.sku && upper !== 'N/A' && upper !== 'UNKNOWN' && upper !== 'SHIPPING' && upper !== 'DISCOUNT'
        })
        .map(i => i.sku as string)

      if (rawUpdates.length > 0) {
        // Fetch current stock from db to pass to pushUpdatesToMarketplaces
        const skus = Array.from(new Set(rawUpdates.flatMap(s => normalizeMarketplaceSku(s))))
        const updatedProducts = await db
          .select({ sku: products.sku, currentStock: products.currentStock })
          .from(products)
          .where(
            and(
              eq(products.companyId, companyId),
              sql`(${inArray(products.sku, skus)} OR ${products.id} IN (
                SELECT product_id FROM ${productMappings}
                WHERE company_id = ${companyId}
                  AND (marketplace_sku IN (${sql.join(skus.map(s => sql`${s}`), sql`, `)}) OR marketplace_product_id IN (${sql.join(skus.map(s => sql`${s}`), sql`, `)}))
              ))`
            )
          )

        const stockUpdates = updatedProducts.map(p => ({
          sku: p.sku,
          stock: parseFloat(p.currentStock?.toString() || '0')
        }))

        if (stockUpdates.length > 0) {
          await pushUpdatesToMarketplaces(companyId, stockUpdates).catch(e => {
            console.error(`[Worker] Failed to push stock updates after order ${newOrderId}:`, e)
          })
        }
      }
    }
  }

  return { checked: normalizedOrders.length, affected }
}
