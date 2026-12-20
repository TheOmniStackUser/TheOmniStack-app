import { decryptSecret } from './secret-crypto'

export type GalaxusEnvironment = 'production' | 'sandbox'

export interface GalaxusIntegrationConfig {
  host: string
  port: number
  username: string
  password?: string
  sshPrivateKey?: string
  sshPassphrase?: string
  providerName: string
  supplierId: string
  environment: GalaxusEnvironment
  productFeedDir: string
  ediInboundDir: string
  ediOutboundDir: string
  currency: 'EUR' | 'CHF'
  vatRate: number
  syncStockPrice: boolean
  syncProductData: boolean
  syncOrders: boolean
  deleteProcessedEdi: boolean
  autoOrderResponse: boolean
  defaultLeadTimeDays?: number
  defaultRestockTimeDays?: number
  defaultCategoryGroup1?: string
  defaultCategoryGroup2?: string
  defaultCategoryGroup3?: string
  defaultProductCategory?: string
  weeeNumber?: string
  lastAuthErrorAt?: number
  lastAuthErrorMessage?: string
  lastFeedSync?: {
    timestamp?: number
    status?: 'success' | 'error'
    error?: string
    stockPricingCount?: number
    productDataCount?: number
    mediaDataCount?: number
    specificationDataCount?: number
    accessoryDataCount?: number
  }
  lastEdiSync?: {
    timestamp?: number
    status?: 'success' | 'error'
    error?: string
    importedOrders?: number
    processedCancels?: number
    processedReturns?: number
  }
}

export const GALAXUS_DEFAULT_HOST = 'ftp.digitecgalaxus.ch'
export const GALAXUS_DEFAULT_PORT = 22

export function getDefaultGalaxusEdiDirs(environment: GalaxusEnvironment): {
  ediInboundDir: string
  ediOutboundDir: string
} {
  const folderEnv = environment === 'sandbox' ? 'Test' : 'Live'
  return {
    ediInboundDir: `/OrderData_EU/${folderEnv}/dg2partner`,
    ediOutboundDir: `/OrderData_EU/${folderEnv}/partner2dg`,
  }
}

export function normalizeSftpDir(dir: string | null | undefined, fallback: string): string {
  const raw = (dir || '').trim()
  if (!raw) return fallback
  const withLeadingSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, '') : withLeadingSlash
}

/**
 * Strips disallowed characters from Galaxus filenames.
 * Galaxus forbids spaces and: * ? ! | \ / ' " { } < > ; , ^ ( ) $ ~
 */
