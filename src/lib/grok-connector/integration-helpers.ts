import { and, desc, eq, gt, gte, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { productMappings, syncJobs, unmappedMarketplaceProducts } from '@/db/schema/products'
import { formatMarketplaceName, getShopifyStoreName } from '@/lib/marketplaces'
import { formatChannelDisplayName } from '@/lib/pricing-rules'
import { getAdapterForIntegration } from '@/workers/marketplace-sync'

export const SHIPPING_CARRIER_TYPES = new Set(['dhl', 'hermes', 'dpd'])
const STALE_IMPORT_TIMEOUT_MS = 120_000

export interface IntegrationLike {
  id: string
  type: string
  isActive: boolean
  environment?: string | null
  metadata?: unknown
}

export interface DescribedIntegration {
  id: string
  type: string
  displayName: string
  marketplace: string
}

export function isUuid(val: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)
}

export function isSalesChannelIntegration(integration: { type: string }): boolean {
  return !SHIPPING_CARRIER_TYPES.has(integration.type.toLowerCase())
}

function normalizeChannelToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function describeIntegration<T extends IntegrationLike>(
  integration: T,
  allIntegrations?: IntegrationLike[]
): DescribedIntegration {
  const { marketplace } = formatChannelDisplayName(integration)
  const displayName = formatMarketplaceName(integration, allIntegrations)

  return {
    id: integration.id,
    type: integration.type,
    displayName,
    marketplace,
  }
}

export type IntegrationMatchResult<T extends IntegrationLike> =
  | {
      ok: true
      filtered: boolean
      matched: T[]
      tokens: string[]
    }
  | {
      ok: false
      error: string
      availableIntegrations: DescribedIntegration[]
    }

/**
 * Matches an optional `integrations` filter (array of UUIDs, channel types, canonical marketplace
 * names like "limango", or display names like "About You") against active sales integrations.
 * When omitted or empty, returns all sales channel integrations unfiltered.
 */
export function matchIntegrationsFilter<T extends IntegrationLike>(
  activeIntegrations: T[],
  integrationsFilter: unknown
): IntegrationMatchResult<T> {
  const salesIntegrations = activeIntegrations.filter(isSalesChannelIntegration)
  const availableIntegrations = salesIntegrations.map((int) =>
    describeIntegration(int, salesIntegrations)
  )

  if (integrationsFilter === undefined || integrationsFilter === null) {
    return { ok: true, filtered: false, matched: salesIntegrations, tokens: [] }
  }

  let rawTokens: string[]
  if (typeof integrationsFilter === 'string') {
    const trimmed = integrationsFilter.trim()
    if (!trimmed) {
      return { ok: true, filtered: false, matched: salesIntegrations, tokens: [] }
    }
    rawTokens = [trimmed]
  } else if (Array.isArray(integrationsFilter)) {
    if (integrationsFilter.length === 0) {
      return { ok: true, filtered: false, matched: salesIntegrations, tokens: [] }
    }
    const invalid = integrationsFilter.some(
      (item) => typeof item !== 'string' || item.trim().length === 0
    )
    if (invalid) {
      return {
        ok: false,
        error:
          "Each entry in 'integrations' must be a non-empty string (integration UUID, channel type, or display name).",
        availableIntegrations,
      }
    }
    rawTokens = integrationsFilter.map((item) => item.trim())
  } else {
    return {
      ok: false,
      error: "'integrations' must be an array of integration IDs or channel names/types.",
      availableIntegrations,
    }
  }

  const candidateIndex = salesIntegrations.map((int) => {
    const { displayName: ruleDisplayName, marketplace } = formatChannelDisplayName(int)
    const formattedName = formatMarketplaceName(int, salesIntegrations)
    const meta = (int.metadata && typeof int.metadata === 'object' ? int.metadata : {}) as Record<
      string,
      unknown
    >
    const customName = typeof meta.customName === 'string' ? meta.customName.trim() : ''
    const shopifyName = int.type === 'shopify' ? getShopifyStoreName(int) || '' : ''

    const rawAliases = [
      int.type,
      marketplace,
      ruleDisplayName,
      formattedName,
      customName,
      shopifyName,
    ].filter((v) => typeof v === 'string' && v.trim().length > 0)

    const exactLower = new Set(rawAliases.map((v) => v.trim().toLowerCase()))
    const normalized = new Set(rawAliases.map(normalizeChannelToken).filter(Boolean))

    return { integration: int, exactLower, normalized }
  })

  const matchedById = new Map<string, T>()
  const unmatchedTokens: string[] = []

  for (const token of rawTokens) {
    const tokenLower = token.toLowerCase()
    const tokenNorm = normalizeChannelToken(token)
    let tokenMatched = false

    for (const candidate of candidateIndex) {
      const isHit = isUuid(token)
        ? candidate.integration.id.toLowerCase() === tokenLower
        : candidate.exactLower.has(tokenLower) ||
          (tokenNorm.length > 0 && candidate.normalized.has(tokenNorm))

      if (isHit) {
        matchedById.set(candidate.integration.id, candidate.integration)
        tokenMatched = true
      }
    }

    if (!tokenMatched) {
      unmatchedTokens.push(token)
    }
  }

  if (unmatchedTokens.length > 0) {
    const availableText =
      availableIntegrations.length > 0
        ? availableIntegrations
            .map((i) => `${i.displayName} (id=${i.id}, type=${i.type}, marketplace=${i.marketplace})`)
            .join('; ')
        : 'none'
    return {
      ok: false,
      error: `No active sales channel integration matched: ${unmatchedTokens
        .map((t) => `'${t}'`)
        .join(', ')}. Available active integrations: ${availableText}`,
      availableIntegrations,
    }
  }

  return {
    ok: true,
    filtered: true,
    matched: Array.from(matchedById.values()),
    tokens: rawTokens,
  }
}

