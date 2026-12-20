import { XMLParser } from 'fast-xml-parser'
import { formatGtin14 } from './galaxus-config'

const OPENTRANS_NS = 'http://www.opentrans.org/XMLSchema/2.1'
const BMECAT_NS = 'http://www.bmecat.org/bmecat/2005'

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  isArray: (tagName) =>
    [
      'PARTY',
      'PARTY_ID',
      'ORDER_ITEM',
      'CANCELREQUEST_ITEM',
      'RETURNREGISTRATION_ITEM',
      'INTERNATIONAL_PID',
      'BUYER_PID',
      'DESCRIPTION_SHORT',
      'NAME',
      'NAME2',
      'NAME3',
      'DEPARTMENT',
      'CONTACT_DETAILS',
      'STREET',
      'ZIP',
      'BOXNO',
      'CITY',
      'COUNTRY',
      'PHONE',
      'EMAIL',
      'VAT_ID',
      'TAX_DETAILS_FIX',
      'LANGUAGE',
    ].includes(tagName),
})

function firstText(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (Array.isArray(val)) return firstText(val[0])
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>
    if ('#text' in obj) return String(obj['#text'] ?? '').trim()
    return ''
  }
  return String(val).trim()
}

function toArray<T>(val: T | T[] | null | undefined): T[] {
  if (val === null || val === undefined) return []
  return Array.isArray(val) ? val : [val]
}

export function escapeXml(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;')
    .replace(/"/g, '&quot;')
}

export function formatGalaxusDateTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  )
}

