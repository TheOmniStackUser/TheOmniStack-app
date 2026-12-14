import { and, eq, inArray, ne, or } from 'drizzle-orm'
import { db } from '@/db/client'
import { companies } from '@/db/schema/companies'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { orderItems, orders } from '@/db/schema/orders'
import { products } from '@/db/schema/products'
import { normalizePostalCode, splitStreet } from '@/lib/postal-codes'
import {
  extractUsStateFromCity,
  formatDhlConsigneeState,
  normalizeUsStateCode,
  resolveOrderCustomsOverrides,
  resolveShippingState,
  type StoredOrderCustomsItem,
} from '@/lib/order-address'

export interface DhlShippingZone {
  id: string
  name: string
  billingNumber: string
  returnBillingNumber: string
  productCode: string
  description: string
}

export interface DhlProduct {
  id: string
  productCode: string
  name: string
  billingNumber?: string
  returnBillingNumber?: string
  returnType: string
  exportAllowed: boolean
  additionalServices: string[]
}

export interface DhlConfig {
  username: string
  password: string
  apiKey: string
  apiSecret?: string
  accountNumber?: string
  environment: 'production' | 'sandbox'
  defaultWeight?: number
  defaultWeightWarenpost?: number
  defaultWeightWarenpostInternational?: number
  defaultWeightKleinpaket?: number
  defaultWeightKleinpaketInternational?: number
  defaultLengthCm?: number
  defaultWidthCm?: number
  defaultHeightCm?: number
  zones?: DhlShippingZone[]
  products?: DhlProduct[]
  platformReturns?: Record<string, 'none' | 'online' | 'enclosed_with_label' | 'enclosed_without_label'>
  defaultPostalDeliveryDutyPaid?: boolean
}

export interface DhlProductCatalogEntry {
  code: string
  label: string
  procedure: string
  scope: 'domestic' | 'international' | 'return'
  aliases: string[]
}

export const DOMESTIC_DHL_PRODUCT_CODES = ['V01PAK', 'V62WP', 'V62KP', 'V01PRIO'] as const
export const INTERNATIONAL_DHL_PRODUCT_CODES = ['V53WPAK', 'V66WPI', 'V54EPAK', 'V55PAK'] as const

export const DHL_PRODUCT_CATALOG: DhlProductCatalogEntry[] = [
  {
    code: 'V01PAK',
    label: 'DHL Paket',
    procedure: '01',
    scope: 'domestic',
    aliases: ['V01PAK', 'dhl_paket', 'paket', 'dhl paket', 'paket_national', 'domestic'],
  },
  {
    code: 'V01PRIO',
    label: 'DHL Paket Prio',
    procedure: '01',
    scope: 'domestic',
    aliases: ['V01PRIO', 'dhl_paket_prio', 'paket_prio', 'dhl paket prio'],
  },
  {
    code: 'V62WP',
    label: 'Warenpost',
    procedure: '62',
    scope: 'domestic',
    aliases: ['V62WP', 'warenpost', 'warenpost_national', 'warenpost national'],
  },
  {
    code: 'V62KP',
    label: 'DHL Kleinpaket',
    procedure: '62',
    scope: 'domestic',
    aliases: ['V62KP', 'dhl_kleinpaket', 'kleinpaket', 'dhl kleinpaket'],
  },
  {
    code: 'V66WPI',
    label: 'Warenpost International',
    procedure: '66',
    scope: 'international',
    aliases: ['V66WPI', 'warenpost_international', 'warenpost international'],
  },
  {
    code: 'V53WPAK',
    label: 'DHL Paket International',
    procedure: '53',
    scope: 'international',
    aliases: [
      'V53WPAK',
      'V06PAK',
      'dhl_paket_international',
      'paket_international',
      'dhl paket international',
      'dhl_paket_international_premium',
      'international',
    ],
  },
  {
    code: 'V54EPAK',
    label: 'DHL Europaket',
    procedure: '54',
    scope: 'international',
    aliases: [
      'V54EPAK',
      'dhl_europaket',
      'europaket',
      'dhl europaket',
      'dhl_europaeisches_paket',
      'dhl europäisches paket',
    ],
  },
  {
    code: 'V55PAK',
    label: 'DHL Paket Connect',
    procedure: '55',
    scope: 'international',
    aliases: ['V55PAK', 'dhl_paket_connect', 'paket_connect', 'dhl paket connect', 'connect'],
  },
]

export const ALLOWED_DHL_PRODUCT_VALUES = DHL_PRODUCT_CATALOG.map((p) => p.code)

const ISO2_TO_ISO3: Record<string, string> = {
  BD: 'BGD', BE: 'BEL', BF: 'BFA', BG: 'BGR', BA: 'BIH', BB: 'BRB', WF: 'WLF', BL: 'BLM', BM: 'BMU',
  BN: 'BRN', BO: 'BOL', BH: 'BHR', BI: 'BDI', BJ: 'BEN', BT: 'BTN', JM: 'JAM', BV: 'BVT', BW: 'BWA',
  WS: 'WSM', BQ: 'BES', BR: 'BRA', BS: 'BHS', JE: 'JEY', BY: 'BLR', BZ: 'BLZ', RU: 'RUS', RW: 'RWA',
  RS: 'SRB', TL: 'TLS', RE: 'REU', TM: 'TKM', TJ: 'TJK', RO: 'ROU', TK: 'TKL', GW: 'GNB', GU: 'GUM',
  GT: 'GTM', GS: 'SGS', GR: 'GRC', GQ: 'GNQ', GP: 'GLP', JP: 'JPN', GY: 'GUY', GG: 'GGY', GF: 'GUF',
  GE: 'GEO', GD: 'GRD', GB: 'GBR', GA: 'GAB', SV: 'SLV', GN: 'GIN', GM: 'GMB', GL: 'GRL', GI: 'GIB',
  GH: 'GHA', OM: 'OMN', TN: 'TUN', JO: 'JOR', HR: 'HRV', HT: 'HTI', HU: 'HUN', HK: 'HKG', HN: 'HND',
  HM: 'HMD', VE: 'VEN', PR: 'PRI', PS: 'PSE', PW: 'PLW', PT: 'PRT', SJ: 'SJM', PY: 'PRY', IQ: 'IRQ',
  PA: 'PAN', PF: 'PYF', PG: 'PNG', PE: 'PER', PK: 'PAK', PH: 'PHL', PN: 'PCN', PL: 'POL', PM: 'SPM',
  ZM: 'ZMB', EH: 'ESH', EE: 'EST', EG: 'EGY', ZA: 'ZAF', EC: 'ECU', IT: 'ITA', VN: 'VNM', SB: 'SLB',
  ET: 'ETH', SO: 'SOM', ZW: 'ZWE', SA: 'SAU', ES: 'ESP', ER: 'ERI', ME: 'MNE', MD: 'MDA', MG: 'MDG',
  MF: 'MAF', MA: 'MAR', MC: 'MCO', UZ: 'UZB', MM: 'MMR', ML: 'MLI', MO: 'MAC', MN: 'MNG', MH: 'MHL',
  MK: 'MKD', MU: 'MUS', MT: 'MLT', MW: 'MWI', MV: 'MDV', MQ: 'MTQ', MP: 'MNP', MS: 'MSR', MR: 'MRT',
  IM: 'IMN', UG: 'UGA', TZ: 'TZA', MY: 'MYS', MX: 'MEX', IL: 'ISR', FR: 'FRA', IO: 'IOT', SH: 'SHN',
  FI: 'FIN', FJ: 'FJI', FK: 'FLK', FM: 'FSM', FO: 'FRO', NI: 'NIC', NL: 'NLD', NO: 'NOR', NA: 'NAM',
  VU: 'VUT', NC: 'NCL', NE: 'NER', NF: 'NFK', NG: 'NGA', NZ: 'NZL', NP: 'NPL', NR: 'NRU', NU: 'NIU',
  CK: 'COK', XK: 'XKX', CI: 'CIV', CH: 'CHE', CO: 'COL', CN: 'CHN', CM: 'CMR', CL: 'CHL', CC: 'CCK',
  CA: 'CAN', CG: 'COG', CF: 'CAF', CD: 'COD', CZ: 'CZE', CY: 'CYP', CX: 'CXR', CR: 'CRI', CW: 'CUW',
  CV: 'CPV', CU: 'CUB', SZ: 'SWZ', SY: 'SYR', SX: 'SXM', KG: 'KGZ', KE: 'KEN', SS: 'SSD', SR: 'SUR',
  KI: 'KIR', KH: 'KHM', KN: 'KNA', KM: 'COM', ST: 'STP', SK: 'SVK', KR: 'KOR', SI: 'SVN', KP: 'PRK',
  KW: 'KWT', SN: 'SEN', SM: 'SMR', SL: 'SLE', SC: 'SYC', KZ: 'KAZ', KY: 'CYM', SG: 'SGP', SE: 'SWE',
  SD: 'SDN', DO: 'DOM', DM: 'DMA', DJ: 'DJI', DK: 'DNK', VG: 'VGB', DE: 'DEU', YE: 'YEM', DZ: 'DZA',
  US: 'USA', UY: 'URY', YT: 'MYT', UM: 'UMI', LB: 'LBN', LC: 'LCA', LA: 'LAO', TV: 'TUV', TW: 'TWN',
  TT: 'TTO', TR: 'TUR', LK: 'LKA', LI: 'LIE', LV: 'LVA', TO: 'TON', LT: 'LTU', LU: 'LUX', LR: 'LBR',
  LS: 'LSO', TH: 'THA', TF: 'ATF', TG: 'TGO', TD: 'TCD', TC: 'TCA', LY: 'LBY', VA: 'VAT', VC: 'VCT',
  AE: 'ARE', AD: 'AND', AG: 'ATG', AF: 'AFG', AI: 'AIA', VI: 'VIR', IS: 'ISL', IR: 'IRN', AM: 'ARM',
  AL: 'ALB', AO: 'AGO', AQ: 'ATA', AS: 'ASM', AR: 'ARG', AU: 'AUS', AT: 'AUT', AW: 'ABW', IN: 'IND',
  AX: 'ALA', AZ: 'AZE', IE: 'IRL', ID: 'IDN', UA: 'UKR', QA: 'QAT', MZ: 'MOZ',
}

