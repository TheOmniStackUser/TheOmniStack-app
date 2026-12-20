import { normalizePostalCode } from '@/lib/postal-codes'

export type ResolvedBillingAddress = {
  name: string
  company: string
  addressAddition: string
  street: string
  zip: string
  city: string
  country: string
  phone: string
  email?: string
}

export type OrderAddressLike = {
  buyerName?: string | null
  buyerCompany?: string | null
  buyerEmail?: string | null
  buyerPhone?: string | null
  shippingName?: string | null
  shippingCompany?: string | null
  shippingAddressAddition?: string | null
  shippingStreet?: string | null
  shippingZip?: string | null
  shippingCity?: string | null
  shippingState?: string | null
  shippingCountry?: string | null
  shippingPhone?: string | null
  rawPayload?: unknown
  invoice?: {
    recipientName?: string | null
    recipientCompany?: string | null
    recipientAddressAddition?: string | null
    recipientStreet?: string | null
    recipientZip?: string | null
    recipientCity?: string | null
    recipientCountry?: string | null
    recipientPhone?: string | null
    recipientEmail?: string | null
  } | null
}

/**
 * Resolves the genuine billing address for an order.
 * Priority:
 * 1. Existing linked invoice recipient details
 * 2. Explicit manual billing address in rawPayload
 * 3. Otto invoiceAddress in rawPayload
 * 4. Mirakl customer.billing_address in rawPayload
 * 5. About You billing_street in rawPayload
 * 6. Shopify billing_address in rawPayload
 * 7. Kaufland billing_address in rawPayload
 * 8. Amazon rawOrder.ShippingAddress (original snapshot before any delivery address edits)
 * 9. Fallback to order's initial / current shipping address
 */
