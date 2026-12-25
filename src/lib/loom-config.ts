import { decryptSecret } from './secret-crypto'

export type LoomKnownShopCode = 'DE' | 'NL' | 'SE' | 'TBD' | 'VD'
export type LoomShopCode = LoomKnownShopCode | string
export type LoomCurrency = 'EUR' | 'SEK' | 'GBP' | 'PLN' | 'CHF' | string

export interface LoomShopPreset {
  shopCode: LoomKnownShopCode
  label: string
  brandSite: string
  currency: 'EUR' | 'SEK'
  locale: string
  defaultPriceRule: {
    priceBase: 'standard' | 'reduced' | 'msrp' | 'all'
    priceModifierType: 'none' | 'percentage' | 'fixed'
    priceModifierValue: number
    enableCurrencyConversion: boolean
    targetCurrency: 'EUR' | 'SEK'
    exchangeRate: number
    roundingMode: 'decimals' | 'round'
  }
  priceRuleNote: string
}

export const LOOM_SHOP_PRESETS: Record<LoomKnownShopCode, LoomShopPreset> = {
  DE: {
    shopCode: 'DE',
    label: 'Loom DE (Dress For Less)',
    brandSite: 'Dress For Less',
    currency: 'EUR',
    locale: 'de_de',
    defaultPriceRule: {
      priceBase: 'standard',
      priceModifierType: 'none',
      priceModifierValue: 0,
      enableCurrencyConversion: false,
      targetCurrency: 'EUR',
      exchangeRate: 1,
      roundingMode: 'decimals',
    },
    priceRuleNote: 'Standard-Basispreis, kein Aufschlag, EUR',
  },
  NL: {
    shopCode: 'NL',
    label: 'Loom NL (Secret Sales NL)',
    brandSite: 'Secret Sales NL',
    currency: 'EUR',
    locale: 'nl_nl',
    defaultPriceRule: {
      priceBase: 'reduced',
      priceModifierType: 'fixed',
      priceModifierValue: 5,
      enableCurrencyConversion: false,
      targetCurrency: 'EUR',
      exchangeRate: 1,
      roundingMode: 'decimals',
    },
    priceRuleNote: 'Reduzierter Basispreis + 5,00 € fix, EUR',
  },
  SE: {
    shopCode: 'SE',
    label: 'Loom SE (Afound)',
    brandSite: 'Afound',
    currency: 'SEK',
    locale: 'sv_se',
    defaultPriceRule: {
      priceBase: 'reduced',
      priceModifierType: 'fixed',
      priceModifierValue: 5,
      enableCurrencyConversion: true,
      targetCurrency: 'SEK',
      exchangeRate: 11,
      roundingMode: 'round',
    },
    priceRuleNote: 'Reduzierter Basispreis + 5,00 € fix, SEK (Kurs 11, gerundet)',
  },
  TBD: {
    shopCode: 'TBD',
    label: 'Loom TBD (ToBeDressed)',
    brandSite: 'ToBeDressed',
    currency: 'EUR',
    locale: 'nl_nl_tbd',
    defaultPriceRule: {
      priceBase: 'reduced',
      priceModifierType: 'fixed',
      priceModifierValue: 5,
      enableCurrencyConversion: false,
      targetCurrency: 'EUR',
      exchangeRate: 1,
      roundingMode: 'decimals',
    },
    priceRuleNote: 'Reduzierter Basispreis + 5,00 € fix, EUR',
  },
  VD: {
    shopCode: 'VD',
    label: 'Loom VD (V&D)',
    brandSite: 'V&D',
    currency: 'EUR',
    locale: 'nl_nl_vd',
    defaultPriceRule: {
      priceBase: 'reduced',
      priceModifierType: 'fixed',
      priceModifierValue: 5,
      enableCurrencyConversion: false,
      targetCurrency: 'EUR',
      exchangeRate: 1,
      roundingMode: 'decimals',
    },
    priceRuleNote: 'Reduzierter Basispreis + 5,00 € fix, EUR',
  },
}

export const LOOM_PRODUCTION_BASE_URL = 'https://api-loom.secretsales.com'

export const LOOM_SHOP_CODES: LoomKnownShopCode[] = ['DE', 'NL', 'SE', 'TBD', 'VD']

export interface LoomCachedCarrier {
  code: string
  name: string
}

export interface LoomCachedReason {
  code: string
  name: string
  action: 'refund' | 'cancel' | 'reject' | string
}