const EU_ISO3_COUNTRIES = new Set([
  'AUT', 'BEL', 'BGR', 'HRV', 'CYP', 'CZE', 'DNK', 'EST', 'FIN', 'FRA', 'DEU', 'GRC', 'HUN', 'IRL',
  'ITA', 'LVA', 'LTU', 'LUX', 'MLT', 'NLD', 'POL', 'PRT', 'ROU', 'SVK', 'SVN', 'ESP', 'SWE', 'MCO',
])

const CONNECT_COUNTRIES = new Set([
  'BE', 'BEL', 'LU', 'LUX', 'NL', 'NLD', 'AT', 'AUT', 'PL', 'POL', 'SK', 'SVK', 'CZ', 'CZE',
])

const EUROPEAN_COUNTRIES = new Set([
  'FR', 'FRA', 'IT', 'ITA', 'ES', 'ESP', 'DK', 'DNK', 'SE', 'SWE', 'FI', 'FIN', 'EE', 'EST',
  'LV', 'LVA', 'LT', 'LTU', 'IE', 'IRL', 'PT', 'PRT', 'GR', 'GRC', 'BG', 'BGR', 'RO', 'ROU',
  'HU', 'HUN', 'HR', 'HRV', 'SI', 'SVN', 'CH', 'CHE', 'GB', 'GBR', 'NO', 'NOR',
])

export function toIso3(code: string | null | undefined): string {
  if (!code) return 'DEU'
  const upper = code.trim().toUpperCase()
  return ISO2_TO_ISO3[upper] ?? (upper.length === 3 ? upper : 'DEU')
}

export function isDomesticDhlCountry(country: string | null | undefined): boolean {
  return toIso3(country) === 'DEU'
}

export function isNonEuDhlCountry(country: string | null | undefined): boolean {
  return !EU_ISO3_COUNTRIES.has(toIso3(country))
}

export const DHL_PDDP_SERVICE_NAME = 'PDDP (Postal Delivered Duty Paid)'

export function hasPddpService(additionalServices?: string[] | null): boolean {
  if (!additionalServices || additionalServices.length === 0) return false
  return additionalServices.some((s) => {
    const normalized = s.trim().toLowerCase()
    return (
      normalized === 'pddp (postal delivered duty paid)' ||
      normalized === 'pddp' ||
      normalized === 'postal delivered duty paid' ||
      normalized === 'postaldeliverydutypaid'
    )
  })
}

export function isDomesticDhlProductCode(code: string): boolean {
  return (DOMESTIC_DHL_PRODUCT_CODES as readonly string[]).includes(code)
}

function normalizeProductAlias(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[\s-]+/g, '_')
}

export function getDhlProductLabel(code: string): string {
  const normalized = code === 'V06PAK' ? 'V53WPAK' : code
  return DHL_PRODUCT_CATALOG.find((p) => p.code === normalized)?.label || normalized
}

export function getDhlDefaultWeightForProduct(productCode: string, config?: DhlConfig | null): number {
  if (productCode === 'V62WP') return config?.defaultWeightWarenpost ?? 0.2
  if (productCode === 'V66WPI') return config?.defaultWeightWarenpostInternational ?? 0.2
  if (productCode === 'V62KP') return config?.defaultWeightKleinpaket ?? 0.5
  return config?.defaultWeight ?? 1
}

export function extractPdfBase64(labelUrl: string | null | undefined): string | null {
  if (!labelUrl || typeof labelUrl !== 'string') return null
  if (labelUrl.startsWith('data:application/pdf;base64,')) {
    return labelUrl.slice('data:application/pdf;base64,'.length)
  }
  return null
}

/**
 * Resolves a caller-supplied `dhlProduct` code or alias (e.g. "V66WPI", "warenpost_international",
 * "DHL Paket International", or a configured product's custom name) into a canonical DHL product code.
 */
export function resolveDhlProductCode(
  input: string,
  config?: DhlConfig | null
): { ok: true; productCode: string; label: string } | { ok: false; error: string } {
  const trimmed = input.trim()
  if (!trimmed) {
    return { ok: false, error: 'dhlProduct cannot be an empty string.' }
  }

  const normalizedInput = normalizeProductAlias(trimmed)

  for (const entry of DHL_PRODUCT_CATALOG) {
    if (entry.aliases.some((alias) => normalizeProductAlias(alias) === normalizedInput)) {
      return { ok: true, productCode: entry.code, label: entry.label }
    }
  }

  if (config?.products) {
    for (const configured of config.products) {
      if (!configured.productCode || configured.productCode === 'V07PAK') continue
      if (configured.name && normalizeProductAlias(configured.name) === normalizedInput) {
        const canonical = configured.productCode === 'V06PAK' ? 'V53WPAK' : configured.productCode
        return {
          ok: true,
          productCode: canonical,
          label: configured.name.trim() || getDhlProductLabel(canonical),
        }
      }
    }
  }

  const allowedSummary = DHL_PRODUCT_CATALOG.map(
    (p) => `${p.code} (${p.aliases[1]})`
  ).join(', ')

  return {
    ok: false,
    error: `Unknown dhlProduct '${trimmed}'. Allowed DHL products: ${allowedSummary}.`,
  }
}

function inferProductCodeFromProcedure(verfahrensId: string, fallbackCode?: string): string | null {
  if (verfahrensId === '01') {
    return fallbackCode === 'V01PRIO' ? 'V01PRIO' : 'V01PAK'
  }
  if (verfahrensId === '53') return 'V53WPAK'
  if (verfahrensId === '54') return 'V54EPAK'
  if (verfahrensId === '55') return 'V55PAK'
  if (verfahrensId === '66') return 'V66WPI'
  if (verfahrensId === '62') {
    return fallbackCode === 'V62KP' ? 'V62KP' : 'V62WP'
  }
  return null
}

function findDomesticZoneFallback(config: DhlConfig): DhlShippingZone | undefined {
  const matchingDomesticProduct =
    config.products?.find((p) => p.productCode === 'V01PAK' && p.billingNumber?.trim()) ??
    config.products?.find((p) => p.billingNumber?.trim())

  return (
    config.zones?.find((z) => z.id === 'domestic' && z.billingNumber?.trim()) ??
    config.zones?.find((z) => z.billingNumber?.trim()) ??
    (matchingDomesticProduct?.billingNumber
      ? {
          id: 'domestic',
          name: matchingDomesticProduct.name,
          billingNumber: matchingDomesticProduct.billingNumber,
          returnBillingNumber: matchingDomesticProduct.returnBillingNumber || '',
          productCode: matchingDomesticProduct.productCode,
          description: '',
        }
      : undefined)
  )
}