export function formatGalaxusDateOnly(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

export interface GalaxusXmlParty {
  role: string
  partyId?: string
  partyIds?: { value: string; type?: string }[]
  name?: string
  name2?: string
  name3?: string
  department?: string
  title?: string
  firstName?: string
  contactName?: string
  street?: string
  zip?: string
  boxNo?: string
  city?: string
  country?: string
  countryCoded?: string
  phone?: string
  email?: string
  vatId?: string
}

export interface GalaxusXmlProductId {
  supplierPid: string
  internationalPid?: string
  buyerPid?: string
  descriptionShort?: string
}

export interface GalaxusParsedOrderItem {
  lineItemId: string
  productId: GalaxusXmlProductId
  quantity: number
  orderUnit: string
  unitPriceExclVat: number
  taxAmountPerUnit: number
  priceLineAmountExclVat: number
  deliveryStartDate?: string
  deliveryEndDate?: string
  deliveryDateType?: string
}

export interface GalaxusParsedOrder {
  orderId: string
  orderDate: string
  generationDate?: string
  language: string
  currency: string
  customerOrderReferenceId?: string
  buyerIdRef?: string
  supplierIdRef?: string
  parties: GalaxusXmlParty[]
  buyerParty?: GalaxusXmlParty
  supplierParty?: GalaxusXmlParty
  deliveryParty?: GalaxusXmlParty
  marketplaceParty?: GalaxusXmlParty
  headerUdx: {
    customerType?: string
    deliveryType?: string
    saturdayDeliveryAllowed?: boolean
    isCollectiveOrder?: boolean
    endCustomerOrderReference?: string
    physicalDeliveryNoteRequired?: boolean
  }
  items: GalaxusParsedOrderItem[]
  totalItemNum: number
  totalAmountExclVat: number
}

export interface GalaxusParsedCancelRequest {
  orderId: string
  cancelRequestDate: string
  language: string
  buyerIdRef?: string
  supplierIdRef?: string
  parties: GalaxusXmlParty[]
  items: {
    lineItemId: string
    productId: GalaxusXmlProductId
    quantity: number
  }[]
  totalItemNum: number
}

export interface GalaxusParsedReturnRegistration {
  orderId: string
  returnRegistrationId: string
  returnRegistrationDate: string
  language: string
  shipmentId?: string
  trackingTracingUrl?: string
  buyerIdRef?: string
  supplierIdRef?: string
  parties: GalaxusXmlParty[]
  items: {
    lineItemId: string
    productId: GalaxusXmlProductId
    quantity: number
    returnReasonCode: number
    returnReasonLabel: string
  }[]
  totalItemNum: number
}

const RETURN_REASON_LABELS: Record<number, string> = {
  1: 'Gefällt mir nicht',
  2: 'Falsche Grösse',
  3: 'Falsches Produkt',
  4: 'Lieferung zu spät',
  5: 'Entspricht nicht der Beschreibung',
  6: 'Falsch bestellt',
  7: 'Registriert von Marktplatz Händler',
  8: 'Widerruf',
}

type XmlRecord = Record<string, unknown>

function asXmlRecord(val: unknown): XmlRecord {
  return val && typeof val === 'object' ? (val as XmlRecord) : {}
}

function parseParties(partiesContainer: unknown): GalaxusXmlParty[] {
  const container = asXmlRecord(partiesContainer)
  const rawParties = toArray(container.PARTY)
  return rawParties.map((rawParty) => {
    const p = asXmlRecord(rawParty)
    const partyIdEntries = toArray(p.PARTY_ID).map((idObj) => {
      if (typeof idObj === 'object' && idObj !== null) {
        const rec = idObj as XmlRecord
        return {
          value: String(rec['#text'] ?? '').trim(),
          type: rec['@_type'] ? String(rec['@_type']) : undefined,
        }
      }
      return { value: String(idObj ?? '').trim() }
    })

    const primaryPartyId =
      partyIdEntries.find((e) => e.type === 'buyer_specific')?.value || partyIdEntries[0]?.value

    const addr = asXmlRecord(p.ADDRESS)
    const contact = asXmlRecord(toArray(addr.CONTACT_DETAILS)[0])

    return {
      role: firstText(p.PARTY_ROLE).toLowerCase(),
      partyId: primaryPartyId || undefined,
      partyIds: partyIdEntries.filter((e) => e.value),
      name: firstText(addr.NAME) || undefined,
      name2: firstText(addr.NAME2) || undefined,
      name3: firstText(addr.NAME3) || undefined,
      department: firstText(addr.DEPARTMENT) || undefined,
      title: firstText(contact.TITLE) || undefined,
      firstName: firstText(contact.FIRST_NAME) || undefined,
      contactName: firstText(contact.CONTACT_NAME) || undefined,
      street: firstText(addr.STREET) || undefined,
      zip: firstText(addr.ZIP) || undefined,
      boxNo: firstText(addr.BOXNO) || undefined,
      city: firstText(addr.CITY) || undefined,
      country: firstText(addr.COUNTRY) || undefined,
      countryCoded: firstText(addr.COUNTRY_CODED) || undefined,
      phone: firstText(addr.PHONE) || undefined,
      email: firstText(addr.EMAIL) || undefined,
      vatId: firstText(addr.VAT_ID) || undefined,
    }
  })
}

function parseProductId(rawPid: unknown): GalaxusXmlProductId {
  const pid = asXmlRecord(rawPid)
  return {
    supplierPid: firstText(pid.SUPPLIER_PID),
    internationalPid: firstText(pid.INTERNATIONAL_PID) || undefined,
    buyerPid: firstText(pid.BUYER_PID) || undefined,
    descriptionShort: firstText(pid.DESCRIPTION_SHORT) || undefined,
  }
}

export function parseGalaxusOrdpXml(xmlString: string): GalaxusParsedOrder {
  const parsed = xmlParser.parse(xmlString)
  const root = parsed?.ORDER
  if (!root) {
    throw new Error('Ungültige Galaxus ORDP XML: <ORDER> Root-Element fehlt.')
  }

  const header = root.ORDER_HEADER || {}
  const orderInfo = header.ORDER_INFO || {}
  const orderId = firstText(orderInfo.ORDER_ID)
  if (!orderId) {
    throw new Error('Ungültige Galaxus ORDP XML: <ORDER_ID> fehlt.')
  }

  const parties = parseParties(orderInfo.PARTIES)
  const udx = orderInfo.HEADER_UDX || {}
  const parseBool = (v: unknown) => {
    const s = firstText(v).toLowerCase()
    if (s === 'true' || s === '1') return true
    if (s === 'false' || s === '0') return false
    return undefined
  }

  const rawItems = toArray(root.ORDER_ITEM_LIST?.ORDER_ITEM)
  const items: GalaxusParsedOrderItem[] = rawItems.map((rawItem, idx: number) => {
    const item = asXmlRecord(rawItem)
    const priceFix = asXmlRecord(item.PRODUCT_PRICE_FIX)
    const taxDetails = asXmlRecord(toArray(priceFix.TAX_DETAILS_FIX)[0])
    const qty = parseFloat(firstText(item.QUANTITY) || '1') || 1
    const unitPriceExclVat = parseFloat(firstText(priceFix.PRICE_AMOUNT) || '0') || 0
    const taxAmountPerUnit = parseFloat(firstText(taxDetails.TAX_AMOUNT) || '0') || 0
    const priceLineAmountExclVat =
      parseFloat(firstText(item.PRICE_LINE_AMOUNT) || '') || unitPriceExclVat * qty

    const deliveryDate = asXmlRecord(item.DELIVERY_DATE)

    return {
      lineItemId: firstText(item.LINE_ITEM_ID) || String(idx + 1),
      productId: parseProductId(item.PRODUCT_ID),
      quantity: qty,
      orderUnit: firstText(item.ORDER_UNIT) || 'C62',
      unitPriceExclVat,
      taxAmountPerUnit,
      priceLineAmountExclVat,
      deliveryStartDate: firstText(deliveryDate.DELIVERY_START_DATE) || undefined,
      deliveryEndDate: firstText(deliveryDate.DELIVERY_END_DATE) || undefined,
      deliveryDateType: deliveryDate['@_type'] ? String(deliveryDate['@_type']) : undefined,
    }
  })

  const summary = root.ORDER_SUMMARY || {}
  const totalItemNum =
    parseInt(firstText(summary.TOTAL_ITEM_NUM) || '', 10) ||
    items.reduce((sum, i) => sum + i.quantity, 0)
  const totalAmountExclVat =
    parseFloat(firstText(summary.TOTAL_AMOUNT) || '') ||
    items.reduce((sum, i) => sum + i.priceLineAmountExclVat, 0)

  return {
    orderId,
    orderDate: firstText(orderInfo.ORDER_DATE),
    generationDate: firstText(header.CONTROL_INFO?.GENERATION_DATE) || undefined,
    language: firstText(orderInfo.LANGUAGE) || 'ger',
    currency: firstText(orderInfo.CURRENCY) || 'EUR',
    customerOrderReferenceId: firstText(orderInfo.CUSTOMER_ORDER_REFERENCE?.ORDER_ID) || undefined,
    buyerIdRef: firstText(orderInfo.ORDER_PARTIES_REFERENCE?.BUYER_IDREF) || undefined,
    supplierIdRef: firstText(orderInfo.ORDER_PARTIES_REFERENCE?.SUPPLIER_IDREF) || undefined,
    parties,
    buyerParty: parties.find((p) => p.role === 'buyer'),
    supplierParty: parties.find((p) => p.role === 'supplier'),
    deliveryParty: parties.find((p) => p.role === 'delivery'),
    marketplaceParty: parties.find((p) => p.role === 'marketplace'),
    headerUdx: {
      customerType: firstText(udx['UDX.DG.CUSTOMER_TYPE']) || undefined,
      deliveryType: firstText(udx['UDX.DG.DELIVERY_TYPE']) || undefined,
      saturdayDeliveryAllowed: parseBool(udx['UDX.DG.SATURDAY_DELIVERY_ALLOWED']),
      isCollectiveOrder: parseBool(udx['UDX.DG.IS_COLLECTIVE_ORDER']),
      endCustomerOrderReference: firstText(udx['UDX.DG.END_CUSTOMER_ORDER_REFERENCE']) || undefined,
      physicalDeliveryNoteRequired: parseBool(udx['UDX.DG.PHYSICAL_DELIVERY_NOTE_REQUIRED']),
    },
    items,
    totalItemNum,
    totalAmountExclVat,
  }
}

export function parseGalaxusCanpXml(xmlString: string): GalaxusParsedCancelRequest {
  const parsed = xmlParser.parse(xmlString)
  const root = parsed?.CANCELREQUEST
  if (!root) {
    throw new Error('Ungültige Galaxus CANP XML: <CANCELREQUEST> Root-Element fehlt.')
  }

  const info = root.CANCELREQUEST_HEADER?.CANCELREQUEST_INFO || {}
  const orderId = firstText(info.ORDER_ID)
  if (!orderId) {
    throw new Error('Ungültige Galaxus CANP XML: <ORDER_ID> fehlt.')
  }

  const parties = parseParties(info.PARTIES)
  const rawItems = toArray(root.CANCELREQUEST_ITEM_LIST?.CANCELREQUEST_ITEM)
  const items = rawItems.map((rawItem, idx: number) => {
    const item = asXmlRecord(rawItem)
    return {
      lineItemId: firstText(item.LINE_ITEM_ID) || String(idx + 1),
      productId: parseProductId(item.PRODUCT_ID),
      quantity: parseFloat(firstText(item.QUANTITY) || '1') || 1,
    }
  })

  return {
    orderId,
    cancelRequestDate: firstText(info.CANCELREQUEST_DATE),
    language: firstText(info.LANGUAGE) || 'ger',
    buyerIdRef: firstText(info.ORDER_PARTIES_REFERENCE?.BUYER_IDREF) || undefined,
    supplierIdRef: firstText(info.ORDER_PARTIES_REFERENCE?.SUPPLIER_IDREF) || undefined,
    parties,
    items,
    totalItemNum:
      parseInt(firstText(root.CANCELREQUEST_SUMMARY?.TOTAL_ITEM_NUM) || '', 10) ||
      items.reduce((sum, i) => sum + i.quantity, 0),
  }
}

export function parseGalaxusRetpXml(xmlString: string): GalaxusParsedReturnRegistration {
  const parsed = xmlParser.parse(xmlString)
  const root = parsed?.RETURNREGISTRATION
  if (!root) {
    throw new Error('Ungültige Galaxus RETP XML: <RETURNREGISTRATION> Root-Element fehlt.')
  }

  const info = root.RETURNREGISTRATION_HEADER?.RETURNREGISTRATION_INFO || {}
  const orderId = firstText(info.ORDER_ID)
  if (!orderId) {
    throw new Error('Ungültige Galaxus RETP XML: <ORDER_ID> fehlt.')
  }

  const parties = parseParties(info.PARTIES)
  const rawItems = toArray(root.RETURNREGISTRATION_ITEM_LIST?.RETURNREGISTRATION_ITEM)
  const items = rawItems.map((rawItem, idx: number) => {
    const item = asXmlRecord(rawItem)
    const code = parseInt(firstText(item.RETURNREASON) || '1', 10) || 1
    return {
      lineItemId: firstText(item.LINE_ITEM_ID) || String(idx + 1),
      productId: parseProductId(item.PRODUCT_ID),
      quantity: parseFloat(firstText(item.QUANTITY) || '1') || 1,
      returnReasonCode: code,
      returnReasonLabel: RETURN_REASON_LABELS[code] || `Grund ${code}`,
    }
  })

  return {
    orderId,
    returnRegistrationId: firstText(info.RETURNREGISTRATION_ID),
    returnRegistrationDate: firstText(info.RETURNREGISTRATION_DATE),
    language: firstText(info.LANGUAGE) || 'ger',
    shipmentId: firstText(info.SHIPMENT_ID) || undefined,
    trackingTracingUrl: firstText(info.TRACKING_TRACING_URL) || undefined,
    buyerIdRef: firstText(info.ORDER_PARTIES_REFERENCE?.BUYER_IDREF) || undefined,
    supplierIdRef: firstText(info.ORDER_PARTIES_REFERENCE?.SUPPLIER_IDREF) || undefined,
    parties,
    items,
    totalItemNum:
      parseInt(firstText(root.RETURNREGISTRATION_SUMMARY?.TOTAL_ITEM_NUM) || '', 10) ||
      items.reduce((sum, i) => sum + i.quantity, 0),
  }
}

function renderProductIdXml(pid: GalaxusXmlProductId, indent: string): string {
  const gtin14 = formatGtin14(pid.internationalPid)
  const lines: string[] = [`${indent}<PRODUCT_ID>`]
  if (pid.supplierPid) {
    lines.push(`${indent}\t<SUPPLIER_PID xmlns="${BMECAT_NS}">${escapeXml(pid.supplierPid)}</SUPPLIER_PID>`)
  }
  if (gtin14) {
    lines.push(`${indent}\t<INTERNATIONAL_PID xmlns="${BMECAT_NS}">${escapeXml(gtin14)}</INTERNATIONAL_PID>`)
  }
  if (pid.buyerPid) {
    lines.push(`${indent}\t<BUYER_PID xmlns="${BMECAT_NS}">${escapeXml(pid.buyerPid)}</BUYER_PID>`)
  }
  lines.push(`${indent}</PRODUCT_ID>`)
  return lines.join('\n')
}

function rootAttrs(): string {
  return `xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="${OPENTRANS_NS}" version="2.1"`
}

export function buildGalaxusOrdrXml(params: {
  orderId: string
  orderResponseDate?: Date
  supplierOrderId?: string
  items?: {
    productId: GalaxusXmlProductId
    quantity: number
    deliveryStartDate?: string
    deliveryEndDate?: string
  }[]
}): string {
  const dateStr = formatGalaxusDateTime(params.orderResponseDate || new Date())
  const items = params.items || []
  const itemsWithDates = items.filter((i) => i.deliveryStartDate)

  const itemXml = itemsWithDates
    .map((item) => {
      const start = item.deliveryStartDate!
      const end = item.deliveryEndDate || start
      return [
        `\t\t<ORDERRESPONSE_ITEM>`,
        renderProductIdXml(item.productId, '\t\t\t'),
        `\t\t\t<QUANTITY>${Math.max(0, Math.round(item.quantity))}</QUANTITY>`,
        `\t\t\t<DELIVERY_DATE>`,
        `\t\t\t\t<DELIVERY_START_DATE>${escapeXml(start)}</DELIVERY_START_DATE>`,
        `\t\t\t\t<DELIVERY_END_DATE>${escapeXml(end)}</DELIVERY_END_DATE>`,
        `\t\t\t</DELIVERY_DATE>`,
        `\t\t</ORDERRESPONSE_ITEM>`,
      ].join('\n')
    })
    .join('\n')

  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<ORDERRESPONSE ${rootAttrs()}>`,
    `\t<ORDERRESPONSE_HEADER>`,
    `\t\t<ORDERRESPONSE_INFO>`,
    `\t\t\t<ORDER_ID>${escapeXml(params.orderId)}</ORDER_ID>`,
    `\t\t\t<ORDERRESPONSE_DATE>${dateStr}</ORDERRESPONSE_DATE>`,
    ...(params.supplierOrderId
      ? [`\t\t\t<SUPPLIER_ORDER_ID>${escapeXml(params.supplierOrderId)}</SUPPLIER_ORDER_ID>`]
      : []),
    `\t\t</ORDERRESPONSE_INFO>`,
    `\t</ORDERRESPONSE_HEADER>`,
    itemsWithDates.length > 0
      ? `\t<ORDERRESPONSE_ITEM_LIST>\n${itemXml}\n\t</ORDERRESPONSE_ITEM_LIST>`
      : `\t<ORDERRESPONSE_ITEM_LIST/>`,
    `</ORDERRESPONSE>`,
  ].join('\n')
}

export function normalizeGalaxusCarrier(carrier: string | null | undefined): string {
  const c = (carrier || '').trim().toLowerCase()
  if (!c) return 'dhl'
  if (c.includes('hermes')) return 'hermes'
  if (c.includes('dhlfreight') || c.includes('dhl freight')) return 'dhlfreight'
  if (c.includes('dhl')) return 'dhl'
  if (c.includes('dpd')) return 'dpd'
  if (c.includes('ups')) return 'ups'
  if (c.includes('gls')) return 'gls'
  if (c.includes('tnt')) return 'tnt'
  if (c.includes('fedex')) return 'fedex'
  if (c.includes('swisspost') || c.includes('post ch') || c === 'post') return 'swisspost'
  if (c.includes('austria') || c.includes('österreichische post')) return 'austria-post'
  if (c.includes('asendia')) return 'asendia'
  if (c.includes('schenker')) return 'schenker'
  if (c.includes('dachser')) return 'dachser'
  return c.replace(/[^a-z0-9-]/g, '') || 'dhl'
}

function renderDeliveryAddressXml(addr: GalaxusXmlParty | undefined): string {
  if (!addr) {
    return `\t\t\t\t\t<ADDRESS/>`
  }

  const lines: string[] = [`\t\t\t\t\t<ADDRESS>`]
  if (addr.name) lines.push(`\t\t\t\t\t\t<NAME xmlns="${BMECAT_NS}">${escapeXml(addr.name.slice(0, 50))}</NAME>`)
  if (addr.name2) lines.push(`\t\t\t\t\t\t<NAME2 xmlns="${BMECAT_NS}">${escapeXml(addr.name2.slice(0, 50))}</NAME2>`)
  if (addr.name3) lines.push(`\t\t\t\t\t\t<NAME3 xmlns="${BMECAT_NS}">${escapeXml(addr.name3.slice(0, 50))}</NAME3>`)
  if (addr.department)
    lines.push(`\t\t\t\t\t\t<DEPARTMENT xmlns="${BMECAT_NS}">${escapeXml(addr.department.slice(0, 50))}</DEPARTMENT>`)
  if (addr.contactName) {
    lines.push(`\t\t\t\t\t\t<CONTACT_DETAILS>`)
    if (addr.title) lines.push(`\t\t\t\t\t\t\t<TITLE xmlns="${BMECAT_NS}">${escapeXml(addr.title.slice(0, 20))}</TITLE>`)
    if (addr.firstName)
      lines.push(`\t\t\t\t\t\t\t<FIRST_NAME xmlns="${BMECAT_NS}">${escapeXml(addr.firstName.slice(0, 50))}</FIRST_NAME>`)
    lines.push(`\t\t\t\t\t\t\t<CONTACT_NAME xmlns="${BMECAT_NS}">${escapeXml(addr.contactName.slice(0, 50))}</CONTACT_NAME>`)
    lines.push(`\t\t\t\t\t\t</CONTACT_DETAILS>`)
  }
  if (addr.street) lines.push(`\t\t\t\t\t\t<STREET xmlns="${BMECAT_NS}">${escapeXml(addr.street.slice(0, 50))}</STREET>`)
  if (addr.zip) lines.push(`\t\t\t\t\t\t<ZIP xmlns="${BMECAT_NS}">${escapeXml(addr.zip.slice(0, 20))}</ZIP>`)
  if (addr.boxNo) lines.push(`\t\t\t\t\t\t<BOXNO xmlns="${BMECAT_NS}">${escapeXml(addr.boxNo.slice(0, 20))}</BOXNO>`)
  if (addr.city) lines.push(`\t\t\t\t\t\t<CITY xmlns="${BMECAT_NS}">${escapeXml(addr.city.slice(0, 50))}</CITY>`)
  if (addr.country) lines.push(`\t\t\t\t\t\t<COUNTRY xmlns="${BMECAT_NS}">${escapeXml(addr.country.slice(0, 50))}</COUNTRY>`)
  if (addr.countryCoded)
    lines.push(`\t\t\t\t\t\t<COUNTRY_CODED xmlns="${BMECAT_NS}">${escapeXml(addr.countryCoded.slice(0, 2).toUpperCase())}</COUNTRY_CODED>`)
  lines.push(`\t\t\t\t\t</ADDRESS>`)
  return lines.join('\n')
}

export function buildGalaxusDelrXml(params: {
  dispatchNotificationId: string
  dispatchDate?: Date
  generationDate?: Date
  orderId: string
  trackingNumber: string
  carrier: string
  deliveryParty?: GalaxusXmlParty
  items: {
    productId: GalaxusXmlProductId
    quantity: number
    orderId?: string
  }[]
}): string {
  const now = new Date()
  const genStr = formatGalaxusDateTime(params.generationDate || now)
  const dispatchStr = formatGalaxusDateTime(params.dispatchDate || now)
  const shipmentId = (params.trackingNumber || '').trim() || 'per Briefpost'
  const shipmentCarrier = normalizeGalaxusCarrier(params.carrier)

  const itemsXml = params.items
    .map((item) =>
      [
        `\t\t<DISPATCHNOTIFICATION_ITEM>`,
        renderProductIdXml(item.productId, '\t\t\t'),
        `\t\t\t<QUANTITY>${Math.max(1, Math.round(item.quantity))}</QUANTITY>`,
        `\t\t\t<ORDER_REFERENCE>`,
        `\t\t\t\t<ORDER_ID>${escapeXml(item.orderId || params.orderId)}</ORDER_ID>`,
        `\t\t\t</ORDER_REFERENCE>`,
        `\t\t</DISPATCHNOTIFICATION_ITEM>`,
      ].join('\n')
    )
    .join('\n')

  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<DISPATCHNOTIFICATION ${rootAttrs()}>`,
    `\t<DISPATCHNOTIFICATION_HEADER>`,
    `\t\t<CONTROL_INFO>`,
    `\t\t\t<GENERATION_DATE>${genStr}</GENERATION_DATE>`,
    `\t\t</CONTROL_INFO>`,
    `\t\t<DISPATCHNOTIFICATION_INFO>`,
    `\t\t\t<DISPATCHNOTIFICATION_ID>${escapeXml(params.dispatchNotificationId.slice(0, 250))}</DISPATCHNOTIFICATION_ID>`,
    `\t\t\t<DISPATCHNOTIFICATION_DATE>${dispatchStr}</DISPATCHNOTIFICATION_DATE>`,
    `\t\t\t<PARTIES>`,
    `\t\t\t\t<PARTY>`,
    `\t\t\t\t\t<PARTY_ROLE>delivery</PARTY_ROLE>`,
    renderDeliveryAddressXml(params.deliveryParty),
    `\t\t\t\t</PARTY>`,
    `\t\t\t</PARTIES>`,
    `\t\t\t<SHIPMENT_ID>${escapeXml(shipmentId.slice(0, 250))}</SHIPMENT_ID>`,
    `\t\t\t<SHIPMENT_CARRIER>${escapeXml(shipmentCarrier)}</SHIPMENT_CARRIER>`,
    `\t\t</DISPATCHNOTIFICATION_INFO>`,
    `\t</DISPATCHNOTIFICATION_HEADER>`,
    `\t<DISPATCHNOTIFICATION_ITEM_LIST>`,
    itemsXml,
    `\t</DISPATCHNOTIFICATION_ITEM_LIST>`,
    `</DISPATCHNOTIFICATION>`,
  ].join('\n')
}