export function sanitizeGalaxusFilenameSegment(value: string, fallback = 'UNKNOWN'): string {
  const cleaned = String(value || '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[*?!|\\/'"{}<>;,^()$~]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '')
  return cleaned || fallback
}

/**
 * Formats a unique timestamp YYYYMMDDHHmmssSSS (17 digits) so no two EDI files
 * collide (Galaxus deletes files whose filename was already used).
 */
export function formatGalaxusFileTimestamp(date: Date = new Date()): string {
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const pad3 = (n: number) => String(n).padStart(3, '0')
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}` +
    `${pad3(date.getUTCMilliseconds())}`
  )
}

/**
 * Builds an outgoing EDI XML filename:
 * G<TYPE>_<SupplierId>_<OrderId>_<ownDocumentNo>_<Timestamp>.xml
 */
export function buildGalaxusEdiFilename(params: {
  type: 'ORDR' | 'DELR' | 'EOLN' | 'CANR' | 'SURN'
  supplierId: string
  orderId: string
  documentNo: string
  timestamp?: Date
}): string {
  const supplier = sanitizeGalaxusFilenameSegment(params.supplierId, 'SUPPLIER')
  const order = sanitizeGalaxusFilenameSegment(params.orderId, 'ORDER')
  const doc = sanitizeGalaxusFilenameSegment(params.documentNo, 'DOC')
  const ts = formatGalaxusFileTimestamp(params.timestamp || new Date())
  return `G${params.type}_${supplier}_${order}_${doc}_${ts}.xml`
}

export function buildGalaxusExportInvoiceFilename(orderId: string, invoiceNo: string): string {
  const order = sanitizeGalaxusFilenameSegment(orderId, 'ORDER')
  const inv = sanitizeGalaxusFilenameSegment(invoiceNo, 'INV')
  return `${order}_${inv}.pdf`
}

export function buildGalaxusFeedFilename(
  feedType: 'StockPricingData' | 'ProductData' | 'MediaData' | 'SpecificationData' | 'AccessoryData',
  providerName: string
): string {
  const provider = sanitizeGalaxusFilenameSegment(providerName, 'Provider')
  return `${feedType}_${provider}.csv`
}

/**
 * Resolves a GalaxusIntegrationConfig from a marketplace_integrations DB row,
 * decrypting stored secrets on demand.
 */
interface GalaxusMetadataRecord {
  host?: string
  port?: number | string
  providerName?: string
  supplierId?: string
  environment?: GalaxusEnvironment
  encryptedPrivateKey?: string
  encryptedPassphrase?: string
  productFeedDir?: string
  ediInboundDir?: string
  ediOutboundDir?: string
  currency?: string
  vatRate?: number | string
  syncStockPrice?: boolean
  syncProductData?: boolean
  syncOrders?: boolean
  deleteProcessedEdi?: boolean
  autoOrderResponse?: boolean
  defaultLeadTimeDays?: number | string | null
  defaultRestockTimeDays?: number | string | null
  defaultCategoryGroup1?: string
  defaultCategoryGroup2?: string
  defaultCategoryGroup3?: string
  defaultProductCategory?: string
  weeeNumber?: string
  lastAuthErrorAt?: number
  lastAuthErrorMessage?: string
  lastFeedSync?: GalaxusIntegrationConfig['lastFeedSync']
  lastEdiSync?: GalaxusIntegrationConfig['lastEdiSync']
}

export function resolveGalaxusConfigFromIntegration(integration: {
  clientId?: string | null
  clientSecret?: string | null
  sellerId?: string | null
  environment?: string | null
  metadata?: unknown
}): GalaxusIntegrationConfig {
  const meta =
    integration.metadata && typeof integration.metadata === 'object'
      ? (integration.metadata as { galaxus?: GalaxusMetadataRecord })
      : {}
  const g: GalaxusMetadataRecord = meta.galaxus && typeof meta.galaxus === 'object' ? meta.galaxus : {}

  const environment: GalaxusEnvironment =
    integration.environment === 'sandbox' || g.environment === 'sandbox' ? 'sandbox' : 'production'
  const defaultEdi = getDefaultGalaxusEdiDirs(environment)

  const decryptedPassword = decryptSecret(integration.clientSecret) || undefined
  const decryptedKey = decryptSecret(g.encryptedPrivateKey) || undefined
  const decryptedPassphrase = decryptSecret(g.encryptedPassphrase) || undefined

  const vatParsed = Number(g.vatRate)
  const portParsed = Number(g.port)

  return {
    host: (g.host || GALAXUS_DEFAULT_HOST).trim(),
    port: Number.isInteger(portParsed) && portParsed > 0 ? portParsed : GALAXUS_DEFAULT_PORT,
    username: (integration.clientId || '').trim(),
    password: decryptedPassword,
    sshPrivateKey: decryptedKey,
    sshPassphrase: decryptedPassphrase,
    providerName: (g.providerName || '').trim(),
    supplierId: (integration.sellerId || g.supplierId || '').trim(),
    environment,
    productFeedDir: normalizeSftpDir(g.productFeedDir, '/ProductData'),
    ediInboundDir: normalizeSftpDir(g.ediInboundDir, defaultEdi.ediInboundDir),
    ediOutboundDir: normalizeSftpDir(g.ediOutboundDir, defaultEdi.ediOutboundDir),
    currency: g.currency === 'CHF' ? 'CHF' : 'EUR',
    vatRate: !isNaN(vatParsed) && vatParsed >= 0 ? vatParsed : 19,
    syncStockPrice: g.syncStockPrice !== false,
    syncProductData: g.syncProductData !== false,
    syncOrders: g.syncOrders !== false,
    deleteProcessedEdi: g.deleteProcessedEdi !== false,
    autoOrderResponse: g.autoOrderResponse !== false,
    defaultLeadTimeDays:
      g.defaultLeadTimeDays !== undefined && g.defaultLeadTimeDays !== null && g.defaultLeadTimeDays !== ''
        ? Number(g.defaultLeadTimeDays)
        : undefined,
    defaultRestockTimeDays:
      g.defaultRestockTimeDays !== undefined && g.defaultRestockTimeDays !== null && g.defaultRestockTimeDays !== ''
        ? Number(g.defaultRestockTimeDays)
        : undefined,
    defaultCategoryGroup1: g.defaultCategoryGroup1 || undefined,
    defaultCategoryGroup2: g.defaultCategoryGroup2 || undefined,
    defaultCategoryGroup3: g.defaultCategoryGroup3 || undefined,
    defaultProductCategory: g.defaultProductCategory || undefined,
    weeeNumber: g.weeeNumber || undefined,
    lastAuthErrorAt: typeof g.lastAuthErrorAt === 'number' ? g.lastAuthErrorAt : undefined,
    lastAuthErrorMessage: typeof g.lastAuthErrorMessage === 'string' ? g.lastAuthErrorMessage : undefined,
    lastFeedSync: g.lastFeedSync,
    lastEdiSync: g.lastEdiSync,
  }
}

/**
 * F&L Rule: Detects whether a SKU or title represents B-Ware (2nd choice / returned goods).
 * B-Ware must stay on its own SKUs and never be mapped to normal (A-Ware) SKUs.
 */
export function isBWareIdentifier(sku?: string | null, title?: string | null): boolean {
  const s = (sku || '').trim()
  const t = (title || '').trim()
  const skuPattern = /(?:^|[-_\s/])(?:b-?ware|bware|bw)(?:$|[-_\s/0-9])/i
  const titlePattern = /\b(?:b-?ware|bware|2\.\s*wahl|zweite\s+wahl|retourenware)\b/i
  return skuPattern.test(s) || titlePattern.test(t)
}

export function isBWareCrossMapping(
  central: { sku?: string | null; title?: string | null },
  marketplace: { sku?: string | null; title?: string | null }
): boolean {
  const centralIsBWare = isBWareIdentifier(central.sku, central.title)
  const marketplaceIsBWare = isBWareIdentifier(marketplace.sku, marketplace.title)
  return centralIsBWare !== marketplaceIsBWare
}

/**
 * Validates Galaxus ProviderKey rules: ASCII 32-126, non-empty, max 50 chars.
 */
export function isValidGalaxusProviderKey(key: string | null | undefined): boolean {
  if (!key) return false
  const trimmed = key.trim()
  if (trimmed.length === 0 || trimmed.length > 50) return false
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code < 32 || code > 126) return false
  }
  return true
}

/**
 * Formats an EAN/GTIN as valid 8/12/13/14-digit string, or null if invalid.
 */
export function normalizeGtin(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  if ([8, 12, 13, 14].includes(digits.length)) {
    return digits
  }
  return null
}

/**
 * Formats an EAN/GTIN as 14-digit GTIN with leading zeros for OpenTRANS INTERNATIONAL_PID.
 */
export function formatGtin14(raw: string | null | undefined): string | null {
  const digits = (raw || '').replace(/\D/g, '')
  if (!digits || digits.length > 14) return null
  return digits.padStart(14, '0')
}