function resolveZoneForProduct(config: DhlConfig, productCode: string): DhlShippingZone | undefined {
  const productFromConfig = config.products?.find(
    (p) =>
      (p.productCode === productCode || (productCode === 'V53WPAK' && p.productCode === 'V06PAK')) &&
      p.billingNumber?.trim()
  )
  let zone = config.zones?.find(
    (z) =>
      (z.productCode === productCode ||
        (productCode === 'V53WPAK' &&
          (z.productCode === 'V06PAK' || z.id === 'eu' || z.id === 'international'))) &&
      z.billingNumber?.trim()
  )
  if (!zone && productFromConfig?.billingNumber) {
    zone = {
      id: productCode,
      name: productFromConfig.name,
      billingNumber: productFromConfig.billingNumber,
      returnBillingNumber: productFromConfig.returnBillingNumber || '',
      productCode:
        productFromConfig.productCode === 'V06PAK' ? 'V53WPAK' : productFromConfig.productCode,
      description: '',
    }
  }
  if (!zone) {
    if (productCode === 'V66WPI') {
      const wpiProd = config.products?.find((p) => p.productCode === 'V66WPI' && p.billingNumber?.trim())
      zone =
        config.zones?.find(
          (z) => (z.id === 'warenpost_international' || z.productCode === 'V66WPI') && z.billingNumber?.trim()
        ) ??
        (wpiProd?.billingNumber
          ? {
              id: 'warenpost_international',
              name: 'Warenpost International',
              billingNumber: wpiProd.billingNumber,
              returnBillingNumber: wpiProd.returnBillingNumber || '',
              productCode: 'V66WPI',
              description: '',
            }
          : undefined)
    } else if (['V62WP', 'V62KP'].includes(productCode)) {
      const wpProd = config.products?.find(
        (p) => ['V62WP', 'V62KP'].includes(p.productCode) && p.billingNumber?.trim()
      )
      zone =
        config.zones?.find((z) => z.id === 'warenpost' && z.billingNumber?.trim()) ??
        (wpProd?.billingNumber
          ? {
              id: 'warenpost',
              name: 'Warenpost / Kleinpaket',
              billingNumber: wpProd.billingNumber,
              returnBillingNumber: '',
              productCode,
              description: '',
            }
          : undefined)
    }
  }
  return zone
}

export function getUiSuggestedDhlProductCode(
  country: string | null | undefined,
  config: DhlConfig | null | undefined
): string {
  const hasZone = (prodCode: string) =>
    Boolean(
      config?.zones?.find((z) => z.productCode === prodCode && z.billingNumber?.trim()) ||
        config?.products?.find(
          (p) => p.productCode === prodCode && (p.billingNumber?.trim() || config?.accountNumber)
        )
    )

  const getFirstConfigured = (domesticOnly: boolean) => {
    if (config?.products && config.products.length > 0) {
      const match = config.products.find((p) => {
        if (!p.billingNumber?.trim() && !config.accountNumber) return false
        if (p.productCode === 'V07PAK') return false
        const isDom = isDomesticDhlProductCode(p.productCode)
        return domesticOnly ? isDom : !isDom
      })
      if (match) return match.productCode === 'V06PAK' ? 'V53WPAK' : match.productCode
    }
    if (config?.zones && config.zones.length > 0) {
      const match = config.zones.find((z) => {
        if (!z.billingNumber?.trim()) return false
        if (z.productCode === 'V07PAK') return false
        const isDom = isDomesticDhlProductCode(z.productCode)
        return domesticOnly ? isDom : !isDom
      })
      if (match) return match.productCode === 'V06PAK' ? 'V53WPAK' : match.productCode
    }
    return domesticOnly ? 'V01PAK' : 'V53WPAK'
  }

  if (!country) {
    if (hasZone('V01PAK')) return 'V01PAK'
    return getFirstConfigured(true)
  }

  const c = country.trim().toUpperCase()
  if (['DE', 'DEU'].includes(c)) {
    if (hasZone('V01PAK')) return 'V01PAK'
    if (hasZone('V62WP')) return 'V62WP'
    if (hasZone('V62KP')) return 'V62KP'
    return getFirstConfigured(true)
  }

  if (CONNECT_COUNTRIES.has(c)) {
    if (hasZone('V55PAK')) return 'V55PAK'
    if (hasZone('V53WPAK') || hasZone('V06PAK')) return 'V53WPAK'
    if (hasZone('V66WPI')) return 'V66WPI'
  } else if (EUROPEAN_COUNTRIES.has(c)) {
    if (hasZone('V66WPI')) return 'V66WPI'
    if (hasZone('V53WPAK') || hasZone('V06PAK')) return 'V53WPAK'
  }

  if (hasZone('V66WPI')) return 'V66WPI'
  if (hasZone('V53WPAK') || hasZone('V06PAK')) return 'V53WPAK'
  if (hasZone('V55PAK')) return 'V55PAK'

  return getFirstConfigured(false)
}

export interface CategorizedDhlProductItem {
  productCode: string
  aliases: string[]
  name: string
  configuredName: string | null
  procedure: string
  billingNumber: string
  hasValidBillingNumber: boolean
  returnBillingNumber: string | null
  scope: 'domestic' | 'international'
  isDefault: boolean
  isUiSuggested: boolean
  supportsReturnLabel: boolean
  defaultWeightKg: number
  additionalServices: string[]
  reason?: string
}

/**
 * Lists configured DHL products (with billing numbers) categorized for a destination country
 * (`getProductsCategorizedForCountry` parity), marking which product is the default for
 * `generate_shipping_label` when `dhlProduct` is omitted.
 */