export interface LoomIntegrationConfig {
  integrationId?: string
  shopCode: string
  shopLabel: string
  baseUrl: string
  apiKey: string
  currency: LoomCurrency
  syncStock: boolean
  syncPrice: boolean
  syncOrders: boolean
  autoAcceptOrders: boolean
  lastOrderPollAt?: string | null
  lastCarrierSyncAt?: string | null
  cachedCarriers?: LoomCachedCarrier[]
  cachedRefundReasons?: Record<string, LoomCachedReason[]>
  remoteShopId?: string | null
  lastConnectionTestAt?: number
  lastConnectionTestOk?: boolean
  lastConnectionTestMessage?: string
}

export function normalizeLoomShopCode(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
}

export function getLoomShopPreset(shopCode: string | null | undefined): LoomShopPreset | null {
  const code = normalizeLoomShopCode(shopCode)
  if (code in LOOM_SHOP_PRESETS) {
    return LOOM_SHOP_PRESETS[code as LoomKnownShopCode]
  }
  return null
}

/**
 * Normalizes a configured Loom Seller API base URL.
 * Empty string means unconfigured; production default is LOOM_PRODUCTION_BASE_URL.
 */
export function normalizeLoomBaseUrl(rawUrl: string | null | undefined): string {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return ''
  return trimmed.replace(/\/+$/, '')
}