export async function resolveSalesIntegrationsForFilter(
  companyId: string,
  integrationsFilter: unknown
): Promise<IntegrationMatchResult<typeof marketplaceIntegrations.$inferSelect>> {
  const activeIntegrations = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, companyId),
        eq(marketplaceIntegrations.isActive, true)
      )
    )

  return matchIntegrationsFilter(activeIntegrations, integrationsFilter)
}

export type SingleIntegrationResolveResult =
  | {
      ok: true
      integration: typeof marketplaceIntegrations.$inferSelect
      described: DescribedIntegration
    }
  | {
      ok: false
      error: string
      candidates?: DescribedIntegration[]
    }

/**
 * Resolves a single integration for import or status lookup by UUID, channel type, or display name.
 * When `allowInactive` is true and a UUID is supplied, inactive integrations are still returned
 * (useful for reading historical import status).
 */
export async function resolveSingleIntegration(
  companyId: string,
  identifier: string,
  options: { allowInactive?: boolean } = {}
): Promise<SingleIntegrationResolveResult> {
  const trimmed = identifier.trim()
  if (!trimmed) {
    return { ok: false, error: "Parameter 'integrationId' is required." }
  }

  if (isUuid(trimmed)) {
    const [found] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, companyId),
          eq(marketplaceIntegrations.id, trimmed)
        )
      )
      .limit(1)

    if (!found) {
      return { ok: false, error: `Integration '${trimmed}' not found.` }
    }
    if (!isSalesChannelIntegration(found)) {
      return {
        ok: false,
        error: `Integration '${trimmed}' (${found.type}) is a shipping carrier and does not support marketplace listing imports.`,
      }
    }
    if (!found.isActive && !options.allowInactive) {
      return {
        ok: false,
        error: `Integration '${trimmed}' (${found.type}) is inactive. Activate it before importing listings.`,
      }
    }

    return {
      ok: true,
      integration: found,
      described: describeIntegration(found),
    }
  }

  const allIntegrations = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      options.allowInactive
        ? eq(marketplaceIntegrations.companyId, companyId)
        : and(
            eq(marketplaceIntegrations.companyId, companyId),
            eq(marketplaceIntegrations.isActive, true)
          )
    )

  const matchRes = matchIntegrationsFilter(allIntegrations, [trimmed])
  if (!matchRes.ok) {
    return { ok: false, error: matchRes.error }
  }

  if (matchRes.matched.length > 1) {
    const candidates = matchRes.matched.map((int) => describeIntegration(int, matchRes.matched))
    return {
      ok: false,
      error: `Multiple integrations matched '${trimmed}'. Please specify an exact integrationId UUID from list_integrations.`,
      candidates,
    }
  }

  const integration = matchRes.matched[0]
  return {
    ok: true,
    integration,
    described: describeIntegration(integration, allIntegrations),
  }
}