export function getConfiguredDhlProductsForCountry(
  config: DhlConfig,
  country?: string | null
): {
  country: string | null
  countryIso3: string | null
  isDomestic: boolean | null
  defaultProductCode: string | null
  uiSuggestedProductCode: string | null
  availableProducts: CategorizedDhlProductItem[]
  incompatibleProducts: CategorizedDhlProductItem[]
  returnProducts: Array<{
    productCode: string
    name: string
    billingNumber: string
    procedure: string
  }>
} {
  const hasCountry = Boolean(country && country.trim().length > 0)
  const countryIso3 = hasCountry ? toIso3(country) : null
  const isDomestic = countryIso3 ? countryIso3 === 'DEU' : null

  const domesticZone = findDomesticZoneFallback(config)

  // Determine exact default product code that generate_shipping_label / generateDhlLabelsAction uses when omitted
  const resolveDefaultForScope = (dom: boolean): string | null => {
    let candidate = dom ? (domesticZone?.productCode || 'V01PAK') : 'V53WPAK'
    if (candidate === 'V06PAK') candidate = 'V53WPAK'
    if (!dom && isDomesticDhlProductCode(candidate)) {
      const preferredInt =
        config.products?.find(
          (p) => ['V66WPI', 'V53WPAK', 'V55PAK', 'V06PAK'].includes(p.productCode) && p.billingNumber?.trim()
        ) ??
        config.zones?.find(
          (z) => ['V66WPI', 'V53WPAK', 'V55PAK', 'V06PAK'].includes(z.productCode) && z.billingNumber?.trim()
        )
      if (preferredInt) {
        candidate = preferredInt.productCode === 'V06PAK' ? 'V53WPAK' : preferredInt.productCode
      }
    }
    const zone = resolveZoneForProduct(config, candidate)
    if (!zone?.billingNumber) return null
    const clean = zone.billingNumber.replace(/\s/g, '')
    if (clean.length !== 14) return null
    const inferred = inferProductCodeFromProcedure(clean.slice(10, 12), candidate)
    return inferred || candidate
  }

  const defaultProductCode = isDomestic !== null ? resolveDefaultForScope(isDomestic) : null
  const defaultDomesticCode = resolveDefaultForScope(true)
  const defaultInternationalCode = resolveDefaultForScope(false)
  const uiSuggestedProductCode = hasCountry ? getUiSuggestedDhlProductCode(country, config) : null

  const seenCodes = new Set<string>()
  const outboundItems: CategorizedDhlProductItem[] = []
  const returnProducts: Array<{
    productCode: string
    name: string
    billingNumber: string
    procedure: string
  }> = []

  const addProductEntry = (opts: {
    rawCode: string
    configuredName?: string | null
    billingNumber: string
    returnBillingNumber?: string
    returnType?: string
    additionalServices?: string[]
  }) => {
    const code = opts.rawCode === 'V06PAK' ? 'V53WPAK' : opts.rawCode
    const cleanBilling = opts.billingNumber.replace(/\s/g, '')
    if (!cleanBilling) return

    const procedure = cleanBilling.length >= 12 ? cleanBilling.slice(10, 12) : ''
    const isReturn =
      code === 'V07PAK' ||
      code === 'V07PRIO' ||
      (procedure === '07' && !code.includes('PAK'))

    if (isReturn) {
      if (!returnProducts.some((r) => r.productCode === code && r.billingNumber === cleanBilling)) {
        returnProducts.push({
          productCode: code,
          name: opts.configuredName?.trim() || 'DHL Retoure Online',
          billingNumber: cleanBilling,
          procedure: procedure || '07',
        })
      }
      return
    }

    if (seenCodes.has(code)) return
    seenCodes.add(code)

    const catalogEntry = DHL_PRODUCT_CATALOG.find((c) => c.code === code)
    const defaultLabel = catalogEntry?.label || code
    const trimmedCustom = opts.configuredName?.trim() || null
    const name =
      trimmedCustom && trimmedCustom !== defaultLabel
        ? `${trimmedCustom} (${defaultLabel})`
        : trimmedCustom || defaultLabel
    const scope: 'domestic' | 'international' = isDomesticDhlProductCode(code)
      ? 'domestic'
      : 'international'

    const isDefault =
      isDomestic !== null
        ? code === defaultProductCode
        : scope === 'domestic'
        ? code === defaultDomesticCode
        : code === defaultInternationalCode

    const cleanReturn = opts.returnBillingNumber?.replace(/\s/g, '') || null

    outboundItems.push({
      productCode: code,
      aliases: catalogEntry?.aliases.slice(0, 2) || [code],
      name,
      configuredName: trimmedCustom,
      procedure: procedure || catalogEntry?.procedure || '',
      billingNumber: cleanBilling,
      hasValidBillingNumber: cleanBilling.length === 14,
      returnBillingNumber: cleanReturn && cleanReturn.length === 14 ? cleanReturn : null,
      scope,
      isDefault,
      isUiSuggested: uiSuggestedProductCode ? code === uiSuggestedProductCode : false,
      supportsReturnLabel: Boolean(
        (opts.returnType && opts.returnType !== 'none') || (cleanReturn && cleanReturn.length === 14)
      ),
      defaultWeightKg: getDhlDefaultWeightForProduct(code, config),
      additionalServices: opts.additionalServices || [],
    })
  }

  for (const p of config.products || []) {
    if (!p.productCode || !p.billingNumber?.trim()) continue
    addProductEntry({
      rawCode: p.productCode,
      configuredName: p.name,
      billingNumber: p.billingNumber,
      returnBillingNumber: p.returnBillingNumber,
      returnType: p.returnType,
      additionalServices: p.additionalServices,
    })
  }

  for (const z of config.zones || []) {
    if (!z.billingNumber?.trim()) continue
    const clean = z.billingNumber.replace(/\s/g, '')
    const code = z.productCode || inferProductCodeFromProcedure(clean.slice(10, 12)) || ''
    if (!code) continue
    addProductEntry({
      rawCode: code,
      configuredName: z.name,
      billingNumber: z.billingNumber,
      returnBillingNumber: z.returnBillingNumber,
    })
  }

  if (isDomestic === null) {
    return {
      country: null,
      countryIso3: null,
      isDomestic: null,
      defaultProductCode: null,
      uiSuggestedProductCode: null,
      availableProducts: outboundItems,
      incompatibleProducts: [],
      returnProducts,
    }
  }

  const availableProducts = outboundItems.filter((item) =>
    isDomestic ? item.scope === 'domestic' : item.scope === 'international'
  )
  const incompatibleProducts = outboundItems
    .filter((item) => (isDomestic ? item.scope !== 'domestic' : item.scope === 'domestic'))
    .map((item) => ({
      ...item,
      reason: isDomestic
        ? `International-only product (${item.productCode}); only valid for foreign destinations.`
        : `Domestic-only product (${item.productCode}); only valid for Germany (DE) and cannot ship to ${country?.trim().toUpperCase()}.`,
    }))

  return {
    country: country?.trim().toUpperCase() || null,
    countryIso3,
    isDomestic,
    defaultProductCode,
    uiSuggestedProductCode,
    availableProducts,
    incompatibleProducts,
    returnProducts,
  }
}

export type DhlCompanyContextResult =
  | {
      ok: true
      config: DhlConfig
      apiKey: string
      company: typeof companies.$inferSelect
      baseUrl: string
      basicAuth: string
      domesticZone: DhlShippingZone
      missingCompanyFields: string[]
    }
  | {
      ok: false
      error: string
    }

export async function loadDhlContextForCompany(
  companyId: string,
  options: { allowMissingCompanyAddress?: boolean } = {}
): Promise<DhlCompanyContextResult> {
  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, companyId),
        eq(marketplaceIntegrations.type, 'dhl'),
        eq(marketplaceIntegrations.isActive, true)
      )
    )
    .limit(1)

  if (!integration?.metadata) {
    return {
      ok: false,
      error: 'DHL ist nicht konfiguriert. Bitte richte die DHL-Verbindung unter Integrationen ein.',
    }
  }

  const config = integration.metadata as DhlConfig
  if (!config || !config.username || !config.password) {
    return {
      ok: false,
      error: 'DHL Zugangsdaten fehlen. Bitte überprüfe die DHL-Konfiguration unter Integrationen.',
    }
  }

  const apiKey = (config.apiKey || '').trim() || process.env.DHL_API_KEY
  if (!apiKey) {
    return {
      ok: false,
      error:
        'Systemfehler: DHL API Key fehlt. Bitte kontaktiere den Support (globale Server-Konfiguration).',
    }
  }

  const [company] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1)

  if (!company) {
    return { ok: false, error: 'Unternehmensdaten konnten nicht geladen werden.' }
  }

  const missingCompanyFields: string[] = []
  if (!company.street) missingCompanyFields.push('street')
  if (!company.zip) missingCompanyFields.push('zip')
  if (!company.city) missingCompanyFields.push('city')

  if (missingCompanyFields.length > 0 && !options.allowMissingCompanyAddress) {
    return {
      ok: false,
      error:
        'Keine Rechnungsadresse hinterlegt. Bitte trage deine Rechnungsadresse in den Firmeinstellungen ein, bevor du Versandlabels erstellst.',
    }
  }

  const domesticZone = findDomesticZoneFallback(config)
  if (!domesticZone?.billingNumber) {
    return {
      ok: false,
      error:
        'Keine DHL Abrechnungsnummer konfiguriert. Bitte trage die Produkte und Abrechnungsnummern unter Integrationen → DHL → Produkte ein.',
    }
  }

  const baseBillingNum = domesticZone.billingNumber.replace(/\s/g, '')
  if (baseBillingNum.length !== 14) {
    return {
      ok: false,
      error: `Die DHL Abrechnungsnummer muss exakt 14 Zeichen haben (Format: 10-stellige Kundennummer + 2-stellige Verfahrens-ID + 2-stellige Partner-ID), aktuell: ${baseBillingNum.length} Zeichen. Beispiel: 33844215670101`,
    }
  }

  const baseUrl =
    config.environment === 'sandbox'
      ? 'https://api-sandbox.dhl.com/parcel/de/shipping/v2'
      : 'https://api-eu.dhl.com/parcel/de/shipping/v2'

  const basicAuth = Buffer.from(`${config.username}:${config.password}`).toString('base64')

  return {
    ok: true,
    config,
    apiKey,
    company,
    baseUrl,
    basicAuth,
    domesticZone,
    missingCompanyFields,
  }
}

export interface DhlShipmentPlan {
  productCode: string
  productName: string
  productSource: 'explicit' | 'default'
  billingNumber: string
  procedure: string
  withReturnLabel: boolean
  returnBillingNumber: string | null
  weightKg: number
  weightSource: 'explicit' | 'order_total_weight' | 'dhl_product_default'
  additionalServices: string[]
  postalDeliveryDutyPaid: boolean
  isDomestic: boolean
  isNonEu: boolean
  destinationCountryIso3: string
  missingCompanyFields: string[]
  addressWarnings: string[]
  shipmentPayload: Record<string, unknown>
}

export type DhlCustomsItemOverride = StoredOrderCustomsItem

