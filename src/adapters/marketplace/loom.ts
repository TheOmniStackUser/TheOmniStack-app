import crypto from 'crypto'
import type { MarketplaceAdapter, MarketplaceProduct, NormalizedOrder } from './base'
import { LoomApiClient, type LoomCarrier, type LoomInventoryRecord, type LoomOrder, type LoomOrderLine, type LoomRefundReason } from '@/lib/loom-client'
import {
  formatLoomDisplayName,
  formatLoomUtcTimestamp,
  getLoomOrderMarketplaceKey,
  resolveLoomConfigFromIntegration,
  type LoomIntegrationConfig,
} from '@/lib/loom-config'

export interface LoomAdapterOptions {
  client?: LoomApiClient
  sleepFn?: (ms: number) => Promise<void>
  acceptRefetchDelayMs?: number
  bulkPollIntervalMs?: number
  bulkMaxWaitMs?: number
  skipMetadataPersist?: boolean
}

const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function extractLocalizedTitle(raw: any, localePriority: string[]): string | null {
  if (!raw) return null
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (typeof raw === 'object') {
    for (const loc of localePriority) {
      const val = raw[loc]
      if (typeof val === 'string' && val.trim()) return val.trim()
    }
    for (const val of Object.values(raw)) {
      if (typeof val === 'string' && val.trim()) return val.trim()
    }
  }
  return null
}

function getPreferredLocalesForShop(shopCode: string): string[] {
  switch (shopCode.toUpperCase()) {
    case 'DE':
      return ['de_de', 'en_gb']
    case 'NL':
      return ['nl_nl', 'en_gb']
    case 'TBD':
      return ['nl_nl_tbd', 'nl_nl', 'en_gb']
    case 'VD':
      return ['nl_nl_vd', 'nl_nl', 'en_gb']
    case 'SE':
      return ['sv_se', 'en_gb']
    default:
      return ['de_de', 'en_gb', 'nl_nl', 'sv_se']
  }
}

function buildTrackingUrl(carrier: string, trackingNumber: string): string | undefined {
  const clean = trackingNumber.trim()
  if (!clean) return undefined
  const lower = carrier.toLowerCase()
  if (lower.includes('dhl')) {
    return `https://www.dhl.de/de/privatkunden/pakete-empfangen/verfolgen.html?piececode=${encodeURIComponent(clean)}`
  }
  if (lower.includes('hermes')) {
    return `https://www.myhermes.de/empfangen/sendungsverfolgung/sendungsinformation/#${encodeURIComponent(clean)}`
  }
  if (lower.includes('dpd')) {
    return `https://tracking.dpd.de/status/de_DE/parcel/${encodeURIComponent(clean)}`
  }
  if (lower.includes('gls')) {
    return `https://www.gls-pakete.de/sendungsverfolgung?match=${encodeURIComponent(clean)}`
  }
  if (lower.includes('ups')) {
    return `https://www.ups.com/track?loc=de_DE&tracknum=${encodeURIComponent(clean)}`
  }
  return undefined
}

function normalizeLoomTaxRate(taxes?: LoomOrderLine['taxes']): number | undefined {
  if (!Array.isArray(taxes) || taxes.length === 0) return undefined
  const rate = taxes[0]?.rate
  if (typeof rate !== 'number' || isNaN(rate) || rate < 0) return undefined
  return rate > 1 ? rate / 100 : rate
}

function resolveLoomLineUnitPrice(line: LoomOrderLine): number {
  const qty = Math.max(1, Number(line.quantity || 1))
  const linePrice = typeof line.line_price === 'number' ? line.line_price : Number(line.line_price)
  const totalLinePrice = typeof line.total_line_price === 'number' ? line.total_line_price : Number(line.total_line_price)

  if (Number.isFinite(linePrice) && linePrice > 0) {
    if (Number.isFinite(totalLinePrice) && totalLinePrice > 0 && qty > 1) {
      // Handle both conventions seen in Loom examples: line_price as unit price OR total line price
      if (Math.abs(linePrice - totalLinePrice) < 0.05 && Math.abs(linePrice * qty - totalLinePrice) > 0.05) {
        return Number((totalLinePrice / qty).toFixed(4))
      }
    }
    return linePrice
  }

  if (Number.isFinite(totalLinePrice) && totalLinePrice > 0) {
    return Number((totalLinePrice / qty).toFixed(4))
  }

  return 0
}

export class LoomAdapter implements MarketplaceAdapter {
  readonly marketplace: string
  readonly config: LoomIntegrationConfig
  public hasPendingAcceptances?: boolean = false

  private readonly client: LoomApiClient
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly acceptRefetchDelayMs: number
  private readonly bulkPollIntervalMs: number
  private readonly bulkMaxWaitMs: number
  private readonly skipMetadataPersist: boolean

  private carriersCache: LoomCarrier[] | null = null
  private carriersCacheAt = 0
  private reasonsCache = new Map<string, { data: LoomRefundReason[]; fetchedAt: number }>()

  constructor(
    private readonly integration: {
      id: string
      companyId?: string
      type?: string
      sellerId?: string | null
      apiKey?: string | null
      environment?: string | null
      metadata?: any
    },
    options?: LoomAdapterOptions
  ) {
    this.config = resolveLoomConfigFromIntegration(integration)
    this.marketplace = getLoomOrderMarketplaceKey(integration)
    this.client =
      options?.client ||
      new LoomApiClient({
        baseUrl: this.config.baseUrl,
        apiKey: this.config.apiKey,
      })
    this.sleepFn = options?.sleepFn || DEFAULT_SLEEP
    this.acceptRefetchDelayMs = options?.acceptRefetchDelayMs ?? 2500
    this.bulkPollIntervalMs = options?.bulkPollIntervalMs ?? 5000
    this.bulkMaxWaitMs = options?.bulkMaxWaitMs ?? 120000
    this.skipMetadataPersist = options?.skipMetadataPersist ?? false

    if (this.config.cachedCarriers && this.config.lastCarrierSyncAt) {
      const parsed = Date.parse(this.config.lastCarrierSyncAt)
      if (!isNaN(parsed)) {
        this.carriersCache = this.config.cachedCarriers
        this.carriersCacheAt = parsed
      }
    }
  }