interface MetaSyncStatus {
  isRunning?: boolean
  status?: string
  message?: string
  progress?: number
  total?: number
  lastUpdated?: number
}

function getMetaSyncStatus(metadata: unknown): MetaSyncStatus | null {
  if (!metadata || typeof metadata !== 'object') return null
  const raw = (metadata as Record<string, unknown>).syncStatus
  if (!raw || typeof raw !== 'object') return null
  return raw as MetaSyncStatus
}

export interface ImportQueueAdapter {
  add: (name: string, data: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>
  getJob: (jobId: string) => Promise<{
    getState: () => Promise<string>
    failedReason?: string
  } | null>
}

async function defaultGetQueue(): Promise<{ queue: ImportQueueAdapter; queueName: string }> {
  const { getProductSyncQueue, QUEUE_PRODUCT_SYNC } = await import('@/workers/product-sync')
  return {
    queue: getProductSyncQueue() as unknown as ImportQueueAdapter,
    queueName: QUEUE_PRODUCT_SYNC,
  }
}

export async function triggerMarketplaceImportJob(params: {
  companyId: string
  integrationIdentifier: string
  getQueue?: () => Promise<{ queue: ImportQueueAdapter; queueName: string }>
}): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }> {
  const resolved = await resolveSingleIntegration(params.companyId, params.integrationIdentifier, {
    allowInactive: false,
  })
  if (!resolved.ok) {
    return {
      success: false,
      error: resolved.error,
      ...(resolved.candidates ? { data: { candidates: resolved.candidates } } : {}),
    }
  }

  const { integration, described } = resolved
  const adapter = getAdapterForIntegration(integration)
  if (!adapter || !adapter.fetchProducts) {
    return {
      success: false,
      error: `Marketplace integration '${described.displayName}' (${integration.type}) is missing credentials or does not support product listing imports.`,
    }
  }

  const existingStatus = getMetaSyncStatus(integration.metadata)
  if (
    existingStatus?.isRunning &&
    typeof existingStatus.lastUpdated === 'number' &&
    Date.now() - existingStatus.lastUpdated < STALE_IMPORT_TIMEOUT_MS
  ) {
    const [activeJob] = await db
      .select({ id: syncJobs.id })
      .from(syncJobs)
      .where(
        and(
          eq(syncJobs.companyId, params.companyId),
          eq(syncJobs.type, 'marketplace_import'),
          sql`${syncJobs.params}->>'integrationId' = ${integration.id}`
        )
      )
      .orderBy(desc(syncJobs.startedAt))
      .limit(1)

    return {
      success: false,
      error: `An import is already running for ${described.displayName}. Check progress with get_marketplace_import_status.`,
      data: {
        integrationId: integration.id,
        jobId: activeJob?.id || null,
        syncStatus: existingStatus,
      },
    }
  }

  const startedAt = new Date()
  const jobId = `import_${integration.id}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`
  const initialSyncStatus = {
    isRunning: true,
    status: 'starting',
    message: 'Import wird im Hintergrund gestartet...',
    progress: 0,
    total: 0,
    lastUpdated: startedAt.getTime(),
  }

  await db
    .update(marketplaceIntegrations)
    .set({
      metadata: sql`jsonb_set(COALESCE(${marketplaceIntegrations.metadata}, '{}'::jsonb), '{syncStatus}', ${JSON.stringify(initialSyncStatus)}::jsonb, true)`,
    })
    .where(eq(marketplaceIntegrations.id, integration.id))

  await db.insert(syncJobs).values({
    id: jobId,
    companyId: params.companyId,
    type: 'marketplace_import',
    status: 'queued',
    params: {
      integrationId: integration.id,
      marketplace: integration.type,
      canonicalMarketplace: described.marketplace,
      displayName: described.displayName,
    },
    startedAt,
  })

  try {
    const queueProvider = params.getQueue || defaultGetQueue
    const { queue, queueName } = await queueProvider()
    await queue.add(
      `${queueName}-${params.companyId}-${integration.id}`,
      {
        companyId: params.companyId,
        integrationId: integration.id,
        action: 'import',
        syncJobId: jobId,
      },
      {
        jobId,
        removeOnComplete: { age: 3600, count: 100 },
        removeOnFail: false,
      }
    )
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Failed to enqueue import job'
    const errorStatus = {
      isRunning: false,
      status: 'error',
      message: `Fehler beim Starten des Imports: ${errMsg}`,
      progress: 0,
      total: 0,
      lastUpdated: Date.now(),
    }
    await db
      .update(marketplaceIntegrations)
      .set({
        metadata: sql`jsonb_set(COALESCE(${marketplaceIntegrations.metadata}, '{}'::jsonb), '{syncStatus}', ${JSON.stringify(errorStatus)}::jsonb, true)`,
      })
      .where(eq(marketplaceIntegrations.id, integration.id))
      .catch(() => {})

    await db
      .update(syncJobs)
      .set({
        status: 'failed',
        errorMessage: errMsg,
        completedAt: new Date(),
      })
      .where(eq(syncJobs.id, jobId))
      .catch(() => {})

    return {
      success: false,
      error: `Failed to queue marketplace import: ${errMsg}`,
      data: { jobId, integrationId: integration.id, status: 'failed' },
    }
  }

  return {
    success: true,
    data: {
      jobId,
      integrationId: integration.id,
      marketplace: integration.type,
      canonicalMarketplace: described.marketplace,
      displayName: described.displayName,
      status: 'queued',
      syncStatus: initialSyncStatus,
      message: `Marketplace product import queued for ${described.displayName}. Poll get_marketplace_import_status or get_sync_status with jobId '${jobId}' to read progress and results.`,
    },
  }
}