export async function prepareDhlShipmentPlan(params: {
  companyId: string
  order: typeof orders.$inferSelect
  company: typeof companies.$inferSelect
  config: DhlConfig
  domesticZone: DhlShippingZone
  missingCompanyFields?: string[]
  explicitProductInput?: string | null
  explicitWeightKg?: number | null
  explicitWithReturnLabel?: boolean
  explicitPostalDeliveryDutyPaid?: boolean
  explicitShippingState?: string | null
  explicitCustomsItems?: DhlCustomsItemOverride[]
  allowIncompleteAddressForDryRun?: boolean
}): Promise<{ ok: true; plan: DhlShipmentPlan } | { ok: false; error: string }> {
  const {
    companyId,
    order,
    company,
    config,
    domesticZone,
    missingCompanyFields = [],
    explicitProductInput,
    explicitWeightKg,
    explicitWithReturnLabel,
    explicitPostalDeliveryDutyPaid,
    explicitShippingState,
    explicitCustomsItems,
    allowIncompleteAddressForDryRun = false,
  } = params

  const { street: rawConsigneeStreet, houseNo: consigneeHouseNo } = splitStreet(order.shippingStreet)
  const consigneeStreet = (rawConsigneeStreet || '').replace(/[,;]+$/, '').trim()

  const addressWarnings: string[] = []
  const missingGerman: string[] = []
  if (!consigneeStreet) {
    addressWarnings.push('Missing shippingStreet')
    missingGerman.push('Straße')
  }
  if (!order.shippingZip) {
    addressWarnings.push('Missing shippingZip')
    missingGerman.push('PLZ')
  }
  if (!order.shippingCity) {
    addressWarnings.push('Missing shippingCity')
    missingGerman.push('Ort')
  }
  if (!order.shippingCountry) {
    addressWarnings.push('Missing shippingCountry')
  }

  if (missingGerman.length > 0 && !allowIncompleteAddressForDryRun) {
    return {
      ok: false,
      error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Lieferadresse ist unvollständig (${missingGerman.join(', ')} fehlt). Bitte trage die Adresse über "Bearbeiten" nach.`,
    }
  }

  const destinationCountry = toIso3(order.shippingCountry)
  const isDomestic = destinationCountry === 'DEU'
  const isNonEu = !EU_ISO3_COUNTRIES.has(destinationCountry)
  const countryLabel = (order.shippingCountry || 'DE').trim().toUpperCase()

  const rawShippingState =
    explicitShippingState !== undefined && explicitShippingState !== null && explicitShippingState.trim().length > 0
      ? explicitShippingState.trim()
      : resolveShippingState(order)

  let consigneeCity = (order.shippingCity ?? '').trim()
  const dhlState = formatDhlConsigneeState(rawShippingState, destinationCountry)

  if (destinationCountry === 'USA') {
    const normalizedUsCode = normalizeUsStateCode(rawShippingState)
    if (!rawShippingState) {
      addressWarnings.push('Missing US shippingState')
      if (!allowIncompleteAddressForDryRun) {
        return {
          ok: false,
          error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Für Lieferungen in die USA ist der US-Bundesstaat (State, z. B. CA, NY, TX) erforderlich. Bitte wähle den State im DHL-Versanddialog oder über "Bearbeiten" in der Lieferadresse aus.`,
        }
      }
    } else if (!normalizedUsCode) {
      addressWarnings.push(`Invalid US shippingState: ${rawShippingState}`)
      if (!allowIncompleteAddressForDryRun) {
        return {
          ok: false,
          error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Ungültiger US-Bundesstaat "${rawShippingState}". Bitte wähle ein gültiges 2-stelliges US-Kürzel (z. B. CA, NY, TX, FL).`,
        }
      }
    }

    // If the user previously appended the US state after the city (e.g. "New York, NY" or "Miami FL"),
    // strip the trailing state code from consignee.city now that consignee.state carries it cleanly.
    const cityStateMatch = extractUsStateFromCity(consigneeCity)
    if (cityStateMatch && (!normalizedUsCode || cityStateMatch.stateCode === normalizedUsCode)) {
      consigneeCity = cityStateMatch.cleanCity
    }
  }

  let productCode: string
  let productSource: 'explicit' | 'default' = 'default'

  if (explicitProductInput && explicitProductInput.trim().length > 0) {
    const resolvedInput = resolveDhlProductCode(explicitProductInput, config)
    if (!resolvedInput.ok) {
      return { ok: false, error: resolvedInput.error }
    }
    productCode = resolvedInput.productCode
    productSource = 'explicit'

    const categorized = getConfiguredDhlProductsForCountry(config, order.shippingCountry || 'DE')
    const availableCodesText =
      categorized.availableProducts.length > 0
        ? categorized.availableProducts.map((p) => `${p.productCode} (${p.name})`).join(', ')
        : 'none configured'

    if (!isDomestic && isDomesticDhlProductCode(productCode)) {
      return {
        ok: false,
        error: `Bestellung ${order.marketplaceOrderId ?? order.id}: DHL product '${productCode}' (${resolvedInput.label}) is national-only (DE) and cannot be used for destination country '${countryLabel}'. Available products for ${countryLabel}: ${availableCodesText}.`,
      }
    }
    if (isDomestic && !isDomesticDhlProductCode(productCode)) {
      return {
        ok: false,
        error: `Bestellung ${order.marketplaceOrderId ?? order.id}: DHL product '${productCode}' (${resolvedInput.label}) is international-only and cannot be used for domestic destination 'DE'. Available products for DE: ${availableCodesText}.`,
      }
    }
  } else {
    productCode = isDomestic ? domesticZone.productCode || 'V01PAK' : 'V53WPAK'
    if (productCode === 'V06PAK') {
      productCode = 'V53WPAK'
    }

    // Safety guard when default domestic zone falls through on international orders
    if (!isDomestic && isDomesticDhlProductCode(productCode)) {
      const preferredInt =
        config.products?.find(
          (p) => ['V66WPI', 'V53WPAK', 'V55PAK', 'V06PAK'].includes(p.productCode) && p.billingNumber
        ) ??
        config.zones?.find(
          (z) => ['V66WPI', 'V53WPAK', 'V55PAK', 'V06PAK'].includes(z.productCode) && z.billingNumber
        )
      if (preferredInt) {
        productCode =
          preferredInt.productCode === 'V06PAK' ? 'V53WPAK' : preferredInt.productCode
      } else {
        return {
          ok: false,
          error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Das Produkt ${productCode} (national) kann nicht für das Zielland ${order.shippingCountry} verwendet werden. Bitte hinterlege unter Integrationen → DHL ein Auslandsprodukt (z. B. DHL Europaket oder Warenpost International).`,
        }
      }
    }
  }

  const initialProduct = config.products?.find(
    (p) => p.productCode === productCode || (productCode === 'V53WPAK' && p.productCode === 'V06PAK')
  )

  let needsEnclosedReturn = false
  if (explicitWithReturnLabel !== undefined) {
    needsEnclosedReturn = Boolean(explicitWithReturnLabel)
  } else if (
    initialProduct?.returnType &&
    initialProduct.returnType !== '' &&
    initialProduct.returnType !== 'none'
  ) {
    needsEnclosedReturn = true
  } else if (config.platformReturns?.[order.marketplace] === 'enclosed_with_label') {
    needsEnclosedReturn = true
  }

  const zone = resolveZoneForProduct(config, productCode)
  if (!zone) {
    return {
      ok: false,
      error: `Für das Produkt ${productCode} ist keine Abrechnungsnummer unter Integrationen -> DHL hinterlegt. Bitte trage die Abrechnungsnummer unter Integrationen -> DHL ein.`,
    }
  }

  const billingNum = zone.billingNumber.replace(/\s/g, '')
  if (billingNum.length !== 14) {
    return {
      ok: false,
      error: `Die Abrechnungsnummer für das ausgewählte Produkt ${productCode} muss exakt 14 Zeichen haben, aktuell: ${billingNum.length} Zeichen.`,
    }
  }

  const verfahrensId = billingNum.slice(10, 12)
  const inferredFromProcedure = inferProductCodeFromProcedure(verfahrensId, productCode)
  const resolvedProductCode = inferredFromProcedure || productCode

  if (!isDomestic && isDomesticDhlProductCode(resolvedProductCode)) {
    return {
      ok: false,
      error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Das Produkt ${resolvedProductCode} ist nur für innerdeutsche Sendungen zulässig und kann nicht nach ${order.shippingCountry} versendet werden.`,
    }
  }

  let resolvedReturnBillingNum: string | null = null
  if (needsEnclosedReturn) {
    if (zone.returnBillingNumber && zone.returnBillingNumber.replace(/\s/g, '').length === 14) {
      resolvedReturnBillingNum = zone.returnBillingNumber.replace(/\s/g, '')
    }

    if (!resolvedReturnBillingNum && isDomestic) {
      const retZone = config.zones?.find((z) => {
        const num = (
          z.returnBillingNumber || (z.productCode === 'V07PAK' ? z.billingNumber : '')
        ).replace(/\s/g, '')
        return num.length === 14 && (num.slice(10, 12) === '07' || z.id === 'domestic')
      })
      if (retZone) {
        const candidate = (
          retZone.returnBillingNumber ||
          (retZone.productCode === 'V07PAK' ? retZone.billingNumber : '')
        ).replace(/\s/g, '')
        if (candidate.length === 14) resolvedReturnBillingNum = candidate
      }
      if (!resolvedReturnBillingNum && domesticZone.returnBillingNumber) {
        const domRet = domesticZone.returnBillingNumber.replace(/\s/g, '')
        if (domRet.length === 14) resolvedReturnBillingNum = domRet
      }
      if (!resolvedReturnBillingNum) {
        const v07Prod = config.products?.find(
          (p) => p.productCode === 'V07PAK' && p.billingNumber?.replace(/\s/g, '').length === 14
        )
        if (v07Prod?.billingNumber) {
          resolvedReturnBillingNum = v07Prod.billingNumber.replace(/\s/g, '')
        }
      }
    }

    if (!resolvedReturnBillingNum && !isDomestic) {
      const prodMatch = config.products?.find(
        (p) => p.productCode === resolvedProductCode && p.returnBillingNumber?.trim()
      )
      if (
        prodMatch?.returnBillingNumber &&
        prodMatch.returnBillingNumber.replace(/\s/g, '').length === 14
      ) {
        resolvedReturnBillingNum = prodMatch.returnBillingNumber.replace(/\s/g, '')
      }

      if (!resolvedReturnBillingNum) {
        const intZone = config.zones?.find((z) => {
          const num = (
            z.returnBillingNumber ||
            (['V53WPAK', 'V06PAK', 'V66WPI'].includes(z.productCode) ? z.billingNumber : '')
          ).replace(/\s/g, '')
          return (
            num.length === 14 &&
            (num.slice(10, 12) === '53' ||
              z.id === 'eu' ||
              z.id === 'international' ||
              z.id === 'warenpost_international')
          )
        })
        if (intZone) {
          const candidate = (intZone.returnBillingNumber || intZone.billingNumber).replace(/\s/g, '')
          if (candidate.length === 14) resolvedReturnBillingNum = candidate
        }
      }

      if (!resolvedReturnBillingNum) {
        const anyRetProd = config.products?.find(
          (p) => p.returnBillingNumber?.replace(/\s/g, '').length === 14
        )
        if (anyRetProd?.returnBillingNumber) {
          resolvedReturnBillingNum = anyRetProd.returnBillingNumber.replace(/\s/g, '')
        }
      }
    }

    if (!resolvedReturnBillingNum) {
      return {
        ok: false,
        error: `Retouren-Abrechnungsnummer für Produkt ${resolvedProductCode} (${order.marketplace}) fehlt. Bitte trage unter Integrationen -> DHL eine Retouren-Abrechnungsnummer ein.`,
      }
    }
  }

  let resolvedWeight: number
  let weightSource: 'explicit' | 'order_total_weight' | 'dhl_product_default'
  if (explicitWeightKg !== undefined && explicitWeightKg !== null) {
    if (!Number.isFinite(explicitWeightKg) || explicitWeightKg <= 0) {
      return { ok: false, error: 'weightKg must be a positive number.' }
    }
    resolvedWeight = explicitWeightKg
    weightSource = 'explicit'
  } else if (order.totalWeight && Number(order.totalWeight) > 0) {
    resolvedWeight = Number(order.totalWeight)
    weightSource = 'order_total_weight'
  } else {
    resolvedWeight = getDhlDefaultWeightForProduct(resolvedProductCode, config)
    weightSource = 'dhl_product_default'
  }

  const resolvedZip = normalizePostalCode(order.shippingZip, destinationCountry)
  const matchingProduct =
    config.products?.find((p) => p.productCode === resolvedProductCode) ||
    config.products?.find((p) => p.productCode === productCode)
  const additionalServices = matchingProduct?.additionalServices || []

  const dhlServices: Record<string, unknown> = {}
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

  const productHasPddp = hasPddpService(additionalServices)
  const defaultPddp =
    isNonEu && !isDomestic && (Boolean(config.defaultPostalDeliveryDutyPaid) || productHasPddp)
  const postalDeliveryDutyPaid =
    explicitPostalDeliveryDutyPaid !== undefined
      ? Boolean(explicitPostalDeliveryDutyPaid) && isNonEu && !isDomestic
      : defaultPddp

  if (postalDeliveryDutyPaid) {
    dhlServices.postalDeliveryDutyPaid = true
  }

  const passEmail = additionalServices.includes('Paketankündigung')
  const shipperIso3 = toIso3(company.warehouseCountry || company.country) || 'DEU'
  const shipperZip = normalizePostalCode(company.warehouseZip || company.zip || '53113', shipperIso3)
  const shipperStreetParts = splitStreet(company.warehouseStreet || company.street || '')

  const shipper = {
    name1: (company.name || 'Absender').slice(0, 50),
    addressStreet: shipperStreetParts.street || 'Hauptstraße',
    addressHouse: shipperStreetParts.houseNo === '.' ? '1' : shipperStreetParts.houseNo || '1',
    postalCode: shipperZip,
    city: company.warehouseCity || company.city || 'Bonn',
    country: shipperIso3,
  }

  const rawRef = order.marketplaceOrderId ?? order.id.replace(/-/g, '')
  const refNo =
    rawRef.length >= 8 && rawRef.length <= 35
      ? rawRef
      : rawRef.replace(/-/g, '').slice(0, 35).padEnd(8, '0')

  const shipmentEntry: Record<string, unknown> = {
    product: resolvedProductCode,
    billingNumber: billingNum,
    refNo,
    shipper,
    consignee: {
      name1: (order.shippingCompany || order.shippingName || 'Empfänger').slice(0, 50),
      ...(order.shippingCompany && order.shippingName
        ? { name2: order.shippingName.slice(0, 50) }
        : {}),
      ...(order.shippingAddressAddition
        ? { additionalAddressInformation1: order.shippingAddressAddition.slice(0, 50) }
        : {}),
      addressStreet: consigneeStreet,
      addressHouse: consigneeHouseNo,
      postalCode: resolvedZip,
      city: consigneeCity,
      ...(dhlState ? { state: dhlState } : {}),
      country: destinationCountry,
      ...(passEmail && order.buyerEmail
        ? { email: order.buyerEmail, contact: { email: order.buyerEmail } }
        : {}),
    },
    details: {
      weight: { uom: 'kg', value: resolvedWeight },
    },
  }

  if (needsEnclosedReturn && resolvedReturnBillingNum) {
    dhlServices.dhlRetoure = {
      billingNumber: resolvedReturnBillingNum,
      returnAddress: shipper,
    }
  }

  if (Object.keys(dhlServices).length > 0) {
    shipmentEntry.services = dhlServices
  }

  if (isNonEu) {
    const allDbItems = await db
      .select({
        orderItem: orderItems,
        product: products,
      })
      .from(orderItems)
      .leftJoin(
        products,
        and(eq(orderItems.sku, products.sku), eq(products.companyId, companyId))
      )
      .where(eq(orderItems.orderId, order.id))

    const physicalItems = allDbItems.filter((row) => {
      const upperSku = (row.orderItem.sku || '').trim().toUpperCase()
      return upperSku !== 'SHIPPING' && upperSku !== 'DISCOUNT'
    })
    const items = physicalItems.length > 0 ? physicalItems : allDbItems

    const customsCurrency = (order.currency || 'EUR').toUpperCase().slice(0, 3)
    const totalOrderItemsCount = items.reduce(
      (sum, row) => sum + Math.max(1, Math.round(Number(row.orderItem.quantity) || 1)),
      0
    )

    const storedCustomsOverrides = resolveOrderCustomsOverrides(order.rawPayload)
    const findCustomsOverride = (
      orderItemId: string | undefined,
      sku: string | null | undefined,
      index: number
    ): DhlCustomsItemOverride | undefined => {
      const normalizedSku = (sku || '').trim().toLowerCase()
      const lookup = (list?: DhlCustomsItemOverride[]) => {
        if (!list || list.length === 0) return undefined
        if (orderItemId) {
          const byId = list.find((c) => c.orderItemId && c.orderItemId === orderItemId)
          if (byId) return byId
        }
        if (normalizedSku) {
          const bySku = list.find((c) => (c.sku || '').trim().toLowerCase() === normalizedSku)
          if (bySku) return bySku
        }
        return list[index]
      }
      const explicit = lookup(explicitCustomsItems)
      const stored = lookup(storedCustomsOverrides)
      if (!explicit && !stored) return undefined
      return {
        orderItemId: explicit?.orderItemId ?? stored?.orderItemId,
        sku: explicit?.sku ?? stored?.sku,
        hsCode:
          explicit?.hsCode !== undefined && explicit.hsCode.trim() !== ''
            ? explicit.hsCode
            : stored?.hsCode,
        countryOfOrigin:
          explicit?.countryOfOrigin !== undefined && explicit.countryOfOrigin.trim() !== ''
            ? explicit.countryOfOrigin
            : stored?.countryOfOrigin,
      }
    }

    const requiresHsCode = destinationCountry === 'USA' || postalDeliveryDutyPaid

    const customsItems: Array<Record<string, unknown>> = []
    if (items.length > 0) {
      for (let idx = 0; idx < items.length; idx++) {
        const row = items[idx]
        const override = findCustomsOverride(row.orderItem.id, row.orderItem.sku, idx)
        const itemLabel = (row.orderItem.sku || row.product?.title || row.orderItem.title || `Position ${idx + 1}`).trim()

        const rawPrice = Number(row.orderItem.unitPrice)
        const unitPrice =
          !isNaN(rawPrice) && rawPrice > 0
            ? rawPrice
            : Number(order.totalAmount) > 0
            ? Number(order.totalAmount) / Math.max(1, totalOrderItemsCount)
            : 1

        const singleItemWeight =
          row.product?.weight && Number(row.product.weight) > 0
            ? Number(row.product.weight)
            : Math.max(
                0.01,
                Math.round((resolvedWeight / Math.max(1, totalOrderItemsCount)) * 1000) / 1000
              )

        const rawOrigin =
          override?.countryOfOrigin?.trim() ||
          row.product?.countryOfOrigin ||
          company.warehouseCountry ||
          company.country ||
          'DE'
        const originIso3 = toIso3(rawOrigin) || 'DEU'

        const rawHsInput = (override?.hsCode ?? row.product?.hsCode ?? '').trim()
        const rawHsDigits = rawHsInput.replace(/\D/g, '')
        const validHs = rawHsDigits.length >= 6 && rawHsDigits.length <= 11 ? rawHsDigits : undefined

        if (rawHsInput.length > 0 && !validHs && !allowIncompleteAddressForDryRun) {
          return {
            ok: false,
            error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Ungültige Zolltarifnummer / Custom Tariff Number (HS-Code) "${rawHsInput}" für "${itemLabel}". Erforderlich sind 6 bis 11 Ziffern (z. B. 64041100).`,
          }
        }

        if (requiresHsCode && !validHs) {
          addressWarnings.push(`Missing HS-Code for ${itemLabel}`)
          if (!allowIncompleteAddressForDryRun) {
            return {
              ok: false,
              error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Für ${destinationCountry === 'USA' ? 'Sendungen in die USA' : 'DHL PDDP-Sendungen'} ist eine Zolltarifnummer / Custom Tariff Number (HS-Code, 6–11 Ziffern) für "${itemLabel}" erforderlich. Bitte trage sie im DHL-Versanddialog oder im Produktstamm ein.`,
            }
          }
        }

        customsItems.push({
          itemDescription:
            (row.product?.title ?? row.orderItem.title ?? 'Goods').trim().slice(0, 50) || 'Goods',
          countryOfOrigin: originIso3,
          ...(validHs ? { hsCode: validHs } : {}),
          itemValue: {
            currency: customsCurrency,
            value: Math.max(0.01, Number(unitPrice.toFixed(2))),
          },
          itemWeight: {
            uom: 'kg',
            value: Math.max(0.001, Number(singleItemWeight.toFixed(3))),
          },
          packagedQuantity: Math.max(1, Math.round(Number(row.orderItem.quantity) || 1)),
        })
      }
    } else {
      const fallbackOverride = findCustomsOverride(undefined, undefined, 0)
      const rawOrigin =
        fallbackOverride?.countryOfOrigin?.trim() || company.warehouseCountry || company.country || 'DE'
      const originIso3 = toIso3(rawOrigin) || shipperIso3 || 'DEU'
      const rawHsInput = (fallbackOverride?.hsCode ?? '').trim()
      const rawHsDigits = rawHsInput.replace(/\D/g, '')
      const validHs = rawHsDigits.length >= 6 && rawHsDigits.length <= 11 ? rawHsDigits : undefined

      if (rawHsInput.length > 0 && !validHs && !allowIncompleteAddressForDryRun) {
        return {
          ok: false,
          error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Ungültige Zolltarifnummer / Custom Tariff Number (HS-Code) "${rawHsInput}". Erforderlich sind 6 bis 11 Ziffern (z. B. 64041100).`,
        }
      }
      if (requiresHsCode && !validHs && !allowIncompleteAddressForDryRun) {
        return {
          ok: false,
          error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Für ${destinationCountry === 'USA' ? 'Sendungen in die USA' : 'DHL PDDP-Sendungen'} ist eine Zolltarifnummer / Custom Tariff Number (HS-Code, 6–11 Ziffern) erforderlich. Bitte trage sie im DHL-Versanddialog ein.`,
        }
      }

      customsItems.push({
        itemDescription: 'Goods',
        countryOfOrigin: originIso3,
        ...(validHs ? { hsCode: validHs } : {}),
        itemValue: {
          currency: customsCurrency,
          value: Math.max(0.01, Number((Number(order.totalAmount) || 1).toFixed(2))),
        },
        itemWeight: {
          uom: 'kg',
          value: Math.max(0.001, Number(resolvedWeight.toFixed(3))),
        },
        packagedQuantity: 1,
      })
    }

    shipmentEntry.customs = {
      exportType: 'COMMERCIAL_GOODS',
      postalCharges: { currency: customsCurrency, value: 0 },
      items: customsItems,
    }
  }

  const shipmentPayload: Record<string, unknown> = {
    profile: 'STANDARD_GRUPPENPROFIL',
    combinedPrinting: false,
    shipments: [shipmentEntry],
  }

  const productName = matchingProduct?.name?.trim() || getDhlProductLabel(resolvedProductCode)

  return {
    ok: true,
    plan: {
      productCode: resolvedProductCode,
      productName,
      productSource,
      billingNumber: billingNum,
      procedure: verfahrensId,
      withReturnLabel: needsEnclosedReturn,
      returnBillingNumber: resolvedReturnBillingNum,
      weightKg: resolvedWeight,
      weightSource,
      additionalServices,
      postalDeliveryDutyPaid,
      isDomestic,
      isNonEu,
      destinationCountryIso3: destinationCountry,
      missingCompanyFields,
      addressWarnings,
      shipmentPayload,
    },
  }
}

export async function cancelDhlShipmentBestEffort(
  companyId: string,
  trackingNumber: string
): Promise<void> {
  if (!trackingNumber) return
  try {
    const ctx = await loadDhlContextForCompany(companyId, { allowMissingCompanyAddress: true })
    if (!ctx.ok) return
    const res = await fetch(
      `${ctx.baseUrl}/orders?profile=STANDARD_GRUPPENPROFIL&shipment=${encodeURIComponent(trackingNumber)}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Basic ${ctx.basicAuth}`,
          'dhl-api-key': ctx.apiKey,
          Accept: 'application/json',
        },
      }
    )
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      console.warn(`[DHL] Best-effort cancel for ${trackingNumber} returned ${res.status}: ${txt}`)
    }
  } catch (err) {
    console.warn(`[DHL] Best-effort cancel failed for ${trackingNumber}:`, err)
  }
}

export interface DhlCreateLabelResult {
  orderId: string
  trackingNumber: string
  returnTrackingNumber: string
  labelUrl: string
  returnLabelUrl: string
  labelBase64: string | null
  returnLabelBase64: string | null
  productCode: string
  productName: string
  billingNumber: string
  procedure: string
  withReturnLabel: boolean
  returnBillingNumber: string | null
  weightKg: number
}

export async function createDhlLabelForOrder(params: {
  companyId: string
  order: typeof orders.$inferSelect
  plan: DhlShipmentPlan
  baseUrl: string
  basicAuth: string
  apiKey: string
  setShippingStatusAndWeight?: boolean
}): Promise<{ ok: true; data: DhlCreateLabelResult } | { ok: false; error: string }> {
  const {
    order,
    plan,
    baseUrl,
    basicAuth,
    apiKey,
    setShippingStatusAndWeight = false,
  } = params

  console.log(
    `[DHL] Sending shipment for order ${order.id}:`,
    JSON.stringify(plan.shipmentPayload, null, 2)
  )

  const response = await fetch(`${baseUrl}/orders?labelFormat=PDF`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'dhl-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(plan.shipmentPayload),
  })

  const responseText = await response.text()
  console.log(`[DHL] Response ${response.status}:`, responseText)

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        error: `Bestellung ${order.marketplaceOrderId ?? order.id}: DHL-Authentifizierung fehlgeschlagen. Bitte überprüfe deine DHL-Zugangsdaten (Benutzername, Passwort und API-Key) unter Integrationen > DHL.`,
      }
    }
    let apiMsg = responseText
    try {
      const parsed = JSON.parse(responseText) as {
        items?: Array<{
          validationMessages?: Array<{ validationMessage?: string }>
          message?: string
        }>
        detail?: string
        title?: string
      }
      let rawMsg =
        parsed?.items?.[0]?.validationMessages
          ?.map((v) => v.validationMessage)
          .filter(Boolean)
          .join('; ') ??
        parsed?.items?.[0]?.message ??
        parsed?.detail ??
        parsed?.title ??
        responseText

      if (rawMsg) {
        rawMsg = rawMsg
          .replace(/consignee\.addressHouse/g, 'Hausnummer der Lieferadresse')
          .replace(/consignee\.addressStreet/g, 'Straße der Lieferadresse')
          .replace(/consignee\.postalCode/g, 'Postleitzahl (PLZ) der Lieferadresse')
          .replace(/consignee\.city/g, 'Ort/Stadt der Lieferadresse')
          .replace(/consignee\.state/g, 'Bundesland / US-State der Lieferadresse')
          .replace(/consignee\.name1/g, 'Name der Lieferadresse')
          .replace(/customs\.items\[\d+\]\.hsCode/g, 'Zolltarifnummer / Custom Tariff Number (HS-Code)')
          .replace(/customs\.items\[\d+\]\.countryOfOrigin/g, 'Ursprungsland')
          .replace(/delivery\.destinationAddress\.postcode/g, 'Postleitzahl (PLZ)')
          .replace(/delivery\.destinationAddress\.city/g, 'Ort/Stadt')
      }
      apiMsg = rawMsg
    } catch {
      // not JSON
    }
    return {
      ok: false,
      error: `Bestellung ${order.marketplaceOrderId ?? order.id}: HTTP ${response.status} – ${apiMsg}`,
    }
  }

  let data: {
    items?: Array<{
      shipmentTrackingNumber?: string
      shipmentNumber?: string
      shipmentNo?: string
      barcode?: string
      returnShipmentTrackingNumber?: string
      returnShipmentNo?: string
      returnBarcode?: string
      label?: { url?: string; b64?: string }
      returnLabel?: { url?: string; b64?: string }
    }>
  }
  try {
    data = JSON.parse(responseText)
  } catch {
    return {
      ok: false,
      error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Ungültige API-Antwort`,
    }
  }

  const shipment = data.items?.[0]
  if (!shipment) {
    return {
      ok: false,
      error: `Bestellung ${order.marketplaceOrderId ?? order.id}: Kein Sendungsobjekt in Antwort`,
    }
  }

  const trackingNumber =
    shipment.shipmentTrackingNumber ||
    shipment.shipmentNumber ||
    shipment.shipmentNo ||
    shipment.barcode ||
    ''
  const returnTrackingNumber =
    shipment.returnShipmentTrackingNumber ||
    shipment.returnShipmentNo ||
    shipment.returnBarcode ||
    ''

  if (!trackingNumber) {
    const availableKeys = Object.keys(shipment).join(', ')
    return {
      ok: false,
      error: `Sendungsnummer fehlt in DHL-Antwort (Verfügbare Felder: ${availableKeys})`,
    }
  }

  const labelUrl =
    shipment.label?.url ??
    (shipment.label?.b64 ? `data:application/pdf;base64,${shipment.label.b64}` : '')
  const returnLabelUrl =
    shipment.returnLabel?.url ??
    (shipment.returnLabel?.b64 ? `data:application/pdf;base64,${shipment.returnLabel.b64}` : '')

  await db
    .update(orders)
    .set({
      status: 'shipped',
      ...(setShippingStatusAndWeight ? { shippingStatus: 'in_transit' as const } : {}),
      trackingNumber,
      labelUrl,
      returnTrackingNumber,
      returnLabelUrl,
      carrier: 'dhl',
      ...(setShippingStatusAndWeight ? { totalWeight: plan.weightKg.toFixed(3) } : {}),
      marketplaceConfirmationStatus: order.marketplace === 'manual' ? 'not_applicable' : 'pending',
      updatedAt: new Date(),
    })
    .where(eq(orders.id, order.id))

  return {
    ok: true,
    data: {
      orderId: order.id,
      trackingNumber,
      returnTrackingNumber,
      labelUrl,
      returnLabelUrl,
      labelBase64: extractPdfBase64(labelUrl),
      returnLabelBase64: extractPdfBase64(returnLabelUrl),
      productCode: plan.productCode,
      productName: plan.productName,
      billingNumber: plan.billingNumber,
      procedure: plan.procedure,
      withReturnLabel: plan.withReturnLabel,
      returnBillingNumber: plan.returnBillingNumber,
      weightKg: plan.weightKg,
    },
  }
}