export function buildGalaxusEolnXml(params: {
  orderId: string
  cancelDate?: Date
  items: {
    productId: GalaxusXmlProductId
    quantity: number
  }[]
}): string {
  const dateStr = formatGalaxusDateTime(params.cancelDate || new Date())
  const itemsXml = params.items
    .map((item) =>
      [
        `\t\t<SUPPLIERCANCELNOTIFICATION_ITEM>`,
        renderProductIdXml(item.productId, '\t\t\t'),
        `\t\t\t<QUANTITY>${Math.max(1, Math.round(item.quantity))}</QUANTITY>`,
        `\t\t</SUPPLIERCANCELNOTIFICATION_ITEM>`,
      ].join('\n')
    )
    .join('\n')

  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<SUPPLIERCANCELNOTIFICATION ${rootAttrs()}>`,
    `\t<SUPPLIERCANCELNOTIFICATION_HEADER>`,
    `\t\t<SUPPLIERCANCELNOTIFICATION_INFO>`,
    `\t\t\t<ORDER_ID>${escapeXml(params.orderId)}</ORDER_ID>`,
    `\t\t\t<SUPPLIERCANCELNOTIFICATION_DATE>${dateStr}</SUPPLIERCANCELNOTIFICATION_DATE>`,
    `\t\t</SUPPLIERCANCELNOTIFICATION_INFO>`,
    `\t</SUPPLIERCANCELNOTIFICATION_HEADER>`,
    `\t<SUPPLIERCANCELNOTIFICATION_ITEM_LIST>`,
    itemsXml,
    `\t</SUPPLIERCANCELNOTIFICATION_ITEM_LIST>`,
    `</SUPPLIERCANCELNOTIFICATION>`,
  ].join('\n')
}

export function buildGalaxusCanrXml(params: {
  orderId: string
  confirmationDate?: Date
  items: {
    productId: GalaxusXmlProductId
    quantity: number
    accepted: boolean
    responseComment?: string
  }[]
}): string {
  const dateStr = formatGalaxusDateTime(params.confirmationDate || new Date())
  const itemsXml = params.items
    .map((item) => {
      const lines = [
        `\t\t<CANCELCONFIRMATION_ITEM>`,
        renderProductIdXml(item.productId, '\t\t\t'),
        `\t\t\t<QUANTITY>${Math.max(1, Math.round(item.quantity))}</QUANTITY>`,
        `\t\t\t<REQUESTACCEPTED>${item.accepted ? 'true' : 'false'}</REQUESTACCEPTED>`,
      ]
      if (!item.accepted) {
        const comment = (item.responseComment || 'Bereits versendet').slice(0, 100)
        lines.push(`\t\t\t<RESPONSECOMMENT>${escapeXml(comment)}</RESPONSECOMMENT>`)
      } else if (item.responseComment) {
        lines.push(`\t\t\t<RESPONSECOMMENT>${escapeXml(item.responseComment.slice(0, 100))}</RESPONSECOMMENT>`)
      }
      lines.push(`\t\t</CANCELCONFIRMATION_ITEM>`)
      return lines.join('\n')
    })
    .join('\n')

  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<CANCELCONFIRMATION ${rootAttrs()}>`,
    `\t<CANCELCONFIRMATION_HEADER>`,
    `\t\t<CANCELCONFIRMATION_INFO>`,
    `\t\t\t<ORDER_ID>${escapeXml(params.orderId)}</ORDER_ID>`,
    `\t\t\t<CANCELCONFIRMATION_DATE>${dateStr}</CANCELCONFIRMATION_DATE>`,
    `\t\t</CANCELCONFIRMATION_INFO>`,
    `\t</CANCELCONFIRMATION_HEADER>`,
    `\t<CANCELCONFIRMATION_ITEM_LIST>`,
    itemsXml,
    `\t</CANCELCONFIRMATION_ITEM_LIST>`,
    `</CANCELCONFIRMATION>`,
  ].join('\n')
}