export function resolveBillingAddress(order: OrderAddressLike): ResolvedBillingAddress | null {
  // 1. Linked invoice recipient address
  if (order.invoice && order.invoice.recipientStreet) {
    return {
      name: order.invoice.recipientName || order.buyerName || order.shippingName || '',
      company: order.invoice.recipientCompany || '',
      addressAddition: order.invoice.recipientAddressAddition || '',
      street: order.invoice.recipientStreet,
      zip: order.invoice.recipientZip || '',
      city: order.invoice.recipientCity || '',
      country: order.invoice.recipientCountry || 'DE',
      phone: order.invoice.recipientPhone || order.buyerPhone || order.shippingPhone || '',
      email: order.invoice.recipientEmail || order.buyerEmail || ''
    }
  }

  const raw = typeof order.rawPayload === 'string'
    ? (() => {
        try {
          return JSON.parse(order.rawPayload)
        } catch {
          return null
        }
      })()
    : (order.rawPayload as any)

  if (raw) {
    // 2. Explicit manual billing address
    if (raw.manualBillingAddress) {
      const mb = raw.manualBillingAddress
      return {
        name: mb.name || order.buyerName || order.shippingName || '',
        company: mb.company || '',
        addressAddition: mb.addressAddition || '',
        street: mb.street || '',
        zip: mb.zip || '',
        city: mb.city || '',
        country: mb.country || 'DE',
        phone: mb.phone || order.buyerPhone || order.shippingPhone || '',
        email: mb.email || order.buyerEmail || ''
      }
    }

    // 3. Otto invoice address structure
    if (raw.invoiceAddress) {
      const name = `${raw.invoiceAddress.firstName || ''} ${raw.invoiceAddress.lastName || ''}`.trim() || raw.invoiceAddress.companyName || order.buyerName || order.shippingName || ''
      return {
        name,
        company: raw.invoiceAddress.companyName || raw.invoiceAddress.company || '',
        addressAddition: raw.invoiceAddress.addition || '',
        street: `${raw.invoiceAddress.street || ''} ${raw.invoiceAddress.houseNumber || ''}`.trim(),
        zip: raw.invoiceAddress.zipCode || '',
        city: raw.invoiceAddress.city || '',
        country: raw.invoiceAddress.countryCode || 'DE',
        phone: raw.invoiceAddress.phoneNumber || order.buyerPhone || order.shippingPhone || '',
        email: raw.invoiceAddress.email || order.buyerEmail || ''
      }
    }

    // 4. Mirakl customer billing address structure
    if (raw.customer?.billing_address) {
      const addr = raw.customer.billing_address
      const name = `${addr.firstname || ''} ${addr.lastname || ''}`.trim() || order.buyerName || order.shippingName || ''
      return {
        name,
        company: addr.company || '',
        addressAddition: addr.additional_info || '',
        street: `${addr.street_1 || ''} ${addr.street_2 || ''}`.trim(),
        zip: addr.zip_code || '',
        city: addr.city || '',
        country: addr.country_iso_code || addr.country || 'DE',
        phone: addr.phone || addr.phone_secondary || order.buyerPhone || order.shippingPhone || '',
        email: order.buyerEmail || ''
      }
    }

    // 5. About You structure
    if (raw.billing_street) {
      return {
        name: order.buyerName || order.shippingName || '',
        company: raw.billing_company || '',
        addressAddition: raw.billing_address_addition || '',
        street: raw.billing_street,
        zip: raw.billing_zip_code || '',
        city: raw.billing_city || '',
        country: raw.billing_country_code || 'DE',
        phone: order.buyerPhone || order.shippingPhone || '',
        email: order.buyerEmail || ''
      }
    }

    // 5b. Galaxus OpenTRANS buyerParty structure
    if (raw.buyerParty && (raw.buyerParty.street || raw.buyerParty.zip || raw.buyerParty.city)) {
      const bp = raw.buyerParty
      const personName = [bp.firstName, bp.contactName].filter(Boolean).join(' ').trim()
      const company = bp.name || ''
      const name = personName || company || order.buyerName || order.shippingName || ''
      const addition = [bp.name2, bp.name3, bp.department, bp.boxNo && bp.street ? `Postfach ${bp.boxNo}` : '']
        .filter(Boolean)
        .join(', ')
      const rawEmail = bp.email && !/^noreply@galaxus\.(ch|de)$/i.test(bp.email) ? bp.email : ''
      return {
        name,
        company,
        addressAddition: addition,
        street: bp.street || (bp.boxNo ? `Postfach ${bp.boxNo}` : ''),
        zip: bp.zip || '',
        city: bp.city || '',
        country: bp.countryCoded || bp.country || 'DE',
        phone: bp.phone || order.buyerPhone || order.shippingPhone || '',
        email: rawEmail || order.buyerEmail || '',
      }
    }

    // 6. Shopify structure
    if (raw.billing_address) {
      const name = `${raw.billing_address.first_name || ''} ${raw.billing_address.last_name || ''}`.trim() || raw.billing_address.company || order.buyerName || order.shippingName || ''
      return {
        name,
        company: raw.billing_address.company || '',
        addressAddition: raw.billing_address.address2 || '',
        street: `${raw.billing_address.address1 || ''} ${raw.billing_address.address2 || ''}`.trim(),
        zip: raw.billing_address.zip || '',
        city: raw.billing_address.city || '',
        country: raw.billing_address.country_code || raw.billing_address.country || 'DE',
        phone: raw.billing_address.phone || order.buyerPhone || order.shippingPhone || '',
        email: order.buyerEmail || ''
      }
    }

    // 7. Kaufland structure
    const kauflandBilling = Array.isArray(raw) ? raw[0]?.billing_address : raw.billing_address
    if (kauflandBilling && (kauflandBilling.street || kauflandBilling.postcode)) {
      const name = `${kauflandBilling.first_name || ''} ${kauflandBilling.last_name || ''}`.trim() || kauflandBilling.company_name || order.buyerName || ''
      return {
        name,
        company: kauflandBilling.company_name || '',
        addressAddition: kauflandBilling.additional_field || '',
        street: `${kauflandBilling.street || ''} ${kauflandBilling.house_number || ''}`.trim(),
        zip: kauflandBilling.postcode || '',
        city: kauflandBilling.city || '',
        country: kauflandBilling.country || 'DE',
        phone: kauflandBilling.phone || order.buyerPhone || order.shippingPhone || '',
        email: order.buyerEmail || ''
      }
    }

    // 8. Amazon rawOrder original shipping address snapshot
    // If the delivery address was previously modified, rawOrder.ShippingAddress preserves
    // the original address placed by the customer on Amazon.
    if (raw.rawOrder?.ShippingAddress) {
      const sa = raw.rawOrder.ShippingAddress
      let street = sa.AddressLine1 || ''
      let addressAddition = sa.AddressLine2 || ''
      let company = sa.CompanyName || ''
      const addressLine3 = sa.AddressLine3 || ''
      const hasNoNumber = (str: string) => !/\d/.test(str)
      const hasLetterAndNumber = (str: string) => /[a-zA-ZäöüßÄÖÜ]/.test(str) && /\d/.test(str)

      if (street && addressAddition && hasNoNumber(street) && hasLetterAndNumber(addressAddition) && addressAddition.length > 4) {
        if (!company) {
          company = street
          street = addressAddition
          addressAddition = addressLine3
        } else {
          const temp = street
          street = addressAddition
          addressAddition = temp + (addressLine3 ? `, ${addressLine3}` : '')
        }
      } else {
        if (addressAddition && addressLine3) {
          addressAddition = `${addressAddition}, ${addressLine3}`
        } else if (!addressAddition && addressLine3) {
          addressAddition = addressLine3
        }
      }

      return {
        name: sa.Name || order.buyerName || order.shippingName || '',
        company,
        addressAddition,
        street,
        zip: normalizePostalCode(sa.PostalCode, sa.CountryCode || 'DE'),
        city: sa.City || '',
        country: sa.CountryCode || 'DE',
        phone: sa.Phone || order.buyerPhone || '',
        email: raw.rawOrder?.BuyerEmail || order.buyerEmail || ''
      }
    }
  }

  // 9. Fallback: order's current shipping address
  if (order.shippingStreet) {
    return {
      name: order.buyerName || order.shippingName || '',
      company: order.shippingCompany || '',
      addressAddition: order.shippingAddressAddition || '',
      street: order.shippingStreet,
      zip: normalizePostalCode(order.shippingZip, order.shippingCountry || 'DE'),
      city: order.shippingCity || '',
      country: order.shippingCountry || 'DE',
      phone: order.buyerPhone || order.shippingPhone || '',
      email: order.buyerEmail || ''
    }
  }

  return null
}

