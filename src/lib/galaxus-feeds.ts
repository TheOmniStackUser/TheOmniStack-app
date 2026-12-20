import { db } from '@/db/client'
import { companies } from '@/db/schema/companies'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { products, productMappings, unmappedMarketplaceProducts } from '@/db/schema/products'
import { galaxusProductProfiles } from '@/db/schema/galaxus'
import { ensureGalaxusTablesExist } from '@/db/ensure-galaxus-tables'
import { eq, and, inArray } from 'drizzle-orm'
import { calculateChannelPrice } from './pricing-rules'
import {
  type GalaxusIntegrationConfig,
  buildGalaxusFeedFilename,
  isBWareCrossMapping,
  isValidGalaxusProviderKey,
  normalizeGtin,
  resolveGalaxusConfigFromIntegration,
} from './galaxus-config'

export interface GalaxusFeedSourceItem {
  providerKey: string
  productId: string
  centralSku: string
  title: string
  description?: string | null
  brand?: string | null
  category?: string | null
  color?: string | null
  size?: string | null
  gtins: string[] // [MainGtin, Gtin_1, ...]
  manufacturerKey?: string | null
  priceExclVat: number
  suggestedRetailPriceInclVat?: number | null
  vatRatePercentage: number
  quantityOnStock: number
  leadTimeDays?: number | null
  restockTimeDays?: number | null
  warehouseCountry: string
  weightKg?: number | null
  lengthCm?: number | null
  widthCm?: number | null
  heightCm?: number | null
  countryOfOrigin: string
  variantName?: string | null
  categoryGroup1?: string | null
  categoryGroup2?: string | null
  categoryGroup3?: string | null
  productCategory?: string | null
  gpsrNameAddress?: string | null
  gpsrEmailUrl?: string | null
  weeeNumber?: string | null
  taricCode?: string | null
  mainImageUrl?: string | null
  imageUrls: string[]
  energyLabelUrl?: string | null
  specifications: { key: string; value: string }[]
  accessoryKeys: string[]
}

export interface GeneratedGalaxusFeeds {
  providerName: string
  itemsCount: number
  warnings: string[]
  stockPricingCsv: { fileName: string; content: string; rowCount: number }
  productDataCsv: { fileName: string; content: string; rowCount: number }
  mediaDataCsv: { fileName: string; content: string; rowCount: number }
  specificationDataCsv: { fileName: string; content: string; rowCount: number }
  accessoryDataCsv: { fileName: string; content: string; rowCount: number } | null
}

function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  const str = String(value)
  if (str.includes(';') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

export function serializeGalaxusCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const lines = [headers.map(escapeCsvCell).join(';')]
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(';'))
  }
  return lines.join('\r\n') + '\r\n'
}

export function formatGalaxusDecimal(value: number, maxDecimals = 4): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Number(value.toFixed(maxDecimals))
  // Avoid scientific notation for small/large numbers
  const fixed = rounded.toFixed(maxDecimals)
  if (!fixed.includes('.')) return fixed
  const trimmed = fixed.replace(/0+$/, '').replace(/\.$/, '')
  return trimmed || '0'
}

export function sanitizeGalaxusDescription(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/www\.\S+/gi, '')
    .replace(/[•●▪◦▸►★☆✓✔]/g, ' ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000)
}

export function sanitizeGalaxusTitle(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
}

export function formatGalaxusGpsrAddress(
  gpsr: {
    name?: string
    street?: string
    zip?: string
    city?: string
    country?: string
  } | null | undefined
): string {
  if (!gpsr || !gpsr.name) return ''
  const parts: string[] = [gpsr.name.trim()]
  if (gpsr.street?.trim()) parts.push(gpsr.street.trim())
  const zipCity = [gpsr.zip?.trim(), gpsr.city?.trim()].filter(Boolean).join(' ')
  if (zipCity) parts.push(zipCity)
  if (gpsr.country?.trim()) parts.push(gpsr.country.trim())
  return parts.join(', ').slice(0, 300)
}