export function buildGalaxusSurnXml(params: {
  orderId: string
  notificationDate?: Date
  items: {
    productId: GalaxusXmlProductId
    quantity: number
    accepted: boolean
    responseComment?: string
  }[]
}): string {
  const dateStr = formatGalaxusDateTime(params.notificationDate || new Date())
  const itemsXml = params.items
    .map((item) => {
      const lines = [
        `\t\t<SUPPLIERRETURNNOTIFICATION_ITEM>`,
        renderProductIdXml(item.productId, '\t\t\t'),
        `\t\t\t<QUANTITY>${Math.max(1, Math.round(item.quantity))}</QUANTITY>`,
        `\t\t\t<REQUESTACCEPTED>${item.accepted ? 'true' : 'false'}</REQUESTACCEPTED>`,
      ]
      if (!item.accepted) {
        const comment = (item.responseComment || 'Retoure abgelehnt').slice(0, 100)
        lines.push(`\t\t\t<RESPONSECOMMENT>${escapeXml(comment)}</RESPONSECOMMENT>`)
      } else if (item.responseComment) {
        lines.push(`\t\t\t<RESPONSECOMMENT>${escapeXml(item.responseComment.slice(0, 100))}</RESPONSECOMMENT>`)
      }
      lines.push(`\t\t</SUPPLIERRETURNNOTIFICATION_ITEM>`)
      return lines.join('\n')
    })
    .join('\n')

  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<SUPPLIERRETURNNOTIFICATION ${rootAttrs()}>`,
    `\t<SUPPLIERRETURNNOTIFICATION_HEADER>`,
    `\t\t<SUPPLIERRETURNNOTIFICATION_INFO>`,
    `\t\t\t<ORDER_ID>${escapeXml(params.orderId)}</ORDER_ID>`,
    `\t\t\t<SUPPLIERRETURNNOTIFICATION_DATE>${dateStr}</SUPPLIERRETURNNOTIFICATION_DATE>`,
    `\t\t</SUPPLIERRETURNNOTIFICATION_INFO>`,
    `\t</SUPPLIERRETURNNOTIFICATION_HEADER>`,
    `\t<SUPPLIERRETURNNOTIFICATION_ITEM_LIST>`,
    itemsXml,
    `\t</SUPPLIERRETURNNOTIFICATION_ITEM_LIST>`,
    `</SUPPLIERRETURNNOTIFICATION>`,
  ].join('\n')
}

export function getGalaxusLocalizedRejectionComment(language: string | undefined, kind: 'cancel' | 'return'): string {
  const lang = (language || 'ger').toLowerCase()
  if (kind === 'cancel') {
    if (lang.startsWith('eng') || lang === 'en') return 'Already shipped'
    if (lang.startsWith('fra') || lang === 'fr') return 'Déjà expédié'
    if (lang.startsWith('ita') || lang === 'it') return 'Già spedito'
    return 'Bereits versendet'
  }
  if (lang.startsWith('eng') || lang === 'en') return 'Damaged, therefore rejected.'
  if (lang.startsWith('fra') || lang === 'fr') return 'Endommagé, donc refusé.'
  if (lang.startsWith('ita') || lang === 'it') return 'Danneggiato, pertanto rifiutato.'
  return 'Beschädigt, deshalb abgelehnt.'
}