export async function listDhlProductsForCompany(params: {
  companyId: string
  orderIdentifier?: string
  country?: string
}): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }> {
  const ctxRes = await loadDhlContextForCompany(params.companyId, {
    allowMissingCompanyAddress: true,
  })
  if (!ctxRes.ok) {
    return { success: false, error: ctxRes.error }
  }

  let resolvedOrder: typeof orders.$inferSelect | null = null
  let targetCountry = params.country?.trim() || undefined

  if (params.orderIdentifier?.trim()) {
    const ident = params.orderIdentifier.trim()
    const isOrderUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ident)
    const [found] = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.companyId, params.companyId),
          isOrderUuid
            ? or(eq(orders.id, ident), eq(orders.marketplaceOrderId, ident))
            : eq(orders.marketplaceOrderId, ident)
        )
      )
      .limit(1)

    if (!found) {
      return { success: false, error: `Order '${ident}' not found.` }
    }
    resolvedOrder = found
    targetCountry = found.shippingCountry || 'DE'
  }

  const categorized = getConfiguredDhlProductsForCountry(ctxRes.config, targetCountry)

  return {
    success: true,
    data: {
      configured: true,
      environment: ctxRes.config.environment || 'production',
      ...(resolvedOrder
        ? {
            orderId: resolvedOrder.id,
            marketplaceOrderId: resolvedOrder.marketplaceOrderId,
            marketplace: resolvedOrder.marketplace,
          }
        : {}),
      country: categorized.country,
      countryIso3: categorized.countryIso3,
      isDomestic: categorized.isDomestic,
      defaultProductCode: categorized.defaultProductCode,
      uiSuggestedProductCode: categorized.uiSuggestedProductCode,
      availableProducts: categorized.availableProducts,
      incompatibleProducts: categorized.incompatibleProducts,
      returnProducts: categorized.returnProducts,
      allowedProductValues: ALLOWED_DHL_PRODUCT_VALUES,
    },
  }
}

export async function fetchPendingDhlOrders(
  companyId: string,
  orderIds?: string[]
): Promise<(typeof orders.$inferSelect)[]> {
  return db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.companyId, companyId),
        orderIds && orderIds.length > 0 ? inArray(orders.id, orderIds) : ne(orders.status, 'shipped')
      )
    )
}