export interface ReconcileImportStatusInput {
  job: typeof syncJobs.$inferSelect | null
  integration: typeof marketplaceIntegrations.$inferSelect
  described: DescribedIntegration
  bullmqState: string | null
  bullmqFailedReason: string | null
  listings: {
    unmappedCount: number
    blockedCount: number
    mappedCount: number
    upsertedUnmappedSinceStart: number | null
    newlyAddedUnmappedSinceStart: number | null
  }
  isSupersededByNewerJob?: boolean
  now?: number
}

export interface ReconciledImportStatus {
  data: {
    jobId: string | null
    type: 'marketplace_import'
    integrationId: string
    marketplace: string
    canonicalMarketplace: string
    displayName: string
    status: 'idle' | 'queued' | 'running' | 'completed' | 'failed'
    stage: string
    isRunning: boolean
    progress: number
    total: number
    progressPercent: number
    message: string | null
    errorMessage: string | null
    result: Record<string, unknown> | null
    listings: {
      unmappedCount: number
      blockedCount: number
      mappedCount: number
    }
    startedAt: Date | null
    completedAt: Date | null
    lastUpdated: Date | null
  }
  syncJobUpdate?: Partial<typeof syncJobs.$inferInsert>
  metadataSyncStatusUpdate?: Record<string, unknown>
}

function buildFailedImportReconcile(params: {
  job: typeof syncJobs.$inferSelect | null
  integration: typeof marketplaceIntegrations.$inferSelect
  described: DescribedIntegration
  baseListings: { unmappedCount: number; blockedCount: number; mappedCount: number }
  errorMsg: string
  progress: number
  total: number
  completedAt: Date
  updateMeta: boolean
  metaTimestamp: number
}): ReconciledImportStatus {
  const { job, integration, described, baseListings, errorMsg, progress, total, completedAt } = params
  return {
    data: {
      jobId: job?.id || null,
      type: 'marketplace_import',
      integrationId: integration.id,
      marketplace: integration.type,
      canonicalMarketplace: described.marketplace,
      displayName: described.displayName,
      status: 'failed',
      stage: 'error',
      isRunning: false,
      progress,
      total,
      progressPercent: 0,
      message: errorMsg,
      errorMessage: errorMsg,
      result: null,
      listings: baseListings,
      startedAt: job?.startedAt || null,
      completedAt,
      lastUpdated: completedAt,
    },
    ...(params.updateMeta
      ? {
          metadataSyncStatusUpdate: {
            isRunning: false,
            status: 'error',
            message: errorMsg,
            progress,
            total,
            lastUpdated: params.metaTimestamp,
          },
        }
      : {}),
    ...(job && job.status !== 'failed'
      ? {
          syncJobUpdate: {
            status: 'failed',
            errorMessage: errorMsg,
            completedAt,
          },
        }
      : {}),
  }
}