  private async persistLoomMetadataPatch(patch: Record<string, any>) {
    if (this.skipMetadataPersist || !this.integration.id) return
    try {
      const { db } = await import('@/db/client')
      const { marketplaceIntegrations } = await import('@/db/schema/integrations')
      const { eq, sql } = await import('drizzle-orm')

      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue
        const jsonVal = JSON.stringify(value)
        await db
          .update(marketplaceIntegrations)
          .set({
            metadata: sql`jsonb_set(
              jsonb_set(COALESCE(${marketplaceIntegrations.metadata}, '{}'::jsonb), '{loom}', COALESCE(${marketplaceIntegrations.metadata}->'loom', '{}'::jsonb), true),
              ARRAY['loom', ${key}],
              ${jsonVal}::jsonb,
              true
            )`,
          })
          .where(eq(marketplaceIntegrations.id, this.integration.id))
      }
    } catch (err) {
      console.warn(`[LoomAdapter:${this.marketplace}] Failed to persist metadata patch:`, err)
    }
  }

  // ─── Carriers & Reasons Lookups ─────────────────────────────────────────────

  async getSupportedCarriers(forceRefresh = false): Promise<LoomCarrier[]> {
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000
    if (!forceRefresh && this.carriersCache && Date.now() - this.carriersCacheAt < sevenDaysMs) {
      return this.carriersCache
    }

    const carriers = await this.client.getCarriers()
    if (carriers.length > 0) {
      this.carriersCache = carriers
      this.carriersCacheAt = Date.now()
      await this.persistLoomMetadataPatch({
        cachedCarriers: carriers.slice(0, 500),
        lastCarrierSyncAt: new Date().toISOString(),
      })
    }
    return carriers
  }

  async resolveCarrierCode(carrierInput: string, countryCode?: string): Promise<string> {
    const raw = (carrierInput || 'DHL').trim()
    const lower = raw.toLowerCase()
    const destCountry = (countryCode || this.config.shopCode || 'DE').toUpperCase()

    let carriers: LoomCarrier[] = []
    try {
      carriers = await this.getSupportedCarriers()
    } catch (err) {
      console.warn(`[LoomAdapter:${this.marketplace}] Could not fetch carriers from GET /v1/carriers:`, err)
    }

    if (carriers.length > 0) {
      // 1. Exact code match (case-insensitive)
      const exactCode = carriers.find((c) => c.code.toLowerCase() === lower)
      if (exactCode) return exactCode.code

      // 2. Country-aware preferred candidates
      const candidates: string[] = []
      if (lower === 'dhl') {
        if (destCountry === 'DE' || destCountry === 'DEU') candidates.push('DHL_DE', 'DHLDE', 'DHL_PAKET', 'DHL')
        else if (destCountry === 'NL' || destCountry === 'NLD') candidates.push('DHL_NL', 'DHL_DE', 'DHL')
        else if (destCountry === 'SE' || destCountry === 'SWE') candidates.push('DHL_SE', 'DHL_FREIGHT_SE', 'DHL')
        else if (destCountry === 'GB' || destCountry === 'GBR') candidates.push('DHL_UK', 'DHL')
        else candidates.push(`DHL_${destCountry}`, 'DHL_DE', 'DHL')
      } else if (lower === 'hermes') {
        if (destCountry === 'DE' || destCountry === 'DEU') candidates.push('HERMES_DE', 'hermes-de', 'HERMES_GER', 'HERMES')
        else if (destCountry === 'GB' || destCountry === 'GBR') candidates.push('HERMES_UK', 'EVRI', 'HERMES')
        else candidates.push('HERMES_DE', 'HERMES')
      } else if (lower === 'dpd') {
        if (destCountry === 'DE' || destCountry === 'DEU') candidates.push('DPD_DE', 'dpdGermany', 'DPD_CLASSIC', 'DPD')
        else if (destCountry === 'NL' || destCountry === 'NLD') candidates.push('DPD_NL', 'dpd_nl', 'DPD')
        else if (destCountry === 'BE' || destCountry === 'BEL') candidates.push('DPD_BE', 'dpd_be', 'DPD')
        else if (destCountry === 'GB' || destCountry === 'GBR') candidates.push('DPD_UK', 'DPD')
        else candidates.push(`DPD_${destCountry}`, 'DPD_DE', 'DPD')
      } else if (lower === 'gls') {
        candidates.push(`GLS_${destCountry}`, 'GLS_DE', 'GLS')
      } else if (lower === 'ups') {
        candidates.push(`UPS_${destCountry}`, 'UPS')
      }

      for (const candidate of candidates) {
        const match = carriers.find((c) => c.code.toLowerCase() === candidate.toLowerCase())
        if (match) return match.code
      }

      // 3. Exact name match
      const exactName = carriers.find((c) => c.name.toLowerCase() === lower)
      if (exactName) return exactName.code

      // 4. Contains match (preferring destination country token if available)
      const containing = carriers.filter(
        (c) => c.code.toLowerCase().includes(lower) || c.name.toLowerCase().includes(lower)
      )
      if (containing.length > 0) {
        const withCountry = containing.find(
          (c) =>
            c.code.toUpperCase().includes(`_${destCountry}`) ||
            c.code.toUpperCase().endsWith(destCountry) ||
            c.name.toUpperCase().includes(destCountry)
        )
        return (withCountry || containing[0]).code
      }
    }

    return raw.toUpperCase()
  }

  async getReasons(action: 'refund' | 'cancel' | 'reject'): Promise<LoomRefundReason[]> {
    const cached = this.reasonsCache.get(action)
    if (cached && Date.now() - cached.fetchedAt < 3600000) {
      return cached.data
    }

    const reasons = await this.client.getReasons(action)
    if (reasons.length > 0) {
      this.reasonsCache.set(action, { data: reasons, fetchedAt: Date.now() })
    }
    return reasons
  }

  private async resolveReasonCode(action: 'refund' | 'cancel' | 'reject', hint?: string): Promise<string> {
    const reasons = await this.getReasons(action)
    if (reasons.length === 0) {
      throw new Error(`Keine gültigen ${action}-Gründe von Loom (GET /v1/reasons?action=${action}) erhalten.`)
    }

    if (hint) {
      const hintLower = hint.toLowerCase()
      const exact = reasons.find((r) => r.code.toLowerCase() === hintLower || r.name.toLowerCase() === hintLower)
      if (exact) return exact.code
      const partial = reasons.find((r) => r.name.toLowerCase().includes(hintLower) || hintLower.includes(r.name.toLowerCase()))
      if (partial) return partial.code
    }

    const preferredOrder =
      action === 'refund'
        ? ['CUSTOMER_RETURN', 'RETURNED', 'RETURN', 'OUT_OF_STOCK']
        : ['OUT_OF_STOCK', 'NO_STOCK', 'CUSTOMER_REQUEST', 'CANCELLED', 'SELLER_CANCEL']

    for (const code of preferredOrder) {
      const match = reasons.find((r) => r.code.toUpperCase() === code)
      if (match) return match.code
    }

    return reasons[0].code
  }

  // ─── Products & Inventory Listing (Mapping Flow) ────────────────────────────

  async fetchProducts(
    companyId: string,
    onProgress?: (progress: number, total: number, message: string) => Promise<void>
  ): Promise<MarketplaceProduct[]> {
    const displayName = formatLoomDisplayName(this.integration)
    console.log(`[LoomAdapter:${this.marketplace}] Fetching inventory & products for company ${companyId}...`)

    if (onProgress) {
      await onProgress(0, 0, `Verbinde mit ${displayName}...`)
    }

    const locales = getPreferredLocalesForShop(this.config.shopCode)

    // 1. Fetch all inventory records (GET /v1/inventory, max limit=500)
    const offers: LoomInventoryRecord[] = []
    let invPage = 1
    let invTotal = 0
    while (invPage <= 200) {
      const res = await this.client.listInventory({ page: invPage, limit: 500 })
      offers.push(...res.data)
      if (res.total > 0) invTotal = res.total
      if (onProgress) {
        await onProgress(
          offers.length,
          invTotal || offers.length,
          `Lade Angebote von ${displayName}... (${offers.length}${invTotal ? ` von ${invTotal}` : ''})`
        )
      }
      if (res.data.length < 500 || (invTotal > 0 && offers.length >= invTotal)) {
        break
      }
      invPage++
    }

    // 2. Fetch products (GET /v1/products, strict max limit=100) to enrich titles, brands & map partner_sku
    // Note: Live GET /v1/products uses `partner_sku` for our SKU, top-level `sku` is a Loom UUID,
    // and product details/titles live under the nested `product` object (not `data`).
    const productBySku = new Map<string, any>()
    const productByEan = new Map<string, any>()
    const allProductEntries: any[] = []

    const extractProductRowInfo = (row: any) => {
      const nestedProduct = row?.product && typeof row.product === 'object' ? row.product : null
      const legacyData = row?.data && typeof row.data === 'object' ? row.data : null
      const inner = nestedProduct || legacyData || row
      const innerData = inner?.data && typeof inner.data === 'object' ? inner.data : inner

      // Prioritize `partner_sku` (live Loom Seller API field for merchant SKU); NEVER use top-level `sku` (Loom UUID)
      const partnerSku = String(
        row?.partner_sku ||
          nestedProduct?.partner_sku ||
          innerData?.partner_sku ||
          row?.provider_sku ||
          nestedProduct?.provider_sku ||
          innerData?.provider_sku ||
          ''
      ).trim()

      const ean = String(row?.ean || nestedProduct?.ean || innerData?.ean || '').trim()
      const loomUuid = String(row?.sku || nestedProduct?.sku || row?.id || nestedProduct?.id || '').trim() || undefined
      const operatorSku =
        String(
          row?.operator_sku ||
            nestedProduct?.operator_sku ||
            innerData?.operator_sku ||
            row?.secretsales_sku_id ||
            nestedProduct?.secretsales_sku_id ||
            row?.product_sku ||
            ''
        ).trim() || undefined

      const title =
        extractLocalizedTitle(nestedProduct?.title || nestedProduct?.name || nestedProduct?.product_name, locales) ||
        extractLocalizedTitle(innerData?.product_name || innerData?.title || innerData?.name, locales) ||
        extractLocalizedTitle(row?.product_name || row?.title || row?.name, locales) ||
        (typeof nestedProduct?.product_title === 'string' && nestedProduct.product_title.trim() ? nestedProduct.product_title.trim() : null) ||
        (typeof innerData?.['product_name-en_gb'] === 'string' && innerData['product_name-en_gb'].trim() ? innerData['product_name-en_gb'].trim() : null) ||
        null

      const brand =
        row?.brand ||
        nestedProduct?.brand ||
        nestedProduct?.brand_code ||
        innerData?.brand_code ||
        innerData?.brand ||
        null

      return { nestedProduct, innerData, partnerSku, ean, loomUuid, operatorSku, title, brand }
    }

    try {
      let prodPage = 1
      let prodTotal: number | null = null
      while (prodPage <= 500) {
        const res = await this.client.listProducts({ page: prodPage, limit: 100 })
        const rows = res.data
        if (typeof res.meta?.count === 'number') {
          prodTotal = res.meta.count
        }
        allProductEntries.push(...rows)

        if (onProgress && invTotal === 0) {
          await onProgress(
            allProductEntries.length,
            prodTotal || allProductEntries.length,
            `Lade Produkte von ${displayName}... (${allProductEntries.length}${prodTotal ? ` von ${prodTotal}` : ''})`
          )
        }

        for (const p of rows) {
          const info = extractProductRowInfo(p)
          if (info.partnerSku && !productBySku.has(info.partnerSku)) {
            productBySku.set(info.partnerSku, p)
          }
          if (info.ean && !productByEan.has(info.ean)) {
            productByEan.set(info.ean, p)
          }
          if (Array.isArray(p.variants)) {
            for (const v of p.variants) {
              const vSku = String(v.partner_sku || v.provider_sku || v.reference_id || '').trim()
              const vEan = String(v.ean || '').trim()
              const merged = { ...p, ...v, parent_product: p }
              if (vSku && !productBySku.has(vSku)) productBySku.set(vSku, merged)
              if (vEan && !productByEan.has(vEan)) productByEan.set(vEan, merged)
            }
          }
        }

        if (rows.length < 100 || (prodTotal !== null && allProductEntries.length >= prodTotal)) {
          break
        }
        prodPage++
      }
    } catch (err: any) {
      console.warn(`[LoomAdapter:${this.marketplace}] Non-fatal: GET /v1/products skipped/failed:`, err?.message || err)
    }

    const results: MarketplaceProduct[] = []
    const seenSkus = new Set<string>()

    for (const offer of offers) {
      const sku = String(offer.sku || offer.ean || offer.id || '').trim()
      if (!sku) continue
      seenSkus.add(sku)

      const prod = productBySku.get(sku) || (offer.ean ? productByEan.get(String(offer.ean).trim()) : undefined)
      const prodInfo = prod ? extractProductRowInfo(prod) : null

      const operatorSku =
        prodInfo?.operatorSku ||
        (String((offer as any).operator_sku || '').trim() || undefined)

      const title =
        prodInfo?.title ||
        (typeof (offer as any).product_title === 'string' && (offer as any).product_title.trim() ? (offer as any).product_title.trim() : null) ||
        sku

      const effectivePrice =
        offer.discounted_price !== undefined && offer.discounted_price !== null && Number(offer.discounted_price) > 0
          ? Number(offer.discounted_price)
          : Number(offer.price || 0)

      results.push({
        marketplaceProductId: operatorSku || prodInfo?.loomUuid || String(offer.id || ''),
        sku,
        title,
        price: Number.isFinite(effectivePrice) ? effectivePrice : 0,
        stock: offer.quantity !== undefined && offer.quantity !== null ? Number(offer.quantity) : 0,
        rawPayload: {
          ...(prod && typeof prod === 'object' ? prod : {}),
          ...offer,
          offer_id: offer.id,
          loom_product_uuid: prodInfo?.loomUuid || null,
          operator_sku: operatorSku || null,
          partner_sku: prodInfo?.partnerSku || sku,
          provider_sku: sku,
          ean: offer.ean || prodInfo?.ean || null,
          brand: prodInfo?.brand || null,
        },
      })
    }

    // Include products from GET /v1/products that have no inventory record yet (e.g. initial setup)
    for (const prod of allProductEntries) {
      const prodInfo = extractProductRowInfo(prod)
      const sku = prodInfo.partnerSku || prodInfo.ean
      if (!sku || seenSkus.has(sku)) continue
      seenSkus.add(sku)

      const title = prodInfo.title || sku

      results.push({
        marketplaceProductId: prodInfo.operatorSku || prodInfo.loomUuid || String(prod.id || ''),
        sku,
        title,
        price: 0,
        stock: 0,
        rawPayload: {
          ...prod,
          loom_product_uuid: prodInfo.loomUuid || null,
          operator_sku: prodInfo.operatorSku || null,
          partner_sku: prodInfo.partnerSku || null,
          provider_sku: sku,
          ean: prodInfo.ean || null,
          brand: prodInfo.brand || null,
        },
      })
    }

    console.log(`[LoomAdapter:${this.marketplace}] Fetched ${results.length} listings (${offers.length} inventory offers).`)
    return results
  }

  // ─── Stock & Price Push ─────────────────────────────────────────────────────

  private async fetchInventoryLookup(targetSkus: string[]): Promise<Map<string, LoomInventoryRecord>> {
    const map = new Map<string, LoomInventoryRecord>()

    if (targetSkus.length <= 5) {
      for (const sku of targetSkus) {
        try {
          const res = await this.client.listInventory({ page: 1, limit: 50, search: sku })
          for (const rec of res.data) {
            if (rec.sku) map.set(String(rec.sku), rec)
          }
        } catch (err) {
          console.warn(`[LoomAdapter:${this.marketplace}] Lookup search failed for SKU ${sku}:`, err)
        }
      }
      return map
    }

    let page = 1
    while (page <= 200) {
      const res = await this.client.listInventory({ page, limit: 500 })
      for (const rec of res.data) {
        if (rec.sku) map.set(String(rec.sku), rec)
      }
      if (res.data.length < 500 || (res.total > 0 && page * 500 >= res.total)) {
        break
      }
      page++
    }
    return map
  }

  async updateListings(
    _companyId: string,
    updates: {
      sku: string
      marketplaceProductId?: string
      stock?: number
      price?: number
      reducedPrice?: number
      fallbackPrice?: number
      msrp?: number
      saleStartDate?: Date | null
      saleEndDate?: Date | null
      gpsrDetails?: any
    }[]
  ): Promise<{ failures: { sku: string; error: string }[] }> {
    if (!updates || updates.length === 0) {
      return { failures: [] }
    }

    const failures: { sku: string; error: string }[] = []

    const needsExistingLookup = updates.some((u) => u.price === undefined || u.stock === undefined)
    const existingInventoryMap = needsExistingLookup
      ? await this.fetchInventoryLookup(updates.map((u) => u.sku))
      : new Map<string, LoomInventoryRecord>()

    const stockOnlyItems: typeof updates = []
    const priceOnlyItems: typeof updates = []
    const fullItems: Array<{
      sku: string
      price: number
      discounted_price: number
      quantity: number
    }> = []

    for (const u of updates) {
      const hasStock = u.stock !== undefined && u.stock !== null
      const hasPrice = u.price !== undefined && u.price !== null

      if (hasStock && !hasPrice) {
        stockOnlyItems.push(u)
      } else if (!hasStock && hasPrice) {
        priceOnlyItems.push(u)
      } else if (hasStock && hasPrice) {
        const regularPrice = Math.max(0.01, Math.round(Number(u.price) * 100) / 100)
        const rawDiscounted =
          u.reducedPrice !== undefined && u.reducedPrice !== null && Number(u.reducedPrice) > 0
            ? Math.round(Number(u.reducedPrice) * 100) / 100
            : regularPrice
        const discountedPrice = Math.max(0, Math.min(rawDiscounted, regularPrice))

        fullItems.push({
          sku: u.sku,
          price: regularPrice,
          discounted_price: discountedPrice,
          quantity: Math.max(0, Math.round(Number(u.stock))),
        })
      }
    }

    // 1. Stock-only updates: use PUT /v1/inventory/{id} so channel prices are NEVER touched/overwritten
    for (const item of stockOnlyItems) {
      const existing = existingInventoryMap.get(item.sku)
      if (!existing?.id) {
        failures.push({
          sku: item.sku,
          error: 'Kein bestehender Loom-Bestandseintrag gefunden; Preisabgleich deaktiviert (Kanalpreis wird nicht überschrieben).',
        })
        continue
      }
      try {
        await this.client.updateInventoryById(existing.id, {
          quantity: Math.max(0, Math.round(Number(item.stock))),
        })
      } catch (err: any) {
        failures.push({
          sku: item.sku,
          error: err?.message || 'Fehler bei Bestandsaktualisierung (PUT /v1/inventory/{id})',
        })
      }
    }

    // 2. Price-only updates: use PUT /v1/inventory/{id} so stock is preserved
    for (const item of priceOnlyItems) {
      const existing = existingInventoryMap.get(item.sku)
      if (!existing?.id) {
        failures.push({
          sku: item.sku,
          error: 'Kein bestehender Loom-Bestandseintrag gefunden; Bestandsabgleich deaktiviert.',
        })
        continue
      }
      const regularPrice = Math.max(0.01, Math.round(Number(item.price) * 100) / 100)
      const rawDiscounted =
        item.reducedPrice !== undefined && item.reducedPrice !== null && Number(item.reducedPrice) > 0
          ? Math.round(Number(item.reducedPrice) * 100) / 100
          : regularPrice
      const discountedPrice = Math.max(0, Math.min(rawDiscounted, regularPrice))

      try {
        await this.client.updateInventoryById(existing.id, {
          price: regularPrice,
          discounted_price: discountedPrice,
        })
      } catch (err: any) {
        failures.push({
          sku: item.sku,
          error: err?.message || 'Fehler bei Preisaktualisierung (PUT /v1/inventory/{id})',
        })
      }
    }

    // 3. Combined stock + price updates: single upsert <= 5 items, bulk async job > 5 items
    if (fullItems.length > 0 && fullItems.length <= 5) {
      for (const row of fullItems) {
        try {
          await this.client.upsertInventory(row)
        } catch (err: any) {
          failures.push({
            sku: row.sku,
            error: err?.message || 'Fehler bei POST /v1/inventory',
          })
        }
      }
    } else if (fullItems.length > 5) {
      const chunkSize = 1000
      for (let i = 0; i < fullItems.length; i += chunkSize) {
        const chunk = fullItems.slice(i, i + chunkSize)
        const idempotencyKey = crypto.randomUUID()
        const correlationId = `omnistack-inv-${this.config.shopCode || 'loom'}-${Date.now()}`

        const job = await this.client.submitInventoryBulk(chunk, { idempotencyKey, correlationId })
        const startedAt = Date.now()
        let jobStatus = job.status

        while (
          jobStatus !== 'success' &&
          jobStatus !== 'partial_success' &&
          jobStatus !== 'failed'
        ) {
          if (Date.now() - startedAt > this.bulkMaxWaitMs) {
            throw new Error(`Loom Inventory Bulk Job ${job.id} Zeitüberschreitung (letzter Status: ${jobStatus}).`)
          }
          await this.sleepFn(this.bulkPollIntervalMs)
          const polled = await this.client.getInventoryBulkStatus(job.id)
          jobStatus = polled.status
        }

        if (jobStatus === 'partial_success' || jobStatus === 'failed') {
          let rowPage = 1
          while (rowPage <= 50) {
            const failedRows = await this.client.getInventoryBulkRows(job.id, {
              status: 'failed',
              page: rowPage,
              limit: 500,
            })
            for (const row of failedRows.data) {
              const targetItem = chunk[row.row_number - 1] || chunk[row.row_number]
              const sku = targetItem?.sku || `Row ${row.row_number}`
              const errMsg = Array.isArray(row.errors)
                ? row.errors.map((e: any) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e))).join('; ')
                : 'Unbekannter Bulk-Zeilenfehler'
              failures.push({ sku, error: errMsg })
            }
            if (failedRows.data.length < 500 || (failedRows.total > 0 && rowPage * 500 >= failedRows.total)) {
              break
            }
            rowPage++
          }
        }
      }
    }

    return { failures }
  }

  // ─── Orders Polling & Auto-Accept ───────────────────────────────────────────

  async fetchUnshippedOrders(
    companyId: string,
    options?: { fromDate?: string; toDate?: string }
  ): Promise<NormalizedOrder[]> {
    const pollStartedAt = new Date()

    let updatedFrom: string
    if (options?.fromDate) {
      updatedFrom = options.fromDate.includes(':')
        ? formatLoomUtcTimestamp(options.fromDate)
        : `${options.fromDate} 00:00:00`
    } else if (this.config.lastOrderPollAt) {
      // Subtract 5 minutes overlap to avoid missing boundary-second orders
      const prev = new Date(Date.parse(this.config.lastOrderPollAt) - 5 * 60 * 1000)
      updatedFrom = formatLoomUtcTimestamp(isNaN(prev.getTime()) ? new Date(Date.now() - 14 * 86400000) : prev)
    } else {
      updatedFrom = formatLoomUtcTimestamp(new Date(Date.now() - 14 * 24 * 60 * 60 * 1000))
    }

    const updatedTo = options?.toDate
      ? options.toDate.includes(':')
        ? formatLoomUtcTimestamp(options.toDate)
        : `${options.toDate} 23:59:59`
      : formatLoomUtcTimestamp(pollStartedAt)

    console.log(
      `[LoomAdapter:${this.marketplace}] Fetching orders (updated_from="${updatedFrom}", updated_to="${updatedTo}") for company ${companyId}...`
    )

    const allOrders: LoomOrder[] = []
    let page = 1
    const limit = 100
    while (page <= 100) {
      const res = await this.client.listOrders({
        page,
        limit,
        statuses: ['waiting-for-acceptance', 'shipping', 'partially_shipped'],
        updated_from: updatedFrom,
        updated_to: updatedTo,
      })
      allOrders.push(...res.data)
      if (res.data.length < limit) {
        break
      }
      page++
    }

    console.log(`[LoomAdapter:${this.marketplace}] Fetched ${allOrders.length} orders from Loom.`)

    // Auto-accept orders in waiting-for-acceptance state (customer PII is withheld until accepted)
    const waitingOrders = allOrders.filter((o) => o.status === 'waiting-for-acceptance')
    const acceptedOrderIds: string[] = []

    if (waitingOrders.length > 0 && this.config.autoAcceptOrders) {
      console.log(
        `[LoomAdapter:${this.marketplace}] Auto-accepting ${waitingOrders.length} order(s) in waiting-for-acceptance...`
      )
      for (const order of waitingOrders) {
        const lines = (order.order_lines || [])
          .map((line) => {
            if (line.operator_sku) return { operator_sku: String(line.operator_sku) }
            if (line.provider_sku) return { provider_sku: String(line.provider_sku) }
            if (line.ean) return { ean: String(line.ean) }
            return null
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)

        if (lines.length === 0) {
          console.warn(`[LoomAdapter:${this.marketplace}] Order ${order.order_id} has no identifiable order lines; skipping accept.`)
          continue
        }

        try {
          const acceptRes = await this.client.acceptOrder(order.order_id, lines)
          if (acceptRes.hasLineErrors) {
            console.warn(
              `[LoomAdapter:${this.marketplace}] Partial accept errors on ${order.order_id}:`,
              JSON.stringify(acceptRes.order.errors)
            )
          }
          acceptedOrderIds.push(order.order_id)
        } catch (err: any) {
          console.error(`[LoomAdapter:${this.marketplace}] Failed to accept order ${order.order_id}:`, err?.message || err)
        }
      }
    }

    // Re-fetch accepted orders so customer name & shipping address (withheld before acceptance) are populated
    const orderById = new Map<string, LoomOrder>()
    for (const o of allOrders) {
      orderById.set(o.order_id, o)
    }

    if (acceptedOrderIds.length > 0) {
      await this.sleepFn(this.acceptRefetchDelayMs)
      for (const orderId of acceptedOrderIds) {
        try {
          const refreshed = await this.client.listOrders({ order_id: orderId, page: 1, limit: 1 })
          if (refreshed.data[0]) {
            orderById.set(orderId, refreshed.data[0])
            const sa = refreshed.data[0].customer?.shipping_address
            if (!sa?.street_1 && !sa?.city) {
              this.hasPendingAcceptances = true
            }
          } else {
            this.hasPendingAcceptances = true
          }
        } catch (err) {
          console.warn(`[LoomAdapter:${this.marketplace}] Re-fetch after accept failed for ${orderId}:`, err)
          this.hasPendingAcceptances = true
        }
      }
    }

    const readyOrders = Array.from(orderById.values()).filter(
      (o) => o.status === 'shipping' || o.status === 'partially_shipped'
    )

    const remoteShopId = allOrders.find((o) => o.shop_id)?.shop_id || undefined
    if (!options?.fromDate && !options?.toDate) {
      await this.persistLoomMetadataPatch({
        lastOrderPollAt: pollStartedAt.toISOString(),
        ...(remoteShopId ? { remoteShopId: String(remoteShopId) } : {}),
      })
    } else if (remoteShopId && !this.config.remoteShopId) {
      await this.persistLoomMetadataPatch({ remoteShopId: String(remoteShopId) })
    }

    console.log(`[LoomAdapter:${this.marketplace}] Returning ${readyOrders.length} orders ready for processing.`)
    return readyOrders.map((raw) => this.normalizeOrder(raw))
  }

  normalizeOrder(raw: LoomOrder): NormalizedOrder {
    const customer = raw.customer || {}
    const shipping = customer.shipping_address || customer.billing_address || {}
    const billing = customer.billing_address || shipping

    let calculatedTotal = 0
    let calculatedTax = 0

    const items = (raw.order_lines || []).map((line) => {
      const qty = Math.max(1, Number(line.quantity || 1))
      const unitPrice = resolveLoomLineUnitPrice(line)
      const taxRate = normalizeLoomTaxRate(line.taxes)
      const effectiveTax = taxRate ?? 0.19

      const lineGross = unitPrice * qty
      calculatedTotal += lineGross
      const explicitTax = Array.isArray(line.taxes)
        ? line.taxes.reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
        : 0
      calculatedTax += explicitTax > 0 ? explicitTax : lineGross - lineGross / (1 + effectiveTax)

      return {
        sku: String(line.provider_sku || line.operator_sku || line.ean || 'UNKNOWN').trim(),
        asin: String(line.ean || line.operator_sku || '').trim() || undefined,
        title: String(line.product_title || line.title || line.product_name || line.provider_sku || 'Secret Sales Artikel'),
        quantity: qty,
        unitPrice,
        ...(taxRate !== undefined ? { taxRate } : {}),
      }
    })

    // Street / house number normalization (handles inverted street_1 / street_2)
    let finalStreet = (shipping.street_1 || '').trim()
    let finalAddition = (shipping.additional_info || shipping.street_2 || '').trim()

    if (finalStreet && finalAddition) {
      const isStreet1Number = /^[\d\-\/]+\s*[a-zA-Z]*$/.test(finalStreet)
      const isAdditionNumber = /^[\d\-\/]+\s*[a-zA-Z]*$/.test(finalAddition)
      if (isStreet1Number && !isAdditionNumber) {
        finalStreet = `${finalAddition} ${finalStreet}`
        finalAddition = ''
      } else if (!isStreet1Number && isAdditionNumber && !/\d+\s*[a-zA-Z]*$/.test(finalStreet)) {
        finalStreet = `${finalStreet} ${finalAddition}`
        finalAddition = ''
      }
    }

    const currency = String(
      raw.currency ||
        raw.order_lines?.[0]?.currency ||
        raw.order_lines?.[0]?.currency_iso_code ||
        this.config.currency ||
        'EUR'
    ).toUpperCase()

    const totalAmount =
      typeof raw.total_amount === 'number' && raw.total_amount > 0
        ? raw.total_amount
        : Number(calculatedTotal.toFixed(2))

    const buyerName =
      `${billing.first_name || customer.first_name || ''} ${billing.last_name || customer.last_name || ''}`.trim() ||
      'Secret Sales Customer'

    const shippingName =
      `${shipping.first_name || customer.first_name || ''} ${shipping.last_name || customer.last_name || ''}`.trim() ||
      buyerName

    return {
      marketplace: this.marketplace,
      marketplaceOrderId: raw.order_id,
      purchaseDate: new Date(raw.created_at || Date.now()),
      buyer: {
        name: buyerName,
        email: customer.email || undefined,
        phone: billing.phone || customer.customer_phone || customer.phone || undefined,
      },
      shippingAddress: {
        name: shippingName,
        company: shipping.company || shipping.company_2 || undefined,
        addressAddition: finalAddition || undefined,
        phone: shipping.phone || shipping.phone_secondary || customer.customer_phone || undefined,
        street: finalStreet,
        city: (shipping.city || '').trim(),
        state: shipping.state || undefined,
        zip: (shipping.zip_code || '').trim(),
        country: (shipping.country_iso_code || shipping.country || this.config.shopCode || 'DE').trim(),
      },
      currency,
      items,
      totalAmount,
      taxAmount: Number(calculatedTax.toFixed(2)),
      rawPayload: {
        ...raw,
        _integrationId: this.integration.id,
        _loomShopCode: this.config.shopCode,
      },
    }
  }

  // ─── Shipments ──────────────────────────────────────────────────────────────

  async confirmShipment(
    marketplaceOrderId: string,
    trackingNumber: string,
    carrier: string,
    _returnTrackingNumber?: string,
    rawOrderPayload?: unknown
  ): Promise<void> {
    const cleanTracking = (trackingNumber || '').trim()
    if (cleanTracking.length < 6) {
      throw new Error(
        `Loom Versandbestätigung benötigt eine Tracking-Nummer mit mindestens 6 Zeichen (erhalten: "${cleanTracking}").`
      )
    }

    let rawOrder = rawOrderPayload && typeof rawOrderPayload === 'object' ? (rawOrderPayload as LoomOrder) : null
    if (!rawOrder || !Array.isArray(rawOrder.order_lines) || rawOrder.order_lines.length === 0) {
      const fetched = await this.client.listOrders({ order_id: marketplaceOrderId, page: 1, limit: 1 })
      rawOrder = fetched.data[0] || null
    }

    if (!rawOrder || !Array.isArray(rawOrder.order_lines) || rawOrder.order_lines.length === 0) {
      throw new Error(`Keine Bestellpositionen für Loom Bestellung ${marketplaceOrderId} gefunden.`)
    }

    const destCountry =
      rawOrder.customer?.shipping_address?.country_iso_code ||
      rawOrder.customer?.shipping_address?.country ||
      this.config.shopCode ||
      'DE'

    const resolvedCourier = await this.resolveCarrierCode(carrier, destCountry)
    const trackingUrl = buildTrackingUrl(carrier, cleanTracking)

    // Select lines not yet fully shipped/cancelled/rejected
    const unshippedLines = rawOrder.order_lines.filter((l) => {
      const st = (l.order_line_status || '').toLowerCase()
      if (st === 'cancelled' || st === 'rejected' || st === 'shipped') return false
      if (typeof l.qty_shipped === 'number' && typeof l.quantity === 'number' && l.qty_shipped >= l.quantity) {
        return false
      }
      return true
    })

    const linesToShip = unshippedLines.length > 0 ? unshippedLines : rawOrder.order_lines
    const shipmentOrderLines = linesToShip
      .map((line) => {
        if (line.operator_sku) return { operator_sku: String(line.operator_sku) }
        if (line.provider_sku) return { provider_sku: String(line.provider_sku) }
        if (line.ean) return { ean: String(line.ean) }
        return null
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)

    if (shipmentOrderLines.length === 0) {
      throw new Error(`Keine identifizierbaren SKUs/EANs für Versandbestätigung der Loom Bestellung ${marketplaceOrderId}.`)
    }

    const shipmentPayload = [
      {
        courier: resolvedCourier,
        tracking_id: cleanTracking,
        ...(trackingUrl ? { tracking_url: trackingUrl } : {}),
        external_system_id: `OMNI-${marketplaceOrderId}`.slice(0, 255),
        is_shipped: true,
        order_lines: shipmentOrderLines,
      },
    ]

    console.log(
      `[LoomAdapter:${this.marketplace}] Confirming shipment for ${marketplaceOrderId} with courier=${resolvedCourier}, tracking=${cleanTracking}...`
    )

    const result = await this.client.registerShipments(marketplaceOrderId, shipmentPayload)

    if (result.errors.length > 0 && result.success.length === 0) {
      const reasonText = result.errors
        .map((e) => (typeof e === 'string' ? e : e.reason || e.message || JSON.stringify(e)))
        .join('; ')
      throw new Error(`Loom Versandbestätigung abgelehnt: ${reasonText}`)
    }
  }

  // ─── Refunds & Cancellations ────────────────────────────────────────────────

  private buildRefundLinesFromItems(
    marketplaceOrderId: string,
    items: { sku?: string | null; quantity?: number | string }[],
    rawOrder: LoomOrder | null,
    reasonCode: string,
    prefix: string
  ) {
    const orderLines = Array.isArray(rawOrder?.order_lines) ? rawOrder!.order_lines : []
    const remainingByLineIndex = orderLines.map((l) => Number(l.quantity || 1))
    const payloadLines: Array<{
      external_refund_id: string
      operator_sku?: string
      provider_sku?: string
      ean?: string
      qty_returned: number
      refund_reason_code: string
    }> = []

    const batchTag = Date.now().toString(36)

    items.forEach((item, reqIdx) => {
      let remainingQty = Math.max(1, Number(item.quantity || 1))
      const targetSku = (item.sku || '').trim()

      if (orderLines.length > 0 && targetSku) {
        const lowerTarget = targetSku.toLowerCase()
        for (let i = 0; i < orderLines.length && remainingQty > 0; i++) {
          if (remainingByLineIndex[i] <= 0) continue
          const line = orderLines[i]
          const matches =
            (line.provider_sku && String(line.provider_sku).toLowerCase() === lowerTarget) ||
            (line.operator_sku && String(line.operator_sku).toLowerCase() === lowerTarget) ||
            (line.ean && String(line.ean).toLowerCase() === lowerTarget)
          if (!matches) continue

          const takeQty = Math.min(remainingQty, remainingByLineIndex[i])
          remainingByLineIndex[i] -= takeQty
          remainingQty -= takeQty

          const idField = line.operator_sku
            ? { operator_sku: String(line.operator_sku) }
            : line.provider_sku
            ? { provider_sku: String(line.provider_sku) }
            : { ean: String(line.ean) }

          payloadLines.push({
            external_refund_id: `${prefix}-${marketplaceOrderId}-${i}-${batchTag}`.slice(0, 255),
            ...idField,
            qty_returned: takeQty,
            refund_reason_code: reasonCode,
          })
        }
      }

      // Fallback if orderLines wasn't present or couldn't match
      if (remainingQty > 0 && targetSku) {
        payloadLines.push({
          external_refund_id: `${prefix}-${marketplaceOrderId}-fallback-${reqIdx}-${batchTag}`.slice(0, 255),
          provider_sku: targetSku,
          qty_returned: remainingQty,
          refund_reason_code: reasonCode,
        })
      }
    })

    return payloadLines
  }

  private evaluateRefundResponse(res: {
    status: number
    successes: Record<string, string> | Array<Record<string, string>>
    errors: Record<string, string> | Array<Record<string, string>>
  }): { ok: boolean; errorMessages: string[] } {
    const errorMessages: string[] = []
    if (Array.isArray(res.errors)) {
      for (const entry of res.errors) {
        if (entry && typeof entry === 'object') {
          errorMessages.push(...Object.values(entry).map(String))
        } else if (entry) {
          errorMessages.push(String(entry))
        }
      }
    } else if (res.errors && typeof res.errors === 'object') {
      errorMessages.push(...Object.values(res.errors).map(String))
    }

    const successCount = Array.isArray(res.successes)
      ? res.successes.length
      : res.successes && typeof res.successes === 'object'
      ? Object.keys(res.successes).length
      : 0

    if (res.status >= 400 || (errorMessages.length > 0 && successCount === 0)) {
      return { ok: false, errorMessages }
    }
    return { ok: true, errorMessages }
  }

  async refundOrder(
    marketplaceOrderId: string,
    refundItems: { sku: string; quantity: number; title?: string }[],
    rawOrderPayload?: unknown
  ): Promise<boolean> {
    let rawOrder = rawOrderPayload && typeof rawOrderPayload === 'object' ? (rawOrderPayload as LoomOrder) : null
    if (!rawOrder || !Array.isArray(rawOrder.order_lines)) {
      const fetched = await this.client.listOrders({ order_id: marketplaceOrderId, page: 1, limit: 1 })
      rawOrder = fetched.data[0] || null
    }

    const reasonCode = await this.resolveReasonCode('refund', 'CUSTOMER_RETURN')
    const lines = this.buildRefundLinesFromItems(marketplaceOrderId, refundItems, rawOrder, reasonCode, 'REF')

    if (lines.length === 0) {
      throw new Error(`Keine erstattungsfähigen Artikel für Loom Bestellung ${marketplaceOrderId} gefunden.`)
    }

    const res = await this.client.refundOrder(marketplaceOrderId, lines)
    const evaluated = this.evaluateRefundResponse(res)

    if (!evaluated.ok) {
      const allAlreadyReturned =
        evaluated.errorMessages.length > 0 &&
        evaluated.errorMessages.every((m) => m.toLowerCase().includes('already returned'))
      if (allAlreadyReturned) {
        console.log(`[LoomAdapter:${this.marketplace}] Order ${marketplaceOrderId} lines were already returned/refunded on Loom.`)
        return true
      }
      throw new Error(`Loom Erstattung fehlgeschlagen: ${evaluated.errorMessages.join('; ')}`)
    }

    if (evaluated.errorMessages.length > 0) {
      console.warn(`[LoomAdapter:${this.marketplace}] Partial refund errors for ${marketplaceOrderId}:`, evaluated.errorMessages)
    }

    return true
  }

  async cancelOrder(
    marketplaceOrderId: string,
    rawOrderPayload?: unknown,
    items?: { sku?: string | null; quantity?: number | string }[],
    reason?: string
  ): Promise<{ success: boolean; message?: string }> {
    let rawOrder = rawOrderPayload && typeof rawOrderPayload === 'object' ? (rawOrderPayload as LoomOrder) : null
    if (!rawOrder || !Array.isArray(rawOrder.order_lines)) {
      const fetched = await this.client.listOrders({ order_id: marketplaceOrderId, page: 1, limit: 1 })
      rawOrder = fetched.data[0] || null
    }

    const action: 'reject' | 'cancel' = rawOrder?.status === 'waiting-for-acceptance' ? 'reject' : 'cancel'
    const reasonCode = await this.resolveReasonCode(action, reason)

    const targetItems =
      items && items.length > 0
        ? items
        : (rawOrder?.order_lines || []).map((l) => ({
            sku: l.provider_sku || l.operator_sku || l.ean || '',
            quantity: l.quantity || 1,
          }))

    const lines = this.buildRefundLinesFromItems(marketplaceOrderId, targetItems, rawOrder, reasonCode, 'CXL')
    if (lines.length === 0) {
      return { success: false, message: 'Keine stornierbaren Positionen gefunden.' }
    }

    const res = await this.client.refundOrder(marketplaceOrderId, lines)
    const evaluated = this.evaluateRefundResponse(res)

    if (!evaluated.ok) {
      const msg = evaluated.errorMessages.join('; ')
      if (msg.toLowerCase().includes('already returned') || msg.toLowerCase().includes('cancelled')) {
        return { success: true, message: 'Bestellung war auf Loom bereits storniert.' }
      }
      throw new Error(`Loom Stornierung fehlgeschlagen: ${msg}`)
    }

    return {
      success: true,
      message: `Auf Loom storniert (Grund: ${reasonCode})`,
    }
  }
}