export const US_STATE_CODES: ReadonlyArray<readonly [string, string]> = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'],
  ['CA', 'California'], ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'],
  ['DC', 'District of Columbia'], ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'],
  ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'],
  ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'],
  ['MD', 'Maryland'], ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'],
  ['MS', 'Mississippi'], ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'],
  ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'], ['NM', 'New Mexico'],
  ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'],
  ['OK', 'Oklahoma'], ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'],
  ['SC', 'South Carolina'], ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'],
  ['UT', 'Utah'], ['VT', 'Vermont'], ['VA', 'Virginia'], ['WA', 'Washington'],
  ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
  ['PR', 'Puerto Rico'], ['VI', 'U.S. Virgin Islands'], ['GU', 'Guam'],
  ['AS', 'American Samoa'], ['MP', 'Northern Mariana Islands'],
]

const US_CODE_SET = new Set(US_STATE_CODES.map(([code]) => code))
const US_NAME_TO_CODE = new Map(US_STATE_CODES.map(([code, name]) => [name.toLowerCase(), code]))

export function isUsShippingCountry(country: string | null | undefined): boolean {
  if (!country) return false
  const c = country.trim().toUpperCase()
  return c === 'US' || c === 'USA' || c === 'UNITED STATES' || c === 'VEREINIGTE STAATEN'
}

export function normalizeUsStateCode(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const upper = trimmed.toUpperCase()
  const withoutPrefix = upper.startsWith('US-') ? upper.slice(3).trim() : upper
  if (US_CODE_SET.has(withoutPrefix)) return withoutPrefix
  const byName = US_NAME_TO_CODE.get(trimmed.toLowerCase().replace(/\s+/g, ' '))
  return byName ?? null
}

/**
 * Formats a state/province value for DHL Parcel DE Shipping API v2 (`consignee.state`).
 * For USA addresses, DHL expects regional ISO 3166-2 codes such as `US-CA`.
 */
export function formatDhlConsigneeState(
  state: string | null | undefined,
  destinationCountryIso3: string | null | undefined
): string | undefined {
  if (!state || typeof state !== 'string') return undefined
  const trimmed = state.trim()
  if (!trimmed) return undefined
  if ((destinationCountryIso3 || '').trim().toUpperCase() === 'USA') {
    const code = normalizeUsStateCode(trimmed)
    if (code) return `US-${code}`
    const upper = trimmed.toUpperCase()
    if (/^US-[A-Z]{2}$/.test(upper)) return upper
  }
  return trimmed.slice(0, 20)
}