/**
 * Pure status reconciliation across `syncJobs`, `integration.metadata.syncStatus`, BullMQ job state,
 * and live `unmapped_marketplace_products` / `product_mappings` counts.
 * Works both when an updated worker writes directly to `syncJobs` and when an older worker only
 * updates `integration.metadata.syncStatus`.
 */
export function reconcileImportStatus(input: ReconcileImportStatusInput): ReconciledImportStatus {
  const {
    job,
    integration,
    described,
    bullmqState,
    bullmqFailedReason,
    listings,
    isSupersededByNewerJob = false,
    now = Date.now(),
  } = input

  const rawMetaStatus = getMetaSyncStatus(integration.metadata)
  const jobStartedMs = job?.startedAt ? new Date(job.startedAt).getTime() : null

  // Ensure metadata.syncStatus belongs to this job (and wasn't written before this job or by a newer job)
  const metaStatusBelongsToRun =
    Boolean(rawMetaStatus) &&
    !isSupersededByNewerJob &&
    (jobStartedMs === null ||
      typeof rawMetaStatus?.lastUpdated !== 'number' ||
      rawMetaStatus.lastUpdated >= jobStartedMs - 5000)

  const metaStatus = metaStatusBelongsToRun ? rawMetaStatus : null

  const baseListings = {
    unmappedCount: listings.unmappedCount,
    blockedCount: listings.blockedCount,
    mappedCount: listings.mappedCount,
  }

  // Case 1: Job already finalized in syncJobs and metadata isn't showing a newer active run
  if (
    job &&
    (job.status === 'completed' || job.status === 'failed') &&
    (!metaStatus?.isRunning ||
      (job.completedAt &&
        typeof metaStatus?.lastUpdated === 'number' &&
        metaStatus.lastUpdated <= new Date(job.completedAt).getTime() + 5000))
  ) {
    const jobResult = (job.result && typeof job.result === 'object' ? job.result : {}) as Record<
      string,
      unknown
    >
    const totalFetched =
      typeof jobResult.totalFetched === 'number'
        ? jobResult.totalFetched
        : typeof metaStatus?.total === 'number'
        ? metaStatus.total
        : 0
    const isCompleted = job.status === 'completed'
    const progress = isCompleted ? totalFetched : metaStatus?.progress ?? 0
    const message =
      (typeof jobResult.message === 'string' ? jobResult.message : null) ||
      job.errorMessage ||
      metaStatus?.message ||
      (isCompleted ? 'Import abgeschlossen.' : 'Import fehlgeschlagen.')

    return {
      data: {
        jobId: job.id,
        type: 'marketplace_import',
        integrationId: integration.id,
        marketplace: integration.type,
        canonicalMarketplace: described.marketplace,
        displayName: described.displayName,
        status: isCompleted ? 'completed' : 'failed',
        stage: isCompleted ? 'done' : 'error',
        isRunning: false,
        progress,
        total: totalFetched,
        progressPercent: isCompleted ? 100 : 0,
        message,
        errorMessage: job.errorMessage || null,
        result: isCompleted
          ? {
              ...jobResult,
              ...baseListings,
              ...(listings.upsertedUnmappedSinceStart !== null
                ? { upsertedUnmappedSinceStart: listings.upsertedUnmappedSinceStart }
                : {}),
              ...(listings.newlyAddedUnmappedSinceStart !== null
                ? { newlyAddedUnmappedSinceStart: listings.newlyAddedUnmappedSinceStart }
                : {}),
            }
          : null,
        listings: baseListings,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        lastUpdated: metaStatus?.lastUpdated ? new Date(metaStatus.lastUpdated) : job.completedAt,
      },
    }
  }

  // Case 2: Reconcile from metadata.syncStatus (populated by product-sync worker)
  if (metaStatus) {
    const progress = typeof metaStatus.progress === 'number' ? metaStatus.progress : 0
    const total = typeof metaStatus.total === 'number' ? metaStatus.total : 0
    const lastUpdatedDate =
      typeof metaStatus.lastUpdated === 'number' ? new Date(metaStatus.lastUpdated) : null

    if (metaStatus.status === 'done' && !metaStatus.isRunning) {
      const doneMessage = metaStatus.message || `Import abgeschlossen: ${total} Produkte gefunden.`
      const resultPayload: Record<string, unknown> = {
        integrationId: integration.id,
        marketplace: integration.type,
        displayName: described.displayName,
        totalFetched: total,
        message: doneMessage,
        ...baseListings,
        ...(listings.upsertedUnmappedSinceStart !== null
          ? { upsertedUnmappedSinceStart: listings.upsertedUnmappedSinceStart }
          : {}),
        ...(listings.newlyAddedUnmappedSinceStart !== null
          ? { newlyAddedUnmappedSinceStart: listings.newlyAddedUnmappedSinceStart }
          : {}),
      }
      const completedAt = lastUpdatedDate || new Date()
      return {
        data: {
          jobId: job?.id || null,
          type: 'marketplace_import',
          integrationId: integration.id,
          marketplace: integration.type,
          canonicalMarketplace: described.marketplace,
          displayName: described.displayName,
          status: 'completed',
          stage: 'done',
          isRunning: false,
          progress: total || progress,
          total,
          progressPercent: 100,
          message: doneMessage,
          errorMessage: null,
          result: resultPayload,
          listings: baseListings,
          startedAt: job?.startedAt || null,
          completedAt,
          lastUpdated: lastUpdatedDate,
        },
        ...(job && job.status !== 'completed'
          ? {
              syncJobUpdate: {
                status: 'completed',
                result: resultPayload,
                errorMessage: null,
                completedAt,
              },
            }
          : {}),
      }
    }

    if (metaStatus.status === 'error' && !metaStatus.isRunning) {
      return buildFailedImportReconcile({
        job,
        integration,
        described,
        baseListings,
        errorMsg: metaStatus.message || 'Ein Fehler ist beim Import aufgetreten.',
        progress,
        total,
        completedAt: lastUpdatedDate || new Date(),
        updateMeta: false,
        metaTimestamp: metaStatus.lastUpdated ?? now,
      })
    }

    if (metaStatus.isRunning) {
      if (bullmqState === 'failed') {
        return buildFailedImportReconcile({
          job,
          integration,
          described,
          baseListings,
          errorMsg: bullmqFailedReason || 'Import-Job im Worker fehlgeschlagen.',
          progress,
          total,
          completedAt: new Date(now),
          updateMeta: true,
          metaTimestamp: now,
        })
      }

      const isStale =
        typeof metaStatus.lastUpdated === 'number' &&
        now - metaStatus.lastUpdated > STALE_IMPORT_TIMEOUT_MS &&
        bullmqState !== 'active' &&
        bullmqState !== 'waiting' &&
        bullmqState !== 'delayed'

      if (isStale) {
        return buildFailedImportReconcile({
          job,
          integration,
          described,
          baseListings,
          errorMsg: 'Der Import-Prozess wurde wegen Zeitüberschreitung abgebrochen (Worker Timeout).',
          progress,
          total,
          completedAt: new Date(now),
          updateMeta: true,
          metaTimestamp: now,
        })
      }

      const effectiveStatus =
        metaStatus.status === 'starting' && (bullmqState === 'waiting' || bullmqState === 'delayed')
          ? 'queued'
          : 'running'

      const progressPercent = total > 0 ? Math.min(100, Math.round((progress / total) * 100)) : 0

      return {
        data: {
          jobId: job?.id || null,
          type: 'marketplace_import',
          integrationId: integration.id,
          marketplace: integration.type,
          canonicalMarketplace: described.marketplace,
          displayName: described.displayName,
          status: effectiveStatus,
          stage: metaStatus.status || effectiveStatus,
          isRunning: true,
          progress,
          total,
          progressPercent,
          message: metaStatus.message || 'Import läuft...',
          errorMessage: null,
          result: null,
          listings: baseListings,
          startedAt: job?.startedAt || null,
          completedAt: null,
          lastUpdated: lastUpdatedDate,
        },
        ...(job && effectiveStatus === 'running' && job.status === 'queued'
          ? { syncJobUpdate: { status: 'running' } }
          : {}),
      }
    }
  }

  // Case 3: No metadata.syncStatus for this run (e.g. never imported, or superseded job)
  if (job) {
    const mappedStatus =
      job.status === 'completed'
        ? 'completed'
        : job.status === 'failed'
        ? 'failed'
        : bullmqState === 'active' || job.status === 'running'
        ? 'running'
        : 'queued'

    return {
      data: {
        jobId: job.id,
        type: 'marketplace_import',
        integrationId: integration.id,
        marketplace: integration.type,
        canonicalMarketplace: described.marketplace,
        displayName: described.displayName,
        status: mappedStatus,
        stage: mappedStatus,
        isRunning: mappedStatus === 'queued' || mappedStatus === 'running',
        progress: 0,
        total: 0,
        progressPercent: mappedStatus === 'completed' ? 100 : 0,
        message: job.errorMessage || null,
        errorMessage: job.errorMessage || null,
        result: (job.result as Record<string, unknown> | null) || null,
        listings: baseListings,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        lastUpdated: job.completedAt || job.startedAt,
      },
    }
  }

  return {
    data: {
      jobId: null,
      type: 'marketplace_import',
      integrationId: integration.id,
      marketplace: integration.type,
      canonicalMarketplace: described.marketplace,
      displayName: described.displayName,
      status: 'idle',
      stage: 'idle',
      isRunning: false,
      progress: 0,
      total: 0,
      progressPercent: 0,
      message: 'Noch kein Produkt-Import für diese Integration gestartet.',
      errorMessage: null,
      result: null,
      listings: baseListings,
      startedAt: null,
      completedAt: null,
      lastUpdated: null,
    },
  }
}