export function parseCategoryHierarchy(
  category: string | null | undefined,
  profile?: {
    categoryGroup1?: string | null
    categoryGroup2?: string | null
    categoryGroup3?: string | null
    productCategory?: string | null
  } | null,
  defaults?: {
    defaultCategoryGroup1?: string
    defaultCategoryGroup2?: string
    defaultCategoryGroup3?: string
    defaultProductCategory?: string
  }
): {
  categoryGroup1: string
  categoryGroup2: string
  categoryGroup3: string
  productCategory: string
} {
  const parts = (category || '')
    .split(/\s*[>/|]\s*/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (profile?.productCategory || profile?.categoryGroup1) {
    return {
      categoryGroup1: (profile.categoryGroup1 || parts[0] || defaults?.defaultCategoryGroup1 || '').slice(0, 200),
      categoryGroup2: (profile.categoryGroup2 || parts[1] || defaults?.defaultCategoryGroup2 || '').slice(0, 200),
      categoryGroup3: (profile.categoryGroup3 || parts[2] || defaults?.defaultCategoryGroup3 || '').slice(0, 200),
      productCategory: (
        profile.productCategory ||
        parts[parts.length - 1] ||
        defaults?.defaultProductCategory ||
        ''
      ).slice(0, 200),
    }
  }

  if (parts.length >= 4) {
    return {
      categoryGroup1: parts[0].slice(0, 200),
      categoryGroup2: parts[1].slice(0, 200),
      categoryGroup3: parts[2].slice(0, 200),
      productCategory: parts[parts.length - 1].slice(0, 200),
    }
  }
  if (parts.length === 3) {
    return {
      categoryGroup1: parts[0].slice(0, 200),
      categoryGroup2: parts[1].slice(0, 200),
      categoryGroup3: (defaults?.defaultCategoryGroup3 || '').slice(0, 200),
      productCategory: parts[2].slice(0, 200),
    }
  }
  if (parts.length === 2) {
    return {
      categoryGroup1: parts[0].slice(0, 200),
      categoryGroup2: (defaults?.defaultCategoryGroup2 || '').slice(0, 200),
      categoryGroup3: (defaults?.defaultCategoryGroup3 || '').slice(0, 200),
      productCategory: parts[1].slice(0, 200),
    }
  }

  return {
    categoryGroup1: (defaults?.defaultCategoryGroup1 || '').slice(0, 200),
    categoryGroup2: (defaults?.defaultCategoryGroup2 || '').slice(0, 200),
    categoryGroup3: (defaults?.defaultCategoryGroup3 || '').slice(0, 200),
    productCategory: (parts[0] || defaults?.defaultProductCategory || '').slice(0, 200),
  }
}

export function extractImagesFromRawPayload(rawInput: unknown): string[] {
  if (!rawInput || typeof rawInput !== 'object') return []
  const raw = rawInput as Record<string, unknown>
  const urls: string[] = []
  const addUrl = (u: unknown) => {
    if (typeof u === 'string') {
      const trimmed = u.trim()
      if (trimmed.startsWith('https://') && !urls.includes(trimmed)) {
        urls.push(trimmed.slice(0, 500))
      }
    }
  }

  const imageObj = raw.image && typeof raw.image === 'object' ? (raw.image as Record<string, unknown>) : null
  addUrl(imageObj?.src)
  addUrl(raw.imageUrl)
  addUrl(raw.mainImageUrl)
  if (Array.isArray(raw.images)) {
    for (const img of raw.images) {
      if (typeof img === 'string') addUrl(img)
      else if (img && typeof img === 'object') {
        const rec = img as Record<string, unknown>
        addUrl(rec.src || rec.url || rec.href)
      }
    }
  }
  if (Array.isArray(raw.media)) {
    for (const m of raw.media) {
      if (m && typeof m === 'object') addUrl(m.url || m.location || m.src)
    }
  }
  if (Array.isArray(raw.productMedia)) {
    for (const m of raw.productMedia) {
      if (m && typeof m === 'object') addUrl(m.location || m.url)
    }
  }
  return urls
}

export function buildStockPricingCsv(
  items: GalaxusFeedSourceItem[],
  providerName: string,
  currency: 'EUR' | 'CHF' = 'EUR'
): { fileName: string; content: string; rowCount: number } {
  const maxExtraGtins = items.reduce((max, item) => Math.max(max, Math.max(0, item.gtins.length - 1)), 0)
  const extraGtinHeaders = Array.from({ length: maxExtraGtins }, (_, idx) => `Gtin_${idx + 1}`)

  const headers = [
    'ProviderKey',
    'MainGtin',
    ...extraGtinHeaders,
    'ManufacturerKey',
    `PriceExclVat_${currency}`,
    `SuggestedRetailPriceInclVat_${currency}`,
    'VatRatePercentage',
    'QuantityOnStock',
    'LeadTime',
    'RestockTime',
    'WarehouseCountry',
    'DirectDeliverySupported',
  ]

  const rows = items.map((item) => {
    const mainGtin = item.gtins[0] || ''
    const extraGtins = extraGtinHeaders.map((_, idx) => item.gtins[idx + 1] || '')
    const stock = Math.max(0, Math.floor(item.quantityOnStock))
    // Galaxus rule: LeadTime and RestockTime are only considered when QuantityOnStock === 0
    const leadTime =
      stock === 0 && item.leadTimeDays && item.leadTimeDays > 0
        ? Math.min(90, Math.floor(item.leadTimeDays))
        : ''
    const restockTime =
      stock === 0 && item.restockTimeDays && item.restockTimeDays > 0
        ? Math.min(150, Math.floor(item.restockTimeDays))
        : ''

    return [
      item.providerKey,
      mainGtin,
      ...extraGtins,
      item.manufacturerKey || '',
      formatGalaxusDecimal(item.priceExclVat, 4),
      item.suggestedRetailPriceInclVat && item.suggestedRetailPriceInclVat > 0
        ? formatGalaxusDecimal(item.suggestedRetailPriceInclVat, 2)
        : '',
      item.vatRatePercentage.toFixed(1),
      stock,
      leadTime,
      restockTime,
      item.warehouseCountry || 'DE',
      '1',
    ]
  })

  return {
    fileName: buildGalaxusFeedFilename('StockPricingData', providerName),
    content: serializeGalaxusCsv(headers, rows),
    rowCount: rows.length,
  }
}

export function buildProductDataCsv(
  items: GalaxusFeedSourceItem[],
  providerName: string
): { fileName: string; content: string; rowCount: number } {
  const headers = [
    'ProviderKey',
    'Gtin',
    'BrandName',
    'CategoryGroup_1',
    'CategoryGroup_2',
    'CategoryGroup_3',
    'ProductCategory',
    'PackagingWeight_kg',
    'ProductTitle_de',
    'LongDescription_de',
    'CountryOfOrigin',
    'ManufacturerKey',
    'Length_cm',
    'Width_cm',
    'Height_cm',
    'VariantName',
    'GPSRNameAddress',
    'GPSREmailUrl',
    'WEEENumber',
    'TARICCode',
  ]

  const rows = items.map((item) => [
    item.providerKey,
    item.gtins[0] || '',
    (item.brand || '').slice(0, 100),
    (item.categoryGroup1 || '').slice(0, 200),
    (item.categoryGroup2 || '').slice(0, 200),
    (item.categoryGroup3 || '').slice(0, 200),
    (item.productCategory || '').slice(0, 200),
    item.weightKg && item.weightKg > 0 ? formatGalaxusDecimal(item.weightKg, 4) : '',
    sanitizeGalaxusTitle(item.title),
    sanitizeGalaxusDescription(item.description),
    (item.countryOfOrigin || 'DE').toUpperCase().slice(0, 2),
    (item.manufacturerKey || '').slice(0, 50),
    item.lengthCm && item.lengthCm > 0 ? formatGalaxusDecimal(item.lengthCm, 2) : '',
    item.widthCm && item.widthCm > 0 ? formatGalaxusDecimal(item.widthCm, 2) : '',
    item.heightCm && item.heightCm > 0 ? formatGalaxusDecimal(item.heightCm, 2) : '',
    (item.variantName || '').slice(0, 100),
    (item.gpsrNameAddress || '').slice(0, 300),
    (item.gpsrEmailUrl || '').slice(0, 200),
    (item.weeeNumber || '').slice(0, 10),
    (item.taricCode || '').replace(/[^0-9\s]/g, '').slice(0, 14),
  ])

  return {
    fileName: buildGalaxusFeedFilename('ProductData', providerName),
    content: serializeGalaxusCsv(headers, rows),
    rowCount: rows.length,
  }
}

export function buildMediaDataCsv(
  items: GalaxusFeedSourceItem[],
  providerName: string
): { fileName: string; content: string; rowCount: number } {
  const mediaItems = items.filter((i) => i.mainImageUrl || i.imageUrls.length > 0 || i.energyLabelUrl)
  const maxExtraImages = Math.max(
    1,
    mediaItems.reduce((max, item) => {
      const extraCount = item.mainImageUrl ? item.imageUrls.length : Math.max(0, item.imageUrls.length - 1)
      return Math.max(max, extraCount)
    }, 0)
  )
  const extraImageHeaders = Array.from({ length: maxExtraImages }, (_, idx) => `ImageURL_${idx + 1}`)
  const headers = ['ProviderKey', 'MainImageURL', ...extraImageHeaders, 'EnergyLabel']

  const rows = mediaItems.map((item) => {
    const main = item.mainImageUrl || item.imageUrls[0] || ''
    const rest = item.mainImageUrl ? item.imageUrls : item.imageUrls.slice(1)
    return [
      item.providerKey,
      main,
      ...extraImageHeaders.map((_, idx) => rest[idx] || ''),
      item.energyLabelUrl || '',
    ]
  })

  return {
    fileName: buildGalaxusFeedFilename('MediaData', providerName),
    content: serializeGalaxusCsv(headers, rows),
    rowCount: rows.length,
  }
}

export function buildSpecificationDataCsv(
  items: GalaxusFeedSourceItem[],
  providerName: string
): { fileName: string; content: string; rowCount: number } {
  const headers = ['ProviderKey', 'SpecificationKey', 'SpecificationValue']
  const rows: Array<Array<string>> = []

  for (const item of items) {
    for (const spec of item.specifications) {
      const cleanKey = spec.key.replace(/<[^>]+>/g, '').trim().slice(0, 200)
      const cleanVal = spec.value.replace(/<[^>]+>/g, '').trim().slice(0, 200)
      if (cleanKey && cleanVal) {
        rows.push([item.providerKey, cleanKey, cleanVal])
      }
    }
  }

  return {
    fileName: buildGalaxusFeedFilename('SpecificationData', providerName),
    content: serializeGalaxusCsv(headers, rows),
    rowCount: rows.length,
  }
}

export function buildAccessoryDataCsv(
  items: GalaxusFeedSourceItem[],
  providerName: string
): { fileName: string; content: string; rowCount: number } | null {
  const headers = ['ProviderKey', 'AccessoryProviderKey']
  const rows: Array<Array<string>> = []

  for (const item of items) {
    for (const accKey of item.accessoryKeys) {
      const clean = accKey.trim().slice(0, 100)
      if (clean && clean !== item.providerKey) {
        rows.push([item.providerKey, clean])
      }
    }
  }

  if (rows.length === 0) return null

  return {
    fileName: buildGalaxusFeedFilename('AccessoryData', providerName),
    content: serializeGalaxusCsv(headers, rows),
    rowCount: rows.length,
  }
}

/**
 * Loads all eligible, non-EOL mapped Galaxus products for a tenant integration and builds
 * Stage 1 & Stage 2 CSV feeds while honoring channel price rules and B-Ware SKU isolation.
 */
export async function generateGalaxusFeedsForIntegration(
  companyId: string,
  integration: typeof marketplaceIntegrations.$inferSelect,
  options?: { overrideUpdatesBySku?: Map<string, { stock?: number; price?: number; reducedPrice?: number; msrp?: number }> }
): Promise<GeneratedGalaxusFeeds> {
  await ensureGalaxusTablesExist()

  const config: GalaxusIntegrationConfig = resolveGalaxusConfigFromIntegration(integration)
  const providerName = config.providerName || config.supplierId || 'Provider'

  const [company] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1)

  const mappings = await db
    .select()
    .from(productMappings)
    .where(
      and(
        eq(productMappings.companyId, companyId),
        eq(productMappings.integrationId, integration.id)
      )
    )

  if (mappings.length === 0) {
    return {
      providerName,
      itemsCount: 0,
      warnings: ['Keine Produkte für Galaxus gemappt. Bitte zuerst Produkte unter Produkte -> Mappings verknüpfen.'],
      stockPricingCsv: buildStockPricingCsv([], providerName, config.currency),
      productDataCsv: buildProductDataCsv([], providerName),
      mediaDataCsv: buildMediaDataCsv([], providerName),
      specificationDataCsv: buildSpecificationDataCsv([], providerName),
      accessoryDataCsv: null,
    }
  }

  const productIds = Array.from(new Set(mappings.map((m) => m.productId)))
  const centralProducts = await db
    .select()
    .from(products)
    .where(and(eq(products.companyId, companyId), inArray(products.id, productIds)))
  const productMap = new Map(centralProducts.map((p) => [p.id, p]))

  // Load parent titles for VariantName resolution
  const parentIds = Array.from(
    new Set(centralProducts.map((p) => p.parentId).filter((id): id is string => Boolean(id)))
  )
  const parentProducts =
    parentIds.length > 0
      ? await db
          .select({ id: products.id, title: products.title })
          .from(products)
          .where(and(eq(products.companyId, companyId), inArray(products.id, parentIds)))
      : []
  const parentTitleMap = new Map(parentProducts.map((p) => [p.id, p.title]))

  // Load Galaxus product profiles
  const profiles = await db
    .select()
    .from(galaxusProductProfiles)
    .where(and(eq(galaxusProductProfiles.companyId, companyId), inArray(galaxusProductProfiles.productId, productIds)))
  const profileMap = new Map(profiles.map((pr) => [pr.productId, pr]))

  // Load fallback media from unmapped/other raw payloads if needed
  const skusForMedia = Array.from(new Set(centralProducts.map((p) => p.sku)))
  const fallbackPayloads =
    skusForMedia.length > 0
      ? await db
          .select({
            marketplaceSku: unmappedMarketplaceProducts.marketplaceSku,
            rawPayload: unmappedMarketplaceProducts.rawPayload,
          })
          .from(unmappedMarketplaceProducts)
          .where(
            and(
              eq(unmappedMarketplaceProducts.companyId, companyId),
              inArray(unmappedMarketplaceProducts.marketplaceSku, skusForMedia)
            )
          )
      : []
  const fallbackImageMap = new Map<string, string[]>()
  for (const row of fallbackPayloads) {
    const imgs = extractImagesFromRawPayload(row.rawPayload)
    if (imgs.length > 0 && !fallbackImageMap.has(row.marketplaceSku)) {
      fallbackImageMap.set(row.marketplaceSku, imgs)
    }
  }

  const metaObj =
    integration.metadata && typeof integration.metadata === 'object'
      ? (integration.metadata as Record<string, unknown>)
      : {}
  const productSyncSettings =
    metaObj.productSync && typeof metaObj.productSync === 'object'
      ? (metaObj.productSync as Record<string, unknown>)
      : {}
  const allowPreorder = Boolean(productSyncSettings.allowPreorder)
  const warehouseCountry = (company?.warehouseCountry || company?.country || 'DE').toUpperCase().slice(0, 2)

  const seenProviderKeys = new Set<string>()
  const warnings: string[] = []
  const feedItems: GalaxusFeedSourceItem[] = []

  for (const mapping of mappings) {
    const central = productMap.get(mapping.productId)
    if (!central) continue

    const profile = profileMap.get(central.id)
    // Exclude EOL / inactive items from feeds per Galaxus spec
    if (profile?.isEol) {
      continue
    }

    const providerKey = (mapping.marketplaceSku || central.sku || '').trim()
    if (!isValidGalaxusProviderKey(providerKey)) {
      warnings.push(`SKU '${providerKey}' übersprungen: ProviderKey ungültig (nur ASCII 32-126, 1-50 Zeichen).`)
      continue
    }

    // F&L Rule: B-Ware stays on its own SKUs and is never mapped to normal SKUs
    if (isBWareCrossMapping({ sku: central.sku, title: central.title }, { sku: providerKey, title: central.title })) {
      warnings.push(
        `SKU '${providerKey}' (Produkt '${central.sku}') übersprungen: B-Ware darf niemals mit regulären A-Ware SKUs gemappt werden.`
      )
      continue
    }

    if (seenProviderKeys.has(providerKey)) {
      warnings.push(`Doppelter ProviderKey '${providerKey}' übersprungen (ProviderKey muss eindeutig sein).`)
      continue
    }
    seenProviderKeys.add(providerKey)

    // Collect GTINs (mapping.ean first, then central.ean comma-separated)
    const rawEanParts = [
      ...(mapping.ean ? mapping.ean.split(',') : []),
      ...(central.ean ? central.ean.split(',') : []),
    ]
    const gtins: string[] = []
    for (const part of rawEanParts) {
      const normalized = normalizeGtin(part)
      if (normalized && !gtins.includes(normalized)) {
        gtins.push(normalized)
      }
    }

    if (gtins.length === 0) {
      warnings.push(`SKU '${providerKey}': Keine gültige EAN/GTIN (8/12/13/14-stellig) hinterlegt.`)
    }

    const override = options?.overrideUpdatesBySku?.get(providerKey) || options?.overrideUpdatesBySku?.get(central.sku)

    // Compute channel price honoring configured channel price rules (never override channel prices)
    const channelCalc = calculateChannelPrice({
      product: {
        sku: central.sku,
        price: override?.price !== undefined ? override.price : central.price,
        reducedPrice: override?.reducedPrice !== undefined ? override.reducedPrice : central.reducedPrice,
        msrp: override?.msrp !== undefined ? override.msrp : central.msrp,
      },
      integration: {
        id: integration.id,
        type: integration.type,
        isActive: integration.isActive,
        metadata: integration.metadata,
      },
      mapping: {
        marketplaceSku: mapping.marketplaceSku,
        marketplaceProductId: mapping.marketplaceProductId,
        priceModifierType: mapping.priceModifierType,
        priceModifierValue: mapping.priceModifierValue,
        syncPrice: mapping.syncPrice,
      },
    })

    // VAT rate percentage: prefer product taxRate if present, else integration vatRate (default 19)
    const productVatPct =
      central.taxRate !== null && central.taxRate !== undefined && !isNaN(Number(central.taxRate))
        ? Number(central.taxRate) * 100
        : config.vatRate
    const vatRatePct = Number.isFinite(productVatPct) && productVatPct >= 0 ? productVatPct : config.vatRate
    const grossPrice = channelCalc.finalPrice > 0 ? channelCalc.finalPrice : Number(central.price || 0)
    const priceExclVat = vatRatePct > 0 ? grossPrice / (1 + vatRatePct / 100) : grossPrice

    // Stock calculation (honors preorder rule & mapping.syncStock)
    let stock =
      override?.stock !== undefined
        ? override.stock
        : central.currentStock !== null && central.currentStock !== undefined
        ? Number(central.currentStock)
        : 0
    if (central.isPreorder && stock > 0 && !allowPreorder) {
      stock = 0
    }
    if (!mapping.syncStock) {
      stock = 0
    }

    // ManufacturerKey must be min 4 chars per Galaxus spec
    const rawMpn = (profile?.manufacturerKey || central.sku || '').trim()
    const manufacturerKey = rawMpn.length >= 4 ? rawMpn.slice(0, 50) : ''

    const hierarchy = parseCategoryHierarchy(central.category, profile, {
      defaultCategoryGroup1: config.defaultCategoryGroup1,
      defaultCategoryGroup2: config.defaultCategoryGroup2,
      defaultCategoryGroup3: config.defaultCategoryGroup3,
      defaultProductCategory: config.defaultProductCategory,
    })

    const gpsrSource = central.gpsrDetails || company?.gpsrDetails || null
    const gpsrNameAddress = formatGalaxusGpsrAddress(gpsrSource)
    const gpsrEmailUrl = (gpsrSource?.email || gpsrSource?.url || '').trim().slice(0, 200)

    // Media URLs
    const profileImages = [
      ...(profile?.mainImageUrl ? [profile.mainImageUrl] : []),
      ...(Array.isArray(profile?.imageUrls) ? profile.imageUrls : []),
    ].filter((u) => typeof u === 'string' && u.startsWith('https://'))
    const fallbackImages = fallbackImageMap.get(central.sku) || []
    const allImages = Array.from(new Set([...profileImages, ...fallbackImages]))

    // Specifications (German mandatory per item for Stage 2 product creation)
    const specsMap = new Map<string, string>()
    if (Array.isArray(profile?.specifications)) {
      for (const s of profile.specifications) {
        if (s?.key?.trim() && s?.value?.trim()) {
          specsMap.set(s.key.trim(), s.value.trim())
        }
      }
    }
    if (central.color?.trim() && !specsMap.has('Farbe')) {
      specsMap.set('Farbe', central.color.trim())
    }
    if (central.size?.trim() && !specsMap.has('Grösse') && !specsMap.has('Größe')) {
      specsMap.set('Grösse', central.size.trim())
    }
    if (central.weight && Number(central.weight) > 0 && !specsMap.has('Gewicht')) {
      specsMap.set('Gewicht', `${formatGalaxusDecimal(Number(central.weight), 3)} kg`)
    }
    if (central.brand?.trim() && !specsMap.has('Marke')) {
      specsMap.set('Marke', central.brand.trim())
    }

    const specifications = Array.from(specsMap.entries()).map(([key, value]) => ({ key, value }))
    if (specifications.length === 0) {
      warnings.push(
        `SKU '${providerKey}': Mindestens eine deutsche Spezifikation (z.B. Farbe, Größe, Marke) fehlt für SpecificationData.`
      )
    }

    const variantName =
      profile?.variantName ||
      (central.parentId ? parentTitleMap.get(central.parentId) : undefined) ||
      undefined

    feedItems.push({
      providerKey,
      productId: central.id,
      centralSku: central.sku,
      title: central.title,
      description: central.description,
      brand: central.brand,
      category: central.category,
      color: central.color,
      size: central.size,
      gtins,
      manufacturerKey,
      priceExclVat,
      suggestedRetailPriceInclVat: channelCalc.msrp,
      vatRatePercentage: vatRatePct,
      quantityOnStock: Math.max(0, Math.floor(stock)),
      leadTimeDays: profile?.leadTimeDays ?? config.defaultLeadTimeDays ?? null,
      restockTimeDays: profile?.restockTimeDays ?? config.defaultRestockTimeDays ?? null,
      warehouseCountry,
      weightKg: central.weight ? Number(central.weight) : null,
      lengthCm: profile?.lengthCm ? Number(profile.lengthCm) : null,
      widthCm: profile?.widthCm ? Number(profile.widthCm) : null,
      heightCm: profile?.heightCm ? Number(profile.heightCm) : null,
      countryOfOrigin: (central.countryOfOrigin || 'DE').toUpperCase().slice(0, 2),
      variantName,
      categoryGroup1: hierarchy.categoryGroup1,
      categoryGroup2: hierarchy.categoryGroup2,
      categoryGroup3: hierarchy.categoryGroup3,
      productCategory: hierarchy.productCategory,
      gpsrNameAddress,
      gpsrEmailUrl,
      weeeNumber: profile?.weeeNumber || config.weeeNumber || null,
      taricCode: central.hsCode || null,
      mainImageUrl: allImages[0] || null,
      imageUrls: allImages.slice(1),
      energyLabelUrl: profile?.energyLabelUrl || null,
      specifications,
      accessoryKeys: Array.isArray(profile?.accessoryKeys) ? profile.accessoryKeys : [],
    })
  }

  return {
    providerName,
    itemsCount: feedItems.length,
    warnings,
    stockPricingCsv: buildStockPricingCsv(feedItems, providerName, config.currency),
    productDataCsv: buildProductDataCsv(feedItems, providerName),
    mediaDataCsv: buildMediaDataCsv(feedItems, providerName),
    specificationDataCsv: buildSpecificationDataCsv(feedItems, providerName),
    accessoryDataCsv: buildAccessoryDataCsv(feedItems, providerName),
  }
}