/**
 * Detects a US state written at the end of a city string (e.g., "Miami, FL" or "New York NY").
 */
export function extractUsStateFromCity(
  city: string | null | undefined
): { cleanCity: string; stateCode: string } | null {
  if (!city || typeof city !== 'string') return null
  const trimmed = city.trim()
  if (!trimmed) return null

  // Match comma/separator + 2-letter code or US-XX at the end: "Austin, TX" / "Austin, US-TX"
  const commaCodeMatch = trimmed.match(/^(.+?)[,;/-]\s*(?:US-)?([A-Za-z]{2})$/)
  if (commaCodeMatch) {
    const code = normalizeUsStateCode(commaCodeMatch[2])
    const cleanCity = commaCodeMatch[1].trim()
    if (code && cleanCity) {
      return { cleanCity, stateCode: code }
    }
  }

  // Match comma + full state name at the end: "Los Angeles, California"
  const commaNameMatch = trimmed.match(/^(.+?)[,;/-]\s*([A-Za-z][A-Za-z .]+)$/)
  if (commaNameMatch) {
    const code = normalizeUsStateCode(commaNameMatch[2])
    const cleanCity = commaNameMatch[1].trim()
    if (code && cleanCity) {
      return { cleanCity, stateCode: code }
    }
  }

  // Match whitespace + uppercase 2-letter US code or US-XX at the end: "Miami FL"
  const spaceCodeMatch = trimmed.match(/^(.+?)\s+(?:US-)?([A-Z]{2})$/)
  if (spaceCodeMatch) {
    const code = normalizeUsStateCode(spaceCodeMatch[2])
    const cleanCity = spaceCodeMatch[1].trim()
    if (code && cleanCity) {
      return { cleanCity, stateCode: code }
    }
  }

  return null
}

/**
 * Resolves the shipping state/province for an order from explicit storage or marketplace rawPayload.
 */
export function resolveShippingState(order: OrderAddressLike): string {
  const isUs = isUsShippingCountry(order.shippingCountry)
  const cleanState = (val: unknown): string => {
    if (typeof val !== 'string') return ''
    const trimmed = val.trim()
    if (!trimmed) return ''
    if (isUs) {
      return normalizeUsStateCode(trimmed) ?? trimmed
    }
    return trimmed
  }

  if (order.shippingState) {
    const direct = cleanState(order.shippingState)
    if (direct) return direct
  }

  const raw = typeof order.rawPayload === 'string'
    ? (() => {
        try {
          return JSON.parse(order.rawPayload)
        } catch {
          return null
        }
      })()
    : (order.rawPayload as any)

  if (raw) {
    const candidates = [
      raw.shippingState,
      raw.shipping_state,
      raw.shipping_address?.province_code,
      raw.shipping_address?.province,
      raw.shipping_address?.state,
      raw.rawOrder?.ShippingAddress?.StateOrRegion,
      raw.ShippingAddress?.StateOrRegion,
      raw.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo?.contactAddress?.stateOrProvince,
      raw.state,
      raw.shipping?.state,
      raw.deliveries?.[0]?.shippingOrderAddress?.countryState?.shortCode,
      raw.deliveries?.[0]?.shippingOrderAddress?.countryState?.name,
      raw.customer?.shipping_address?.state,
      raw.billing_address?.province_code,
      raw.billing_address?.province,
    ]
    for (const candidate of candidates) {
      const resolved = cleanState(candidate)
      if (resolved) return resolved
    }
  }

  if (isUs) {
    const extracted = extractUsStateFromCity(order.shippingCity)
    if (extracted) return extracted.stateCode
  }

  return ''
}

export type StoredOrderCustomsItem = {
  orderItemId?: string
  sku?: string | null
  hsCode?: string
  countryOfOrigin?: string
}

export function resolveOrderCustomsOverrides(rawPayload: unknown): StoredOrderCustomsItem[] {
  const raw = typeof rawPayload === 'string'
    ? (() => {
        try {
          return JSON.parse(rawPayload)
        } catch {
          return null
        }
      })()
    : (rawPayload as any)
  if (!raw || !Array.isArray(raw.customsItems)) return []
  return raw.customsItems.filter((entry: unknown) => entry && typeof entry === 'object')
}