export function isValidLoomBaseUrl(rawUrl: string | null | undefined): boolean {
  const normalized = normalizeLoomBaseUrl(rawUrl)
  if (!normalized) return false
  try {
    const parsed = new URL(normalized)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Formats a Date into Loom's query parameter timestamp format:
 * "Y-m-d H:i:s" in UTC (space instead of T, no timezone suffix).
 */
export function formatLoomUtcTimestamp(input: Date | string | number): string {
  const d = input instanceof Date ? input : new Date(input)
  if (isNaN(d.getTime())) {
    throw new Error(`Invalid date for Loom timestamp: ${String(input)}`)
  }
  const pad2 = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  )
}

/**
 * Builds the default `metadata.productSync` object for a Loom shop.
 * Note: Both stock and price sync default to FALSE so existing Mirakl
 * integrations can continue running safely until Alexander switches over.
 */
export function buildDefaultLoomProductSync(
  shopCode: string,
  overrides?: Partial<{
    syncStock: boolean
    syncPrice: boolean
    currency: string
  }>
) {
  const preset = getLoomShopPreset(shopCode)
  const rule = preset?.defaultPriceRule ?? {
    priceBase: 'standard' as const,
    priceModifierType: 'none' as const,
    priceModifierValue: 0,
    enableCurrencyConversion: (overrides?.currency || 'EUR') !== 'EUR',
    targetCurrency: overrides?.currency || 'EUR',
    exchangeRate: overrides?.currency === 'SEK' ? 11 : 1,
    roundingMode: overrides?.currency === 'SEK' ? ('round' as const) : ('decimals' as const),
  }

  const syncStock = Boolean(overrides?.syncStock ?? false)
  const syncPrice = Boolean(overrides?.syncPrice ?? false)

  return {
    enabled: syncStock || syncPrice,
    syncStock,
    syncPrice,
    allowPreorder: false,
    priceModifierType: rule.priceModifierType,
    priceModifierValue: rule.priceModifierValue,
    priceBase: rule.priceBase,
    enableCurrencyConversion: rule.enableCurrencyConversion,
    targetCurrency: overrides?.currency || rule.targetCurrency,
    exchangeRate: rule.exchangeRate,
    roundingMode: rule.roundingMode,
  }
}

export function isLoomMarketplace(marketplace: string | null | undefined): boolean {
  if (!marketplace) return false
  const lower = marketplace.toLowerCase().trim()
  return lower === 'loom' || lower.startsWith('loom_')
}

/**
 * Canonical `orders.marketplace` key for a Loom shop integration,
 * e.g. 'loom_de', 'loom_nl', 'loom_se', 'loom_tbd', 'loom_vd'.
 */
export function getLoomOrderMarketplaceKey(integration: {
  type?: string | null
  sellerId?: string | null
  metadata?: any
}): string {
  const meta = (integration.metadata as Record<string, any>) || {}
  const loomMeta = (meta.loom as Record<string, any>) || {}
  const rawCode = normalizeLoomShopCode(loomMeta.shopCode || integration.sellerId || '')
  if (rawCode) {
    return `loom_${rawCode.toLowerCase()}`
  }
  return 'loom'
}

export function formatLoomDisplayName(
  marketplaceOrIntegration:
    | string
    | {
        type?: string | null
        sellerId?: string | null
        metadata?: any
      }
): string {
  if (typeof marketplaceOrIntegration === 'string') {
    const lower = marketplaceOrIntegration.toLowerCase().trim()
    if (lower === 'loom') return 'Secret Sales (Loom)'
    if (lower.startsWith('loom_')) {
      const code = normalizeLoomShopCode(lower.slice(5))
      const preset = getLoomShopPreset(code)
      return preset ? preset.label : `Loom ${code}`
    }
    return marketplaceOrIntegration
  }

  const meta = (marketplaceOrIntegration.metadata as Record<string, any>) || {}
  const customName = typeof meta.customName === 'string' && meta.customName.trim() ? meta.customName.trim() : ''
  if (customName) return customName

  const loomMeta = (meta.loom as Record<string, any>) || {}
  const code = normalizeLoomShopCode(loomMeta.shopCode || marketplaceOrIntegration.sellerId || '')
  if (loomMeta.shopLabel && typeof loomMeta.shopLabel === 'string') {
    return loomMeta.shopLabel
  }
  const preset = getLoomShopPreset(code)
  if (preset) return preset.label
  return code ? `Loom ${code}` : 'Secret Sales (Loom)'
}

export function resolveLoomConfigFromIntegration(integration: {
  id?: string
  sellerId?: string | null
  apiKey?: string | null
  environment?: string | null
  metadata?: any
}): LoomIntegrationConfig {
  const meta = (integration.metadata as Record<string, any>) || {}
  const loomMeta = (meta.loom as Record<string, any>) || {}
  const productSync = (meta.productSync as Record<string, any>) || {}

  const shopCode = normalizeLoomShopCode(loomMeta.shopCode || integration.sellerId || '')
  const preset = getLoomShopPreset(shopCode)

  const shopLabel =
    (typeof loomMeta.shopLabel === 'string' && loomMeta.shopLabel.trim()) ||
    (typeof meta.customName === 'string' && meta.customName.trim()) ||
    preset?.label ||
    (shopCode ? `Loom ${shopCode}` : 'Secret Sales (Loom)')

  const baseUrl = normalizeLoomBaseUrl(loomMeta.baseUrl || integration.environment || '')
  const decryptedApiKey = decryptSecret(integration.apiKey) || ''

  const currency: LoomCurrency =
    (typeof loomMeta.currency === 'string' && loomMeta.currency.trim()) ||
    (typeof productSync.targetCurrency === 'string' && productSync.targetCurrency.trim()) ||
    preset?.currency ||
    'EUR'

  const syncStock =
    loomMeta.syncStock !== undefined
      ? Boolean(loomMeta.syncStock)
      : productSync.syncStock !== undefined
      ? Boolean(productSync.syncStock)
      : false

  const syncPrice =
    loomMeta.syncPrice !== undefined
      ? Boolean(loomMeta.syncPrice)
      : productSync.syncPrice !== undefined
      ? Boolean(productSync.syncPrice)
      : false

  const syncOrders = loomMeta.syncOrders !== undefined ? Boolean(loomMeta.syncOrders) : false
  const autoAcceptOrders = loomMeta.autoAcceptOrders !== undefined ? Boolean(loomMeta.autoAcceptOrders) : true

  return {
    integrationId: integration.id,
    shopCode,
    shopLabel,
    baseUrl,
    apiKey: decryptedApiKey,
    currency: currency.toUpperCase(),
    syncStock,
    syncPrice,
    syncOrders,
    autoAcceptOrders,
    lastOrderPollAt: typeof loomMeta.lastOrderPollAt === 'string' ? loomMeta.lastOrderPollAt : null,
    lastCarrierSyncAt: typeof loomMeta.lastCarrierSyncAt === 'string' ? loomMeta.lastCarrierSyncAt : null,
    cachedCarriers: Array.isArray(loomMeta.cachedCarriers) ? loomMeta.cachedCarriers : undefined,
    cachedRefundReasons:
      loomMeta.cachedRefundReasons && typeof loomMeta.cachedRefundReasons === 'object'
        ? loomMeta.cachedRefundReasons
        : undefined,
    remoteShopId: typeof loomMeta.remoteShopId === 'string' ? loomMeta.remoteShopId : null,
    lastConnectionTestAt: typeof loomMeta.lastConnectionTestAt === 'number' ? loomMeta.lastConnectionTestAt : undefined,
    lastConnectionTestOk: typeof loomMeta.lastConnectionTestOk === 'boolean' ? loomMeta.lastConnectionTestOk : undefined,
    lastConnectionTestMessage:
      typeof loomMeta.lastConnectionTestMessage === 'string' ? loomMeta.lastConnectionTestMessage : undefined,
  }
}