export async function resolveMarketplaceImportStatus(params: {
  companyId: string
  integrationIdentifier?: string
  jobId?: string
  existingJob?: typeof syncJobs.$inferSelect
  getQueue?: () => Promise<{ queue: ImportQueueAdapter; queueName: string }>
}): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }> {
  const { companyId } = params
  const jobIdInput = params.jobId?.trim() || undefined
  const intInput = params.integrationIdentifier?.trim() || undefined

  if (!jobIdInput && !intInput) {
    return { success: false, error: "Either 'integrationId' or 'jobId' is required." }
  }

  let job: typeof syncJobs.$inferSelect | null = params.existingJob || null
  if (!job && jobIdInput) {
    const [foundJob] = await db
      .select()
      .from(syncJobs)
      .where(and(eq(syncJobs.companyId, companyId), eq(syncJobs.id, jobIdInput)))
      .limit(1)

    if (!foundJob) {
      return { success: false, error: `Import job '${jobIdInput}' not found.` }
    }
    if (foundJob.type !== 'marketplace_import') {
      return {
        success: false,
        error: `Job '${jobIdInput}' is of type '${foundJob.type}', not a marketplace import job. Use get_sync_status instead.`,
      }
    }
    job = foundJob
  }

  const jobParams = (job?.params && typeof job.params === 'object' ? job.params : {}) as Record<
    string,
    unknown
  >
  const targetIntegrationIdentifier =
    intInput || (typeof jobParams.integrationId === 'string' ? jobParams.integrationId : undefined)
  if (!targetIntegrationIdentifier) {
    return { success: false, error: 'Could not determine integrationId for this import job.' }
  }

  const resolvedInt = await resolveSingleIntegration(companyId, targetIntegrationIdentifier, {
    allowInactive: true,
  })
  if (!resolvedInt.ok) {
    return {
      success: false,
      error: resolvedInt.error,
      ...(resolvedInt.candidates ? { data: { candidates: resolvedInt.candidates } } : {}),
    }
  }

  const { integration, described } = resolvedInt

  if (!job) {
    const [latestJob] = await db
      .select()
      .from(syncJobs)
      .where(
        and(
          eq(syncJobs.companyId, companyId),
          eq(syncJobs.type, 'marketplace_import'),
          sql`${syncJobs.params}->>'integrationId' = ${integration.id}`
        )
      )
      .orderBy(desc(syncJobs.startedAt))
      .limit(1)

    job = latestJob || null
  }

  // Check if a newer marketplace_import job superseded the requested job
  let isSupersededByNewerJob = false
  if (job) {
    const [newerJob] = await db
      .select({ id: syncJobs.id })
      .from(syncJobs)
      .where(
        and(
          eq(syncJobs.companyId, companyId),
          eq(syncJobs.type, 'marketplace_import'),
          sql`${syncJobs.params}->>'integrationId' = ${integration.id}`,
          gt(syncJobs.startedAt, job.startedAt)
        )
      )
      .limit(1)
    isSupersededByNewerJob = Boolean(newerJob)
  }

  const [[unmappedRow], [blockedRow], [mappedRow]] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(unmappedMarketplaceProducts)
      .where(
        and(
          eq(unmappedMarketplaceProducts.companyId, companyId),
          eq(unmappedMarketplaceProducts.integrationId, integration.id),
          eq(unmappedMarketplaceProducts.isBlocked, false)
        )
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(unmappedMarketplaceProducts)
      .where(
        and(
          eq(unmappedMarketplaceProducts.companyId, companyId),
          eq(unmappedMarketplaceProducts.integrationId, integration.id),
          eq(unmappedMarketplaceProducts.isBlocked, true)
        )
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(productMappings)
      .where(
        and(
          eq(productMappings.companyId, companyId),
          eq(productMappings.integrationId, integration.id)
        )
      ),
  ])

  let upsertedUnmappedSinceStart: number | null = null
  let newlyAddedUnmappedSinceStart: number | null = null
  if (job?.startedAt) {
    const [[upsertedRow], [createdRow]] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(unmappedMarketplaceProducts)
        .where(
          and(
            eq(unmappedMarketplaceProducts.companyId, companyId),
            eq(unmappedMarketplaceProducts.integrationId, integration.id),
            gte(unmappedMarketplaceProducts.updatedAt, job.startedAt)
          )
        ),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(unmappedMarketplaceProducts)
        .where(
          and(
            eq(unmappedMarketplaceProducts.companyId, companyId),
            eq(unmappedMarketplaceProducts.integrationId, integration.id),
            gte(unmappedMarketplaceProducts.createdAt, job.startedAt)
          )
        ),
    ])
    upsertedUnmappedSinceStart = upsertedRow?.count ?? 0
    newlyAddedUnmappedSinceStart = createdRow?.count ?? 0
  }

  const rawMetaStatus = getMetaSyncStatus(integration.metadata)
  const metaAlreadyTerminal =
    Boolean(rawMetaStatus) &&
    !isSupersededByNewerJob &&
    !rawMetaStatus?.isRunning &&
    (rawMetaStatus?.status === 'done' || rawMetaStatus?.status === 'error') &&
    (!job?.startedAt ||
      typeof rawMetaStatus?.lastUpdated !== 'number' ||
      rawMetaStatus.lastUpdated >= new Date(job.startedAt).getTime() - 5000)

  let bullmqState: string | null = null
  let bullmqFailedReason: string | null = null
  if (job?.id && (job.status === 'queued' || job.status === 'running') && !metaAlreadyTerminal) {
    try {
      const queueProvider = params.getQueue || defaultGetQueue
      const { queue } = await queueProvider()
      const bullmqJob = await Promise.race([
        queue.getJob(job.id),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ])
      if (bullmqJob) {
        bullmqState = await Promise.race([
          bullmqJob.getState(),
          new Promise<string>((resolve) => setTimeout(() => resolve('unknown'), 1500)),
        ])
        if (bullmqState === 'unknown') bullmqState = null
        bullmqFailedReason = bullmqJob.failedReason || null
      }
    } catch {
      // Redis lookup is best-effort; DB status remains authoritative
    }
  }

  const reconciled = reconcileImportStatus({
    job,
    integration,
    described,
    bullmqState,
    bullmqFailedReason,
    listings: {
      unmappedCount: unmappedRow?.count ?? 0,
      blockedCount: blockedRow?.count ?? 0,
      mappedCount: mappedRow?.count ?? 0,
      upsertedUnmappedSinceStart,
      newlyAddedUnmappedSinceStart,
    },
    isSupersededByNewerJob,
  })

  if (reconciled.metadataSyncStatusUpdate) {
    await db
      .update(marketplaceIntegrations)
      .set({
        metadata: sql`jsonb_set(COALESCE(${marketplaceIntegrations.metadata}, '{}'::jsonb), '{syncStatus}', ${JSON.stringify(reconciled.metadataSyncStatusUpdate)}::jsonb, true)`,
      })
      .where(eq(marketplaceIntegrations.id, integration.id))
      .catch(() => {})
  }

  if (job?.id && reconciled.syncJobUpdate) {
    await db
      .update(syncJobs)
      .set(reconciled.syncJobUpdate)
      .where(and(eq(syncJobs.id, job.id), eq(syncJobs.companyId, companyId)))
      .catch(() => {})
  }

  return {
    success: true,
    data: reconciled.data,
  }
}
