'use client'

import { useState, Fragment, ReactNode, useEffect, useMemo, useTransition, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { format } from 'date-fns'
import { de } from 'date-fns/locale'
import { Package, Truck, CheckCircle2, Store, Clock, XCircle, RefreshCw, Copy, Check, Calendar, Scissors, RotateCcw, AlertTriangle, Archive, ArchiveRestore, FileX2, FilePlus2 } from 'lucide-react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { generateHermesLabelsAction, generateDhlLabelsAction, generateSingleDhlReturnLabelAction, generateDpdLabelsAction } from '@/app/actions/shipping'
import { archiveOrderAction, archiveOrdersBulkAction, unarchiveOrderAction, unarchiveOrdersBulkAction, updateOrderStatusAction, updateOrderAddressAction, updateOrderBillingAddressAction, generateOrDownloadInvoicesBulkAction, markOrderAsShippedManuallyAction, getOrderLabelsAction, updateOrderNotesAction, refundOrderAction, refundOrderPartialAction, updateOrderScheduledShipmentDateAction, bulkScheduleLaterShipmentAction, retryMarketplaceConfirmationAction, markMarketplaceConfirmationAsConfirmedAction, markMarketplaceConfirmationsBulkAction } from '@/app/actions/orders'
import { getInvoiceDownloadUrl } from '@/app/actions/invoices'
import type { Order, OrderItem } from '@/db/schema/orders'
import type { Invoice, InvoiceLog } from '@/db/schema/invoices'
import type { DhlConfig } from '@/app/(dashboard)/integrations/dhl-form'
import type { DpdConfig } from '@/adapters/shipping/dpd'
import { OttoRefundModal } from '@/components/orders/OttoRefundModal'
import { DecathlonRefundModal } from '@/components/orders/DecathlonRefundModal'
import { SplitOrderModal } from '@/components/orders/SplitOrderModal'
import { CancelOrderModal } from '@/components/orders/CancelOrderModal'
import { CancelAndReissueInvoiceModal } from '@/components/orders/CancelAndReissueInvoiceModal'
import { DhlReturnLabelModal } from '@/components/orders/DhlReturnLabelModal'
import {
  US_STATE_CODES,
  isUsShippingCountry,
  resolveBillingAddress,
  resolveOrderCustomsOverrides,
  resolveShippingState,
} from '@/lib/order-address'
import { getMarketplaceShippingInfo } from '@/lib/order-dates'
import { getOrderDisplayNumber } from '@/lib/order-number'
import { calculateOrderRefundStats, allocateRefundsToOrderItems } from '@/lib/order-refunds'
import { isAmazonSwitzerlandOrder, getOrderNoInvoiceReason, getOrderReplacementDetails } from '@/lib/orders'
import { formatLoomDisplayName, getLoomOrderMarketplaceKey, isLoomMarketplace } from '@/lib/loom-config'

export type OrderWithItems = Order & { items: OrderItem[], returns?: any[], invoice?: (Invoice & { logs?: InvoiceLog[] }) | null }

type DhlCustomsItemInput = {
  orderItemId?: string
  sku?: string | null
  title: string
  quantity: number
  hsCode: string
  countryOfOrigin: string
  hasMatchedProduct: boolean
}

type DhlOrderSelection = {
  productCode: string
  weight: number
  withReturnLabel: boolean
  postalDeliveryDutyPaid: boolean
  shippingState: string
  customsItems: DhlCustomsItemInput[]
  saveCustomsToProducts: boolean
}

type SearchSuggestion = {
  label: string
  value: string
  detail: string
}

const getOrderNumber = (order: OrderWithItems) => {
  return getOrderDisplayNumber(order)
}

const getOrderBuyerName = (order: OrderWithItems) => {
  const source = order as OrderWithItems & { buyer?: { name?: string | null } | null; buyerName?: string | null }
  return String(source.buyerName || source.buyer?.name || '')
}

const formatCustomerName = (name: string) => {
  if (!name) return ''
  if (name.length <= 20) return name
  return name.match(/.{1,20}(\s|$)/g)?.join('\n') || name
}

const getDisplayStatus = (status: string | null) => {
  if (status === 'invoiced') return 'pending'
  return status || 'pending'
}

const formatCountry = (code?: string | null) => {
  if (!code) return 'DE'
  const map: Record<string, string> = {
    'DEU': 'DE', 'AUT': 'AT', 'CHE': 'CH', 'FRA': 'FR',
    'ITA': 'IT', 'ESP': 'ES', 'NLD': 'NL', 'BEL': 'BE',
    'POL': 'PL', 'DNK': 'DK', 'SWE': 'SE', 'NOR': 'NO',
    'FIN': 'FI', 'GBR': 'GB'
  }
  return map[code.toUpperCase()] || code.toUpperCase()
}

const DOMESTIC_DHL_PRODUCT_CODES = ['V01PAK', 'V62WP', 'V62KP']

const EU_SHIPPING_COUNTRIES = new Set([
  'AT', 'AUT', 'BE', 'BEL', 'BG', 'BGR', 'HR', 'HRV', 'CY', 'CYP', 'CZ', 'CZE',
  'DK', 'DNK', 'EE', 'EST', 'FI', 'FIN', 'FR', 'FRA', 'DE', 'DEU', 'GR', 'GRC',
  'HU', 'HUN', 'IE', 'IRL', 'IT', 'ITA', 'LV', 'LVA', 'LT', 'LTU', 'LU', 'LUX',
  'MT', 'MLT', 'NL', 'NLD', 'PL', 'POL', 'PT', 'PRT', 'RO', 'ROU', 'SK', 'SVK',
  'SI', 'SVN', 'ES', 'ESP', 'SE', 'SWE', 'MC', 'MCO',
])

const isNonEuShippingCountry = (country: string | null | undefined): boolean => {
  if (!country || !country.trim()) return false
  return !EU_SHIPPING_COUNTRIES.has(country.trim().toUpperCase())
}

const productHasPddpService = (services?: string[] | null): boolean => {
  if (!services || services.length === 0) return false
  return services.some((s) => {
    const n = s.trim().toLowerCase()
    return (
      n === 'pddp (postal delivered duty paid)' ||
      n === 'pddp' ||
      n === 'postal delivered duty paid' ||
      n === 'postaldeliverydutypaid'
    )
  })
}

const getDefaultDhlProductCode = (country: string | null | undefined, config: DhlConfig | null | undefined): string => {
  const hasZone = (prodCode: string) => {
    return (
      !!config?.zones?.find(z => z.productCode === prodCode && z.billingNumber?.trim()) ||
      !!config?.products?.find(p => p.productCode === prodCode && (p.billingNumber?.trim() || config?.accountNumber))
    )
  }

  const getFirstConfigured = (domesticOnly: boolean) => {
    if (config?.products && config.products.length > 0) {
      const match = config.products.find(p => {
        if (!p.billingNumber?.trim() && !config.accountNumber) return false
        if (p.productCode === 'V07PAK') return false
        const isDom = DOMESTIC_DHL_PRODUCT_CODES.includes(p.productCode)
        return domesticOnly ? isDom : !isDom
      })
      if (match) return match.productCode
    }
    if (config?.zones && config.zones.length > 0) {
      const match = config.zones.find(z => {
        if (!z.billingNumber?.trim()) return false
        if (z.productCode === 'V07PAK') return false
        const isDom = DOMESTIC_DHL_PRODUCT_CODES.includes(z.productCode)
        return domesticOnly ? isDom : !isDom
      })
      if (match) return match.productCode
    }
    return domesticOnly ? 'V01PAK' : 'V53WPAK'
  }

  if (!country) {
    if (hasZone('V01PAK')) return 'V01PAK'
    return getFirstConfigured(true)
  }

  const c = country.toUpperCase()
  const isDomestic = ['DE', 'DEU'].includes(c)
  if (isDomestic) {
    if (hasZone('V01PAK')) return 'V01PAK'
    if (hasZone('V62WP')) return 'V62WP'
    if (hasZone('V62KP')) return 'V62KP'
    return getFirstConfigured(true)
  }

  const connectCountries = ['BE', 'BEL', 'LU', 'LUX', 'NL', 'NLD', 'AT', 'AUT', 'PL', 'POL', 'SK', 'SVK', 'CZ', 'CZE']
  const isConnect = connectCountries.includes(c)

  if (isConnect) {
    if (hasZone('V55PAK')) return 'V55PAK' // DHL Paket Connect
    if (hasZone('V53WPAK') || hasZone('V06PAK')) return 'V53WPAK' // DHL Paket International
    if (hasZone('V66WPI')) return 'V66WPI' // Warenpost International
  } else {
    const europeanCountries = [
      'FR', 'FRA', 'IT', 'ITA', 'ES', 'ESP', 'DK', 'DNK', 'SE', 'SWE', 'FI', 'FIN', 'EE', 'EST', 'LV', 'LVA', 'LT', 'LTU',
      'IE', 'IRL', 'PT', 'PRT', 'GR', 'GRC', 'BG', 'BGR', 'RO', 'ROU', 'HU', 'HUN', 'HR', 'HRV', 'SI', 'SVN',
      'CH', 'CHE', 'GB', 'GBR', 'NO', 'NOR'
    ]
    const isEurope = europeanCountries.includes(c)
    if (isEurope) {
      if (hasZone('V66WPI')) return 'V66WPI' // Warenpost International
      if (hasZone('V53WPAK') || hasZone('V06PAK')) return 'V53WPAK' // DHL Paket International
    }
  }

  // Fallback / default international
  if (hasZone('V66WPI')) return 'V66WPI'
  if (hasZone('V53WPAK') || hasZone('V06PAK')) return 'V53WPAK'
  if (hasZone('V55PAK')) return 'V55PAK'
  
  return getFirstConfigured(false)
}

const ALL_DHL_PRODUCTS = [
  { value: 'V01PAK', label: 'DHL Paket' },
  { value: 'V62WP', label: 'Warenpost' },
  { value: 'V66WPI', label: 'Warenpost International' },
  { value: 'V62KP', label: 'DHL Kleinpaket' },
  { value: 'V53WPAK', label: 'DHL Paket International' },
  { value: 'V54EPAK', label: 'DHL Europaket' },
  { value: 'V55PAK', label: 'DHL Paket Connect' },
]

const formatMarketplaceName = (mp: string | null, shippingCountry?: string | null) => {
  if (!mp || mp.toLowerCase() === 'manual') return 'Manuell'
  const lower = mp.toLowerCase()
  if (lower === 'mirakl_decathlon') {
    if (shippingCountry) {
      const countryCode = formatCountry(shippingCountry)
      return `Decathlon ${countryCode}`
    }
    return 'Decathlon DE'
  }
  if (lower === 'mirakl_decathlon_eu') return 'MIRAKL Hauptaccount'
  if (lower === 'mirakl_mediamarkt') return 'MediaMarkt'
  if (lower === 'otto') return 'Otto'
  if (lower === 'shopify') return 'Shopify'
  if (lower === 'aboutyou') return 'About You'
  if (lower === 'amazon') return 'Amazon'
  if (lower === 'kaufland') return 'Kaufland'
  if (lower === 'ebay') return 'eBay'
  if (lower === 'etsy') return 'Etsy'
  if (lower === 'galaxus') return 'Galaxus'
  if (isLoomMarketplace(lower)) return formatLoomDisplayName(lower)

  let resolvedName = mp
  if (lower === 'mirakl_custom') {
    resolvedName = 'Decathlon DE'
  } else if (lower.includes('decathlon')) {
    const parts = lower.split(' ')
    if (parts.length > 1 && parts[0] === 'decathlon') {
      resolvedName = `Decathlon ${parts[1].toUpperCase()}`
    } else {
      resolvedName = 'Decathlon DE'
    }
  } else {
    resolvedName = mp.charAt(0).toUpperCase() + mp.slice(1)
  }

  if (resolvedName.toLowerCase().startsWith('decathlon') && shippingCountry) {
    const countryCode = formatCountry(shippingCountry)
    if (!resolvedName.toLowerCase().endsWith(` ${countryCode.toLowerCase()}`)) {
      return `Decathlon ${countryCode}`
    }
  }

  return resolvedName
}

const formatDate = (dateInput: Date | string | null | undefined, includeTime = false) => {
  if (!dateInput) return '—'
  try {
    const formatter = new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(includeTime ? {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      } : {})
    })
    const parts = formatter.formatToParts(new Date(dateInput))
    const day = parts.find(p => p.type === 'day')?.value
    const month = parts.find(p => p.type === 'month')?.value
    const year = parts.find(p => p.type === 'year')?.value
    if (includeTime) {
      const hour = parts.find(p => p.type === 'hour')?.value
      const minute = parts.find(p => p.type === 'minute')?.value
      return `${day}.${month}.${year} ${hour}:${minute}`
    }
    return `${day}.${month}.${year}`
  } catch (e) {
    return '—'
  }
}

const getTrackingUrl = (trackingNumber: string): string => {
  const clean = trackingNumber.trim().replace(/\s+/g, '')
  const upper = clean.toUpperCase()

  // 1. UPS (typically starts with 1Z and has 18 characters)
  if (/^1Z[A-Z0-9]{16}$/.test(upper)) {
    return `https://www.ups.com/track?loc=de_DE&requester=ST&trackNums=${clean}/trackdetails`
  }

  // 2. Hermes (starts with H, starts with HERMES-, or is exactly 14 digits)
  if (
    upper.startsWith('HERMES-') ||
    /^H\d{19}$/.test(upper) ||
    /^\d{14}$/.test(upper)
  ) {
    return `https://www.myhermes.de/empfangen/sendungsverfolgung/sendungsinformation/#${clean}`
  }

  // 3. DPD (typically 11, 14, or 15 digits)
  if (/^\d{11}$/.test(upper) || /^\d{15}$/.test(upper)) {
    return `https://tracking.dpd.de/status/de_DE/parcel/${clean}`
  }

  // 4. GLS (typically 11 or 12 digits, or 9 alphanumeric characters)
  if (/^[A-Z0-9]{9}$/.test(upper) || /^\d{11}$/.test(upper)) {
    return `https://www.gls-pakete.de/sendungsverfolgung?match=${clean}`
  }

  // 5. DHL / Deutsche Post (default/fallback since it's the most common)
  return `https://www.dhl.de/de/privatkunden/pakete-empfangen/verfolgen.html?piececode=${clean}`
}


const getMarketplaceBadgeStyle = (mp: string) => {
  const lowerMp = (mp || '').toLowerCase()
  if (lowerMp.includes('decathlon')) {
    return { backgroundColor: '#e3f2fd', color: '#0d47a1' }
  }
  switch (lowerMp) {
    case 'otto':
      return { backgroundColor: '#ffebee', color: '#c62828' }
    case 'aboutyou':
      return { backgroundColor: '#f3e5f5', color: '#6a1b9a' }
    case 'shopify':
      return { backgroundColor: '#e8f5e9', color: '#2e7d32' }
    case 'mirakl_mediamarkt':
      return { backgroundColor: '#e3f2fd', color: '#0d47a1' }
    case 'amazon':
      return { backgroundColor: '#fff3e0', color: '#e65100' }
    case 'kaufland':
      return { backgroundColor: '#fce8e6', color: '#c5221f' }
    case 'ebay':
      return { backgroundColor: '#e8f0fe', color: '#1967d2' }
    case 'etsy':
      return { backgroundColor: '#fff0e6', color: '#f1641e' }
    case 'galaxus':
      return { backgroundColor: '#f1f5f9', color: '#0f172a' }
    default:
      if (isLoomMarketplace(lowerMp)) {
        return { backgroundColor: '#fdf2f8', color: '#9d174d' }
      }
      // Custom Mirakl integration style (nice clean green)
      return { backgroundColor: '#e8f5e9', color: '#1b5e20' }
  }
}

const Tooltip = ({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) => {
  return (
    <div className="relative group/tooltip flex items-center">
      <div className="cursor-help">
        {children}
      </div>
      <div className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-2.5 hidden group-hover/tooltip:block bg-white text-slate-800 text-xs px-3 py-2 rounded-xl shadow-[0_10px_25px_-5px_rgba(0,0,0,0.1),_0_8px_10px_-6px_rgba(0,0,0,0.1)] border border-slate-100 whitespace-nowrap z-[100] transition-all duration-200 min-w-[120px] text-center">
        <div className="font-bold text-slate-900 leading-tight">{title}</div>
        {subtitle && <div className="text-[10px] text-slate-500 font-medium mt-0.5 leading-normal">{subtitle}</div>}
        {/* Tooltip triangle */}
        <div className="absolute top-full left-1/2 -translate-x-1/2 border-[5px] border-transparent border-t-white"></div>
        {/* Tooltip triangle shadow/border */}
        <div className="absolute top-full left-1/2 -translate-x-1/2 border-[5px] border-transparent border-t-slate-100 -z-10 mt-[0.5px]"></div>
      </div>
    </div>
  )
}

const getOrderProgressStates = (order: OrderWithItems, customMiraklIntegrations: any[] = []) => {
  const customMpNames = customMiraklIntegrations.map((i: any) => (i.metadata?.customName || '').toLowerCase())
  const orderMpLower = order.marketplace?.toLowerCase() || ''
  const isMarketplacePrepaid = ['otto', 'amazon', 'mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_mediamarkt', 'aboutyou', 'kaufland', 'ebay', 'etsy', 'galaxus'].includes(orderMpLower) || isLoomMarketplace(orderMpLower) || customMpNames.includes(orderMpLower)
  const isShopifyPaid = order.marketplace === 'shopify' && ((order.rawPayload as any)?.financial_status === 'paid' || (order.rawPayload as any)?.financial_status === undefined)
  const paymentLog = order.invoice?.logs?.find((l: any) => l.action === 'payment')
  const isInvoicePaid = !!paymentLog
  const isPaidActive = isMarketplacePrepaid || isShopifyPaid || isInvoicePaid

  return {
    ordered: true,
    paid: isPaidActive,
    shipped: order.status === 'shipped',
    invoice: !!order.invoiceId,
    label: !!order.labelUrl,
  }
}

const renderOrderProgress = (order: OrderWithItems, customMiraklIntegrations: any[] = []) => {
  const states = getOrderProgressStates(order, customMiraklIntegrations)
  
  // 1. Ordered (Bestellt)
  const orderedDate = order.marketplacePurchaseDate || order.createdAt
  const orderedDateStr = orderedDate ? format(new Date(orderedDate), 'dd.MM.yyyy HH:mm', { locale: de }) : '—'

  // 2. Paid (Bezahlt)
  const paymentLog = order.invoice?.logs?.find((l: any) => l.action === 'payment')
  let paidTooltipTitle = "Zahlung ausstehend"
  let paidTooltipSubtitle = "Zahlung offen"
  if (states.paid) {
    paidTooltipTitle = "Zahlung erhalten"
    if (paymentLog) {
      const paymentDate = paymentLog.createdAt ? format(new Date(paymentLog.createdAt), 'dd.MM.yyyy HH:mm', { locale: de }) : ''
      paidTooltipSubtitle = `Zahlung erfasst am ${paymentDate}`
    } else if (['otto', 'amazon', 'mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_mediamarkt', 'aboutyou', 'kaufland', 'ebay', 'etsy', 'galaxus'].includes(order.marketplace?.toLowerCase() || '') || isLoomMarketplace(order.marketplace) || customMiraklIntegrations.map((i: any) => (i.metadata?.customName || '').toLowerCase()).includes(order.marketplace?.toLowerCase() || '')) {
      paidTooltipSubtitle = `Zahlung über ${formatMarketplaceName(order.marketplace, order.shippingCountry)}`
    } else if (order.marketplace === 'shopify') {
      paidTooltipSubtitle = "Zahlung über Shopify abgewickelt"
    } else {
      paidTooltipSubtitle = "Zahlung abgeschlossen"
    }
  }

  // 3. Shipped (Versendet)
  const shippedDate = states.shipped ? order.updatedAt : null
  const shippedDateStr = shippedDate ? format(new Date(shippedDate), 'dd.MM.yyyy', { locale: de }) : ''
  const isMarketplaceFailed = order.marketplaceConfirmationStatus === 'failed'
  const shippedTooltipTitle = isMarketplaceFailed 
    ? "Marktplatz-Übertragung fehlgeschlagen" 
    : (states.shipped ? "Versendet" : "Versand ausstehend")
  const shippedTooltipSubtitle = isMarketplaceFailed 
    ? (order.marketplaceConfirmationError || "Übertragung an Marktplatz fehlgeschlagen")
    : (states.shipped ? `Versendet am ${shippedDateStr}` : "Noch nicht versendet")

  // 4. Invoice (Rechnung)
  const isAmazonCH = isAmazonSwitzerlandOrder(order)
  const isInvoiceCancelled = Boolean(order.invoiceId && order.invoice?.status === 'cancelled')
  const noInvoiceReason = !states.invoice ? getOrderNoInvoiceReason(order) : null
  const replDetails = getOrderReplacementDetails(order)
  const invoiceNumber = order.invoice?.invoiceNumber
  const invoiceDate = order.invoice?.issuedAt || order.invoice?.createdAt
  const invoiceDateStr = invoiceDate ? format(new Date(invoiceDate), 'dd.MM.yyyy', { locale: de }) : ''
  const invoiceTooltipTitle = isInvoiceCancelled
    ? "Rechnung storniert"
    : states.invoice 
      ? "Rechnung erstellt" 
      : (noInvoiceReason ? "Keine Rechnung erforderlich" : "Rechnung ausstehend")
  const invoiceTooltipSubtitle = isInvoiceCancelled
    ? `Nr. ${invoiceNumber} storniert – neue Rechnung kann erstellt werden`
    : states.invoice 
      ? `Nr. ${invoiceNumber} vom ${invoiceDateStr}` 
      : (isAmazonCH
          ? "Amazon Schweiz (Amazon VCS / Facilitator)"
          : replDetails.isReplacement
            ? "Ersatzlieferung (ohne Berechnung)"
            : noInvoiceReason
              ? "0,00 € Bestellung (ohne Rechnung)"
              : "Rechnung fehlt")

  // 5. Shipping Label (Versandlabel)
  const labelTooltipTitle = states.label ? "Versandlabel erstellt" : "Kein Versandlabel"
  const labelTooltipSubtitle = states.label ? "Etikett generiert" : "Kein Label vorhanden"

  const getIconClass = (isActive: boolean) => isActive ? 'text-emerald-500 hover:text-emerald-600 transition-colors' : 'text-gray-300 hover:text-gray-400 transition-colors'

  return (
    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      {/* 1. Bestellt */}
      <Tooltip title="Bestellt" subtitle={`Bestellt am ${orderedDateStr}`}>
        <svg className={`w-5 h-5 ${getIconClass(states.ordered)}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
          <circle cx="9" cy="21" r="1" />
          <circle cx="20" cy="21" r="1" />
          <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
        </svg>
      </Tooltip>

      {/* 2. Bezahlt */}
      <Tooltip title={paidTooltipTitle} subtitle={paidTooltipSubtitle}>
        <svg className={`w-5 h-5 ${getIconClass(states.paid)}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
          <rect x="2" y="6" width="20" height="12" rx="2" />
          <circle cx="12" cy="12" r="2" />
          <path d="M6 12h.01M18 12h.01" />
        </svg>
      </Tooltip>

      {/* 3. Versendet */}
      <Tooltip title={shippedTooltipTitle} subtitle={shippedTooltipSubtitle}>
        <div className="relative inline-flex items-center justify-center">
          <svg className={`w-5 h-5 ${isMarketplaceFailed ? 'text-amber-500 hover:text-amber-600' : getIconClass(states.shipped)}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
            <rect x="2" y="7" width="13" height="10" rx="1" />
            <polygon points="15 8 19 8 22 11 22 17 15 17 15 8" />
            <circle cx="7" cy="17" r="2" />
            <circle cx="17" cy="17" r="2" />
          </svg>
          {isMarketplaceFailed && (
            <span className="absolute -top-1 -right-1 flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
            </span>
          )}
        </div>
      </Tooltip>

      {/* 4. Rechnung */}
      <Tooltip title={invoiceTooltipTitle} subtitle={invoiceTooltipSubtitle}>
        <svg className={`w-5 h-5 ${isInvoiceCancelled ? 'text-amber-500 hover:text-amber-600 transition-colors' : getIconClass(states.invoice)}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
          <polyline points="10 9 9 9 8 9" />
        </svg>
      </Tooltip>

      {/* 5. Versandlabel */}
      <Tooltip title={labelTooltipTitle} subtitle={labelTooltipSubtitle}>
        <svg className={`w-5 h-5 ${getIconClass(states.label)}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z" />
          <path d="M7 7h.01" />
        </svg>
      </Tooltip>
    </div>
  )
}

export function OrdersTable({ 
  orders, 
  totalOrdersCount = 0,
  currentPage = 1,
  pageSize = 25,
  urlParams = {} as any,
  hermesDefaultParcelClass = 'XS',
  customMiraklIntegrations = [],
  loomIntegrations = [],
  dhlConfig = null,
  dpdConfig = null,
  hasDpdIntegration = false,
  hasKauflandIntegration = false,
  hasEbayIntegration = false,
  hasAboutYouIntegration = false,
  hasOttoIntegration = false,
  hasDecathlonIntegration = false,
  hasAmazonIntegration = false,
  hasShopifyIntegration = false,
  hasEtsyIntegration = false,
  hasGalaxusIntegration = false,
  allUniqueCountries = [],
  allUniqueMarketplaceCountries = [],
  productCustomsBySku = {},
}: { 
  orders: OrderWithItems[]
  totalOrdersCount?: number
  currentPage?: number
  pageSize?: number
  urlParams?: any
  hermesDefaultParcelClass?: string
  customMiraklIntegrations?: any[]
  loomIntegrations?: any[]
  dhlConfig?: DhlConfig | null
  dpdConfig?: Partial<DpdConfig> | null
  hasDpdIntegration?: boolean
  hasKauflandIntegration?: boolean
  hasEbayIntegration?: boolean
  hasAboutYouIntegration?: boolean
  hasOttoIntegration?: boolean
  hasDecathlonIntegration?: boolean
  hasAmazonIntegration?: boolean
  hasShopifyIntegration?: boolean
  hasEtsyIntegration?: boolean
  hasGalaxusIntegration?: boolean
  allUniqueCountries?: string[]
  allUniqueMarketplaceCountries?: { marketplace: string | null, country: string | null }[]
  productCustomsBySku?: Record<string, { hsCode: string | null; countryOfOrigin: string | null; weight?: number | null }>
}) {
  const configuredDhlProducts = useMemo(() => {
    const activeCodes = new Set<string>()
    if (dhlConfig?.products && dhlConfig.products.length > 0) {
      for (const p of dhlConfig.products) {
        if (p.productCode && (p.billingNumber?.trim() || dhlConfig.accountNumber)) {
          activeCodes.add(p.productCode)
        }
      }
    }
    if (dhlConfig?.zones && dhlConfig.zones.length > 0) {
      for (const z of dhlConfig.zones) {
        if (z.billingNumber?.trim() && z.productCode) {
          activeCodes.add(z.productCode)
        }
      }
    }
    if (activeCodes.size === 0) {
      return ALL_DHL_PRODUCTS
    }
    const configured = ALL_DHL_PRODUCTS.filter(p => activeCodes.has(p.value))
    return configured.length > 0 ? configured : ALL_DHL_PRODUCTS
  }, [dhlConfig])

  const getProductsCategorizedForCountry = useCallback((country: string | null | undefined) => {
    const c = country ? country.toUpperCase() : 'DE'
    const isDomestic = ['DE', 'DEU'].includes(c)

    // Build unique product list from user's dhlConfig.products first
    const userProducts: { value: string; label: string; isDomestic: boolean; isReturn: boolean; billingNumber?: string }[] = []
    const seenValues = new Set<string>()

    if (dhlConfig?.products && dhlConfig.products.length > 0) {
      for (const p of dhlConfig.products) {
        if (!p.productCode || (!p.billingNumber?.trim() && !dhlConfig.accountNumber)) continue
        const code = p.productCode === 'V06PAK' ? 'V53WPAK' : p.productCode
        const isReturn = code === 'V07PAK' || (p.billingNumber?.replace(/\s/g, '').slice(10, 12) === '07' && !code.includes('PAK'))
        const isDom = DOMESTIC_DHL_PRODUCT_CODES.includes(code)
        const customName = p.name?.trim()
        const defaultLabel = ALL_DHL_PRODUCTS.find(ap => ap.value === code)?.label || code
        const label = customName && customName !== defaultLabel ? `${customName} (${defaultLabel})` : (customName || defaultLabel)

        userProducts.push({
          value: code,
          label,
          isDomestic: isDom,
          isReturn,
          billingNumber: p.billingNumber,
        })
        seenValues.add(code)
      }
    }

    // Add any configured products from zones not in userProducts
    for (const cp of configuredDhlProducts) {
      if (!seenValues.has(cp.value) && cp.value !== 'V07PAK') {
        userProducts.push({
          value: cp.value,
          label: cp.label,
          isDomestic: DOMESTIC_DHL_PRODUCT_CODES.includes(cp.value),
          isReturn: false,
        })
        seenValues.add(cp.value)
      }
    }

    // Separate into available outbound products vs incompatible/export products
    const available = userProducts.filter(p => !p.isReturn && (isDomestic ? p.isDomestic : !p.isDomestic))
    const incompatible = userProducts.filter(p => !p.isReturn && (isDomestic ? !p.isDomestic : p.isDomestic))
    const returnProducts = userProducts.filter(p => p.isReturn)

    // If available is empty, fallback to ALL_DHL_PRODUCTS filtered by domestic/international
    if (available.length === 0) {
      const fallback = ALL_DHL_PRODUCTS
        .filter(p => isDomestic ? DOMESTIC_DHL_PRODUCT_CODES.includes(p.value) : !DOMESTIC_DHL_PRODUCT_CODES.includes(p.value))
        .map(p => ({ ...p, isDomestic, isReturn: false }))
      return { available: fallback, incompatible, returnProducts, isDomestic, totalConfigured: userProducts.length }
    }

    return { available, incompatible, returnProducts, isDomestic, totalConfigured: userProducts.length }
  }, [dhlConfig, configuredDhlProducts])

  const [isPending, startTransition] = useTransition()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const [isGenerating, setIsGenerating] = useState(false)
  const [isDeletingBulk, setIsDeletingBulk] = useState(false)
  const [isDhlGenerating, setIsDhlGenerating] = useState(false)
  const [isGeneratingInvoices, setIsGeneratingInvoices] = useState(false)
  const [isUpdatingStatus, setIsUpdatingStatus] = useState<string | null>(null)
  const [loadingInvoiceId, setLoadingInvoiceId] = useState<string | null>(null)
  const [showHermesModal, setShowHermesModal] = useState(false)
  const [hermesSelections, setHermesSelections] = useState<Record<string, string>>({})
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null)
  
  const [showDhlModal, setShowDhlModal] = useState(false)
  const [dhlSelections, setDhlSelections] = useState<Record<string, DhlOrderSelection>>({})
  const [isGeneratingReturnLabelId, setIsGeneratingReturnLabelId] = useState<string | null>(null)
  const [dhlReturnLabelModalOrder, setDhlReturnLabelModalOrder] = useState<OrderWithItems | null>(null)

  const [isDpdGenerating, setIsDpdGenerating] = useState(false)
  const [showDpdModal, setShowDpdModal] = useState(false)
  const [dpdSelections, setDpdSelections] = useState<Record<string, { weight: number }>>({})

  const [deleteModalConfig, setDeleteModalConfig] = useState<{ show: boolean, isBulk: boolean, orderId?: string }>({ show: false, isBulk: false })
  const [archiveModalConfig, setArchiveModalConfig] = useState<{ show: boolean, isBulk: boolean, orderId?: string }>({ show: false, isBulk: false })
  const [unarchiveModalConfig, setUnarchiveModalConfig] = useState<{ show: boolean, isBulk: boolean, orderId?: string }>({ show: false, isBulk: false })
  const [isArchiving, setIsArchiving] = useState(false)
  const [isUnarchiving, setIsUnarchiving] = useState(false)
  const [refundModalConfig, setRefundModalConfig] = useState<{ show: boolean, orderId?: string }>({ show: false })
  const [isRefunding, setIsRefunding] = useState(false)

  const [refundOrder, setRefundOrder] = useState<any>(null)
  const [refundItemsInput, setRefundItemsInput] = useState<{ sku: string; title: string; orderQty: number; returnedQty: number; refundQty: number; restock: boolean }[]>([])
  const [isRefundingItems, startRefundItemsTransition] = useTransition()

  // Manual shipping states
  const [showManualShipModal, setShowManualShipModal] = useState<any | null>(null)
  const [showOttoRefundModal, setShowOttoRefundModal] = useState<OrderWithItems | null>(null)
  const [showDecathlonRefundModal, setShowDecathlonRefundModal] = useState<OrderWithItems | null>(null)
  const [splitOrderModal, setSplitOrderModal] = useState<OrderWithItems | null>(null)
  const [cancelOrderModal, setCancelOrderModal] = useState<OrderWithItems | null>(null)
  const [reissueInvoiceModal, setReissueInvoiceModal] = useState<OrderWithItems | null>(null)
  const [manualTrackingNumber, setManualTrackingNumber] = useState('')
  const [manualReturnTrackingNumber, setManualReturnTrackingNumber] = useState('')
  const [manualCarrier, setManualCarrier] = useState('DHL')
  const [customCarrier, setCustomCarrier] = useState('')
  const [manualConfirmMarketplace, setManualConfirmMarketplace] = useState(true)
  const [isManualShipping, setIsManualShipping] = useState(false)
  const [markingConfirmedOrderId, setMarkingConfirmedOrderId] = useState<string | null>(null)
  const [isBulkMarkingConfirmed, setIsBulkMarkingConfirmed] = useState(false)

  // Later shipment modal states
  const [laterShipmentModalConfig, setLaterShipmentModalConfig] = useState<{
    show: boolean
    isBulk: boolean
    orderId?: string
    orderNumber?: string
    customerName?: string
    initialDate?: string | null
  }>({ show: false, isBulk: false })
  const [laterShipmentDateInput, setLaterShipmentDateInput] = useState('')
  const [isSavingLaterShipment, setIsSavingLaterShipment] = useState(false)

  // Dropdown actions states & helpers
  const [openMenuOrderId, setOpenMenuOrderId] = useState<string | null>(null)
  const [menuPosition, setMenuPosition] = useState<{ top?: number; bottom?: number; left: number; maxHeight?: number } | null>(null)

  // Build and sort marketplace categories
  const groupedMarketplaces = (() => {
    const direct: { value: string; label: string }[] = []
    const decathlon: { value: string; label: string }[] = []
    const secretSales: { value: string; label: string }[] = []
    const other: { value: string; label: string }[] = []

    // 1. Core / direct integrations
    if (hasOttoIntegration) direct.push({ value: 'otto', label: 'Otto' })
    if (hasAboutYouIntegration) direct.push({ value: 'aboutyou', label: 'About You' })
    if (hasShopifyIntegration) direct.push({ value: 'shopify', label: 'Shopify' })
    if (hasKauflandIntegration) direct.push({ value: 'kaufland', label: 'Kaufland' })
    if (hasEbayIntegration) direct.push({ value: 'ebay', label: 'eBay' })
    if (hasAmazonIntegration) direct.push({ value: 'amazon', label: 'Amazon' })
    if (hasEtsyIntegration) direct.push({ value: 'etsy', label: 'Etsy' })
    if (hasGalaxusIntegration) direct.push({ value: 'galaxus', label: 'Galaxus (DE)' })

    // 2. Decathlon (dynamic based on displayed names)
    const decathlonDisplayNames = new Set<string>()
    if (hasDecathlonIntegration) decathlonDisplayNames.add('Decathlon DE')

    // 3. Custom integrations
    customMiraklIntegrations.forEach((integration) => {
      const name = (integration.metadata as any)?.customName || 'Unbenannter Mirakl Marktplatz'
      const lowerName = name.toLowerCase()
      const value = lowerName
      const label = name

      if (lowerName.startsWith('decathlon')) {
        decathlonDisplayNames.add(name)
      } else if (lowerName.startsWith('secret sales')) {
        secretSales.push({ value, label })
      } else {
        other.push({ value, label })
      }
    })

    // 4. Loom (Secret Sales Group) integrations
    loomIntegrations.forEach((integration) => {
      secretSales.push({
        value: getLoomOrderMarketplaceKey(integration),
        label: formatLoomDisplayName(integration),
      })
    })

    // Extract from globally available combinations if passed (fixes pagination issue)
    if (allUniqueMarketplaceCountries && allUniqueMarketplaceCountries.length > 0) {
      allUniqueMarketplaceCountries.forEach(row => {
        const displayName = formatMarketplaceName(row.marketplace, row.country)
        if (displayName.toLowerCase().startsWith('decathlon')) {
          decathlonDisplayNames.add(displayName)
        }
      })
    } else {
      orders.forEach(o => {
        const displayName = formatMarketplaceName(o.marketplace, o.shippingCountry)
        if (displayName.toLowerCase().startsWith('decathlon')) {
          decathlonDisplayNames.add(displayName)
        }
      })
    }

    const sortedDecathlon = Array.from(decathlonDisplayNames).sort()
    sortedDecathlon.forEach(name => {
      decathlon.push({ value: `display_${name.toLowerCase()}`, label: name })
    })

    // Sort alphabetically by label
    const sortFn = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label, 'de')
    direct.sort(sortFn)
    decathlon.sort(sortFn)
    secretSales.sort(sortFn)
    other.sort(sortFn)

    return { direct, decathlon, secretSales, other }
  })()

  useEffect(() => {
    const handleClose = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (!target.closest('#progress-dropdown-container')) {
        setIsProgressDropdownOpen(false)
      }
      if (!target.closest('.order-row-menu-btn') && !target.closest('.order-row-menu-dropdown')) {
        setOpenMenuOrderId(null)
        setMenuPosition(null)
      }
    }
    window.addEventListener('click', handleClose)
    return () => window.removeEventListener('click', handleClose)
  }, [])

  useEffect(() => {
    const handleScrollOrResize = (e: Event) => {
      const target = e.target as HTMLElement | null
      // Do not close menu if the scroll event occurred inside the menu itself
      if (e.type === 'scroll' && target?.closest?.('.order-row-menu-dropdown')) {
        return
      }
      setOpenMenuOrderId(null)
      setMenuPosition(null)
    }
    window.addEventListener('scroll', handleScrollOrResize, { passive: true, capture: true })
    window.addEventListener('resize', handleScrollOrResize)
    return () => {
      window.removeEventListener('scroll', handleScrollOrResize, { capture: true })
      window.removeEventListener('resize', handleScrollOrResize)
    }
  }, [])

  const toggleMenu = (orderId: string, buttonElement: HTMLButtonElement) => {
    if (openMenuOrderId === orderId) {
      setOpenMenuOrderId(null)
      setMenuPosition(null)
    } else {
      const rect = buttonElement.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom - 12
      const spaceAbove = rect.top - 12
      const estimatedMenuHeight = 560
      const left = Math.max(12, Math.min(window.innerWidth - 300, rect.right - 288))

      // Prefer opening in the direction with more space if it doesn't fit downwards
      if (spaceBelow < estimatedMenuHeight && spaceAbove > spaceBelow) {
        setMenuPosition({
          bottom: Math.max(12, window.innerHeight - rect.top + 6),
          left,
          maxHeight: Math.max(160, spaceAbove - 6),
        })
      } else {
        setMenuPosition({
          top: Math.max(12, rect.bottom + 6),
          left,
          maxHeight: Math.max(160, spaceBelow - 6),
        })
      }
      setOpenMenuOrderId(orderId)
    }
  }

  const handleSingleOrderHermes = (order: OrderWithItems) => {
    setHermesSelections({ [order.id]: hermesDefaultParcelClass })
    setSelectedIds(new Set([order.id]))
    setShowHermesModal(true)
  }

  const getInitialWithReturnLabel = (order: OrderWithItems, productCode: string) => {
    const matchingProduct = dhlConfig?.products?.find(p => p.productCode === productCode)
    if (matchingProduct?.returnType && matchingProduct.returnType !== '' && matchingProduct.returnType !== 'none') {
      return true
    }
    const platformReturn = dhlConfig?.platformReturns?.[order.marketplace]
    if (platformReturn === 'enclosed_with_label') {
      return true
    }
    return false
  }

  const getInitialPostalDeliveryDutyPaid = (order: OrderWithItems, productCode: string) => {
    if (!isNonEuShippingCountry(order.shippingCountry)) return false
    if (dhlConfig?.defaultPostalDeliveryDutyPaid) return true
    const matchingProduct = dhlConfig?.products?.find(p => p.productCode === productCode)
    return productHasPddpService(matchingProduct?.additionalServices)
  }

  const buildInitialCustomsItemsForOrder = (order: OrderWithItems): DhlCustomsItemInput[] => {
    const allItems = order.items || []
    const physicalItems = allItems.filter(item => {
      const upperSku = (item.sku || '').trim().toUpperCase()
      return upperSku !== 'SHIPPING' && upperSku !== 'DISCOUNT'
    })
    const targetItems = physicalItems.length > 0 ? physicalItems : allItems
    const storedOverrides = resolveOrderCustomsOverrides(order.rawPayload)

    if (targetItems.length === 0) {
      const stored = storedOverrides[0]
      return [
        {
          title: 'Warenposition',
          quantity: 1,
          hsCode: stored?.hsCode || '',
          countryOfOrigin: stored?.countryOfOrigin || 'DE',
          hasMatchedProduct: false,
        },
      ]
    }

    return targetItems.map((item, idx) => {
      const skuKey = (item.sku || '').trim().toLowerCase()
      const matchedProduct = skuKey ? productCustomsBySku[skuKey] : undefined
      const stored =
        storedOverrides.find(c => c.orderItemId && c.orderItemId === item.id) ||
        (skuKey ? storedOverrides.find(c => (c.sku || '').trim().toLowerCase() === skuKey) : undefined) ||
        storedOverrides[idx]

      return {
        orderItemId: item.id,
        sku: item.sku ?? null,
        title: item.title || item.sku || `Position ${idx + 1}`,
        quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
        hsCode: stored?.hsCode || matchedProduct?.hsCode || '',
        countryOfOrigin: (stored?.countryOfOrigin || matchedProduct?.countryOfOrigin || 'DE').toUpperCase(),
        hasMatchedProduct: Boolean(matchedProduct),
      }
    })
  }

  const handleSingleOrderDhl = (order: OrderWithItems) => {
    const productCode = getDefaultDhlProductCode(order.shippingCountry, dhlConfig)
    let weight = 1
    if (order.totalWeight && Number(order.totalWeight) > 0) {
      weight = Number(order.totalWeight)
    } else if (dhlConfig) {
      if (productCode === 'V62WP') {
        weight = dhlConfig.defaultWeightWarenpost ?? 0.2
      } else if (productCode === 'V66WPI') {
        weight = dhlConfig.defaultWeightWarenpostInternational ?? 0.2
      } else if (productCode === 'V62KP') {
        weight = dhlConfig.defaultWeightKleinpaket ?? 0.5
      } else {
        weight = dhlConfig.defaultWeight ?? 1
      }
    }
    const withReturnLabel = getInitialWithReturnLabel(order, productCode)
    const postalDeliveryDutyPaid = getInitialPostalDeliveryDutyPaid(order, productCode)
    const shippingState = resolveShippingState(order)
    const customsItems = buildInitialCustomsItemsForOrder(order)
    setDhlSelections({
      [order.id]: {
        productCode,
        weight,
        withReturnLabel,
        postalDeliveryDutyPaid,
        shippingState,
        customsItems,
        saveCustomsToProducts: true,
      },
    })
    setSelectedIds(new Set([order.id]))
    setShowDhlModal(true)
  }

  const handleSingleOrderDpd = (order: OrderWithItems) => {
    const defaultW = order.totalWeight && Number(order.totalWeight) > 0
      ? Number(order.totalWeight)
      : (dpdConfig?.defaultWeight ?? 1.0)
    setDpdSelections({ [order.id]: { weight: defaultW } })
    setSelectedIds(new Set([order.id]))
    setShowDpdModal(true)
  }

  const handleSingleOrderInvoice = async (orderId: string) => {
    setIsGeneratingInvoices(true)
    try {
      const result = await generateOrDownloadInvoicesBulkAction([orderId])
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(result.message, 'success')
      }
    } catch (e) {
      showToast('Fehler beim Erstellen der Rechnung.', 'error')
    } finally {
      setIsGeneratingInvoices(false)
    }
  }

  const handleManualShipSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!showManualShipModal) return

    setIsManualShipping(true)
    try {
      const carrierValue = manualCarrier === 'Sonstige' ? customCarrier : manualCarrier
      const result = await markOrderAsShippedManuallyAction(
        showManualShipModal.id,
        manualTrackingNumber || undefined,
        carrierValue || undefined,
        manualConfirmMarketplace,
        manualReturnTrackingNumber || undefined
      )

      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(result.message, result.warning ? 'error' : 'success')
        setShowManualShipModal(null)
        setManualTrackingNumber('')
        setManualReturnTrackingNumber('')
        setManualCarrier('DHL')
        setCustomCarrier('')
        setManualConfirmMarketplace(true)
      }
    } catch (err) {
      showToast('Ein Fehler ist beim manuellen Versand aufgetreten.', 'error')
    } finally {
      setIsManualShipping(false)
    }
  }

  const openLaterShipmentModal = (order?: OrderWithItems, isBulk: boolean = false) => {
    if (isBulk) {
      const count = orders.filter(o => selectedIds.has(o.id)).length
      setLaterShipmentModalConfig({
        show: true,
        isBulk: true,
        orderNumber: `${count} Bestellungen`,
        initialDate: '',
      })
      setLaterShipmentDateInput('')
    } else if (order) {
      const rawDate = (order as any).scheduledShipmentDate
      let formattedDefault = ''
      if (rawDate) {
        try {
          const d = new Date(rawDate)
          if (!isNaN(d.getTime())) {
            formattedDefault = d.toISOString().split('T')[0]
          }
        } catch (e) {}
      }
      setLaterShipmentModalConfig({
        show: true,
        isBulk: false,
        orderId: order.id,
        orderNumber: getOrderNumber(order),
        customerName: formatCustomerName(order.buyerName || (order as any).buyer?.name || ''),
        initialDate: formattedDefault,
      })
      setLaterShipmentDateInput(formattedDefault)
    }
  }

  const handleSaveLaterShipment = async (clearDate: boolean = false) => {
    setIsSavingLaterShipment(true)
    try {
      const targetDate = clearDate ? null : (laterShipmentDateInput ? laterShipmentDateInput : null)

      if (laterShipmentModalConfig.isBulk) {
        const orderIds = orders.filter(o => selectedIds.has(o.id)).map(o => o.id)
        const res = await bulkScheduleLaterShipmentAction(orderIds, targetDate)
        if (res.error) {
          showToast(res.error, 'error')
        } else {
          showToast(res.message || 'Bestellungen auf späteren Versand gesetzt.', 'success')
          setLaterShipmentModalConfig({ show: false, isBulk: false })
          setSelectedIds(new Set())
        }
      } else if (laterShipmentModalConfig.orderId) {
        const res = await updateOrderScheduledShipmentDateAction(
          laterShipmentModalConfig.orderId,
          targetDate
        )
        if (res.error) {
          showToast(res.error, 'error')
        } else {
          showToast(res.message || 'Versandtermin erfolgreich gespeichert.', 'success')
          setLaterShipmentModalConfig({ show: false, isBulk: false })
        }
      }
    } catch (err) {
      showToast('Fehler beim Speichern des Versandtermins.', 'error')
    } finally {
      setIsSavingLaterShipment(false)
    }
  }

  const setDatePreset = (daysFromNow: number) => {
    const d = new Date()
    d.setDate(d.getDate() + daysFromNow)
    const yyyy = d.getFullYear()
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    setLaterShipmentDateInput(`${yyyy}-${mm}-${dd}`)
  }
  
  // Address editing states
  const [editingAddressId, setEditingAddressId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editCompany, setEditCompany] = useState('')
  const [editAddressAddition, setEditAddressAddition] = useState('')
  const [editStreet, setEditStreet] = useState('')
  const [editZip, setEditZip] = useState('')
  const [editCity, setEditCity] = useState('')
  const [editState, setEditState] = useState('')
  const [editCountry, setEditCountry] = useState('')
  const [editEmail, setEditEmail] = useState('')
  const [editPhone, setEditPhone] = useState('')
  const [isUpdatingAddress, setIsUpdatingAddress] = useState(false)

  // Billing Address editing states
  const [editingBillingAddressId, setEditingBillingAddressId] = useState<string | null>(null)
  const [editBillingName, setEditBillingName] = useState('')
  const [editBillingCompany, setEditBillingCompany] = useState('')
  const [editBillingAddressAddition, setEditBillingAddressAddition] = useState('')
  const [editBillingStreet, setEditBillingStreet] = useState('')
  const [editBillingZip, setEditBillingZip] = useState('')
  const [editBillingCity, setEditBillingCity] = useState('')
  const [editBillingCountry, setEditBillingCountry] = useState('')
  const [editBillingEmail, setEditBillingEmail] = useState('')
  const [editBillingPhone, setEditBillingPhone] = useState('')
  const [isUpdatingBillingAddress, setIsUpdatingBillingAddress] = useState(false)

  const [editNotes, setEditNotes] = useState<Record<string, string>>({})
  const handleNoteBlur = async (orderId: string) => {
    const note = editNotes[orderId] ?? ''
    const result = await updateOrderNotesAction(orderId, note)
    if (result.success) {
      setToast({ message: 'Notiz gespeichert', type: 'success' })
    } else {
      setToast({ message: result.error || 'Fehler beim Speichern der Notiz', type: 'error' })
    }
  }

  // Effect to initialize editNotes when orders expand or load
  useEffect(() => {
    const initialNotes: Record<string, string> = {}
    orders.forEach(o => {
      if (o.notes) initialNotes[o.id] = o.notes
    })
    setEditNotes(prev => ({ ...initialNotes, ...prev }))
  }, [orders])

  const startEditingBillingAddress = (order: OrderWithItems) => {
    const addr = getBillingAddress(order)
    setEditingBillingAddressId(order.id)
    setEditBillingName(addr?.name || order.buyerName || order.shippingName || '')
    setEditBillingCompany(addr?.company || '')
    setEditBillingAddressAddition(addr?.addressAddition || '')
    setEditBillingStreet(addr?.street || '')
    setEditBillingZip(addr?.zip || '')
    setEditBillingCity(addr?.city || '')
    setEditBillingCountry(addr?.country || 'DE')
    setEditBillingEmail(addr?.email || order.buyerEmail || '')
    setEditBillingPhone(addr?.phone || '')
  }

  const handleSaveBillingAddress = async (orderId: string) => {
    setIsUpdatingBillingAddress(true)
    try {
      const result = await updateOrderBillingAddressAction(orderId, {
        buyerName: editBillingName,
        company: editBillingCompany,
        addressAddition: editBillingAddressAddition,
        street: editBillingStreet,
        zip: editBillingZip,
        city: editBillingCity,
        country: editBillingCountry,
        buyerEmail: editBillingEmail,
        phone: editBillingPhone,
      })
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(result.message, 'success')
        setEditingBillingAddressId(null)
      }
    } catch (e) {
      showToast('Fehler beim Aktualisieren der Rechnungsadresse.', 'error')
    } finally {
      setIsUpdatingBillingAddress(false)
    }
  }
  
  const showToast = (message: string | undefined | null, type: 'success' | 'error' | 'info' = 'info') => {
    if (!message) return
    setToast({ message, type })
    // Only auto-dismiss success and info toasts. Error toasts must be explicitly closed by the user.
    if (type !== 'error') {
      setTimeout(() => {
        setToast(current => current?.message === message ? null : current)
      }, 5000)
    }
  }

  const startEditingAddress = (order: OrderWithItems) => {
    setEditingAddressId(order.id)
    setEditName(order.shippingName || '')
    setEditCompany((order as any).shippingCompany || '')
    setEditAddressAddition((order as any).shippingAddressAddition || '')
    setEditStreet(order.shippingStreet || '')
    setEditZip(order.shippingZip || '')
    setEditCity(order.shippingCity || '')
    setEditState(resolveShippingState(order))
    setEditCountry(order.shippingCountry || 'DE')
    setEditEmail(order.buyerEmail || '')
    setEditPhone((order as any).shippingPhone || (order as any).buyerPhone || '')
  }

  const handleSaveAddress = async (orderId: string) => {
    setIsUpdatingAddress(true)
    try {
      const result = await updateOrderAddressAction(orderId, {
        shippingName: editName,
        shippingCompany: editCompany,
        shippingAddressAddition: editAddressAddition,
        shippingStreet: editStreet,
        shippingZip: editZip,
        shippingCity: editCity,
        shippingState: editState,
        shippingCountry: editCountry,
        buyerEmail: editEmail,
        buyerPhone: editPhone,
      })
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(result.message, 'success')
        setEditingAddressId(null)
        setDhlSelections(prev => {
          const current = prev[orderId]
          if (!current) return prev
          const newProductCode = getDefaultDhlProductCode(editCountry, dhlConfig)
          const matchingProduct = dhlConfig?.products?.find(p => p.productCode === newProductCode)
          const postalDeliveryDutyPaid = isNonEuShippingCountry(editCountry)
            ? Boolean(dhlConfig?.defaultPostalDeliveryDutyPaid || productHasPddpService(matchingProduct?.additionalServices))
            : false
          return {
            ...prev,
            [orderId]: {
              ...current,
              productCode: newProductCode,
              postalDeliveryDutyPaid,
              shippingState: editState.trim(),
            },
          }
        })
      }
    } catch (e) {
      showToast('Fehler beim Aktualisieren der Lieferadresse.', 'error')
    } finally {
      setIsUpdatingAddress(false)
    }
  }
  
  // Applied Filters (The actual state used for filtering)
  /*
    search: '',
    marketplace: 'all',
    status: 'all',
    country: 'all',
    fromDate: '',
    toDate: '',
    invoiceFilter: 'all',
    dateType: 'purchase',
    progress: {
      ordered: 'all',
      paid: 'all',
      shipped: 'all',
      invoice: 'all',
      label: 'all'
    } as Record<string, 'all' | 'yes' | 'no'>,
    shippingStatus: 'all',
  }) */

  const setActiveFilters = (val: any | ((prev: any) => any)) => {}
  const setCurrentPage = (val: number | ((prev: number) => number)) => {
    const next = typeof val === "function" ? val(currentPage) : val;
    pushParams({ page: String(next) });
  }
  const setPageSize = (val: number) => {
    pushParams({ pageSize: String(val), page: "1" });
  }

  const router = useRouter()
  const pathname = usePathname()
  // Draft Filters (The state while typing/selecting)
  const [draftSearch, setDraftSearch] = useState(urlParams.search || '')
  const [draftSearchField, setDraftSearchField] = useState(urlParams.searchField || 'all')

  useEffect(() => {
    const timer = setTimeout(() => {
      if (draftSearch !== (urlParams.search || '')) {
        pushParams({ search: draftSearch, page: "1" })
      }
    }, 400)
    return () => clearTimeout(timer)
  }, [draftSearch, urlParams.search])

  const [draftMarketplace, setDraftMarketplace] = useState(urlParams.marketplace || 'all')
  const [draftStatus, setDraftStatus] = useState(urlParams.status || 'all')
  const isArchivedView = urlParams.status === 'archived'
  const [draftShippingStatus, setDraftShippingStatus] = useState(urlParams.shippingStatus || 'all')
  const [draftCountry, setDraftCountry] = useState(urlParams.country || 'all')
  const [draftFromDate, setDraftFromDate] = useState(urlParams.fromDate || '')
  const [draftToDate, setDraftToDate] = useState(urlParams.toDate || '')
  const [draftInvoiceFilter, setDraftInvoiceFilter] = useState(urlParams.invoiceFilter || 'all')
  const [draftDateType, setDraftDateType] = useState(urlParams.dateType || 'purchase')
  const [draftProgress, setDraftProgress] = useState<Record<string, 'all' | 'yes' | 'no'>>({
    ordered: urlParams.ordered || 'all',
    paid: urlParams.paid || 'all',
    shipped: urlParams.shipped || 'all',
    invoice: urlParams.invoice || 'all',
    label: urlParams.label || 'all'
  })
  const [isProgressDropdownOpen, setIsProgressDropdownOpen] = useState(false)
  const [isSearchFocused, setIsSearchFocused] = useState(false)

  const prevUrlParamsRef = useRef(urlParams)
  useEffect(() => {
    // Only sync if urlParams actually changed (e.g. after a navigation)
    if (prevUrlParamsRef.current !== urlParams) {
      setSelectedIds(new Set())

      if (urlParams.marketplace !== draftMarketplace) {
        setDraftMarketplace(urlParams.marketplace || 'all')
      }
      if (urlParams.status !== draftStatus) {
        setDraftStatus(urlParams.status || 'all')
      }
      if (urlParams.shippingStatus !== draftShippingStatus) {
        setDraftShippingStatus(urlParams.shippingStatus || 'all')
      }
      if (urlParams.country !== draftCountry) {
        setDraftCountry(urlParams.country || 'all')
      }
      if (urlParams.fromDate !== draftFromDate) {
        setDraftFromDate(urlParams.fromDate || '')
      }
      if (urlParams.toDate !== draftToDate) {
        setDraftToDate(urlParams.toDate || '')
      }
      if (urlParams.invoiceFilter !== draftInvoiceFilter) {
        setDraftInvoiceFilter(urlParams.invoiceFilter || 'all')
      }
      if (urlParams.dateType !== draftDateType) {
        setDraftDateType(urlParams.dateType || 'purchase')
      }

      const nextProgress = {
        ordered: urlParams.ordered || 'all',
        paid: urlParams.paid || 'all',
        shipped: urlParams.shipped || 'all',
        invoice: urlParams.invoice || 'all',
        label: urlParams.label || 'all'
      }
      if (JSON.stringify(nextProgress) !== JSON.stringify(draftProgress)) {
        setDraftProgress(nextProgress)
      }

      // For search: Sync if not focused, OR if search is completely cleared from the URL (e.g. clicking a status link)
      if (urlParams.search !== draftSearch) {
        if (!isSearchFocused || !urlParams.search) {
          setDraftSearch(urlParams.search || '')
        }
      }
      
      prevUrlParamsRef.current = urlParams
    }
  }, [urlParams, draftMarketplace, draftStatus, draftShippingStatus, draftCountry, draftFromDate, draftToDate, draftInvoiceFilter, draftDateType, draftProgress, draftSearch, isSearchFocused])

  const searchSuggestions = useMemo<SearchSuggestion[]>(() => {
    const q = draftSearch.trim().toLowerCase()
    if (q.length < 4) return []

    const suggestions: SearchSuggestion[] = []
    const seen = new Set<string>()

    const addSuggestion = (label: string, value: string, detail: string) => {
      const cleanValue = value.trim()
      if (!cleanValue || !cleanValue.toLowerCase().includes(q)) return
      const key = `${label}:${cleanValue.toLowerCase()}`
      if (seen.has(key)) return
      seen.add(key)
      suggestions.push({ label, value: cleanValue, detail })
    }

    for (const order of orders) {
      addSuggestion(process.env.NEXT_PUBLIC_APP_VARIANT === 'craft' ? 'Auftragsnummer' : 'Bestellnummer', getOrderNumber(order), getOrderBuyerName(order) || formatMarketplaceName(order.marketplace, order.shippingCountry))
      addSuggestion('Kunde', getOrderBuyerName(order), getOrderNumber(order))
      addSuggestion('Sendungsnummer', order.trackingNumber || '', getOrderNumber(order))
      if (suggestions.length >= 6) break
    }

    return suggestions.slice(0, 6)
  }, [draftSearch, orders])

  // Pagination
  
  

  // Sorting
  const sortField = urlParams.sortField || null
  const sortDirection = urlParams.sortDirection || null

  const handleSort = (field: string) => {
    if (sortField === field) {
      if (sortDirection === 'asc') {
        pushParams({ sortDirection: 'desc' })
      } else if (sortDirection === 'desc') {
        pushParams({ sortField: undefined, sortDirection: undefined })
      }
    } else {
      pushParams({ sortField: field, sortDirection: 'asc' })
    }
  }

  const pushParams = (updates: Record<string, string|undefined>) => {
    const params = new URLSearchParams()
    if (draftSearch) params.set('search', draftSearch)
    if (draftSearchField !== 'all') params.set('searchField', draftSearchField)
    if (draftMarketplace !== 'all') params.set('marketplace', draftMarketplace)
    if (draftStatus !== 'all') params.set('status', draftStatus)
    if (draftShippingStatus !== 'all') params.set('shippingStatus', draftShippingStatus)
    if (draftCountry !== 'all') params.set('country', draftCountry)
    if (draftFromDate) params.set('fromDate', draftFromDate)
    if (draftToDate) params.set('toDate', draftToDate)
    if (draftDateType !== 'purchase') params.set('dateType', draftDateType)
    if (draftInvoiceFilter !== 'all') params.set('invoiceFilter', draftInvoiceFilter)
    
    if (draftProgress.ordered !== 'all') params.set('ordered', draftProgress.ordered)
    if (draftProgress.paid !== 'all') params.set('paid', draftProgress.paid)
    if (draftProgress.shipped !== 'all') params.set('shipped', draftProgress.shipped)
    if (draftProgress.invoice !== 'all') params.set('invoice', draftProgress.invoice)
    if (draftProgress.label !== 'all') params.set('label', draftProgress.label)

    if (sortField) params.set('sortField', sortField)
    if (sortDirection) params.set('sortDirection', sortDirection)
    if (pageSize !== 25) params.set('pageSize', String(pageSize))

    Object.entries(updates).forEach(([k, v]) => {
      if (v === undefined || v === null) params.delete(k)
      else params.set(k, v)
    })
    
    setSelectedIds(new Set())

    startTransition(() => {
      router.push(`${pathname}?${params.toString()}`)
    })
  }

  const handleApplyFilters = () => {
    setSelectedIds(new Set())
    pushParams({ page: '1' })
  }

  const handleResetFilters = () => {
    setSelectedIds(new Set())
    setDraftSearch('')
    setDraftMarketplace('all')
    setDraftStatus('all')
    setDraftShippingStatus('all')
    setDraftCountry('all')
    setDraftFromDate('')
    setDraftToDate('')
    setDraftInvoiceFilter('all')
    setDraftDateType('purchase')
    setDraftProgress({
      ordered: 'all',
      paid: 'all',
      shipped: 'all',
      invoice: 'all',
      label: 'all'
    })
    startTransition(() => {
      router.push(pathname)
    })
  }

  const handleClearSearch = () => {
    setSelectedIds(new Set())
    setDraftSearch('')
    pushParams({ search: undefined, page: '1' })
  }

  const handleSelectSearchSuggestion = (value: string) => {
    setSelectedIds(new Set())
    setDraftSearch(value)
    setIsSearchFocused(false)
    document.getElementById('search')?.blur()
    pushParams({ search: value, page: '1' })
  }

  const handleStatusUpdate = async (orderId: string, newStatus: string) => {
    setIsUpdatingStatus(orderId)
    try {
      const result = await updateOrderStatusAction(orderId, newStatus)
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast('Status erfolgreich aktualisiert.', 'success')
      }
    } catch (e) {
      showToast('Fehler beim Aktualisieren des Status.', 'error')
    } finally {
      setIsUpdatingStatus(null)
    }
  }

  const handleOpenRefundItems = (order: any) => {
    const refundableOrderItems = (order.items || []).filter(
      (oi: any) => (oi.sku || '').toUpperCase().trim() !== 'DISCOUNT'
    )
    const stats = calculateOrderRefundStats(refundableOrderItems, order.returns)
    const allocated = allocateRefundsToOrderItems(refundableOrderItems, stats.refundedBySku)

    const inputs = allocated.map((orderItem: any) => {
      const isShipping = (orderItem.sku || '').toUpperCase().trim() === 'SHIPPING'
      const orderQty = Number(orderItem.quantity) || 1
      return {
        sku: orderItem.sku || 'N/A',
        title: orderItem.title,
        orderQty,
        returnedQty: isShipping ? 0 : orderItem.allocatedRefund,
        refundQty: isShipping ? 0 : orderItem.remainingQtyToRefund,
        restock: !isShipping
      }
    })
    
    setRefundItemsInput(inputs)
    setRefundOrder(order)
  }
  
  const handleRefundQtyChange = (index: number, val: number) => {
    const next = [...refundItemsInput]
    next[index].refundQty = Math.max(0, Math.min(next[index].orderQty - next[index].returnedQty, val))
    setRefundItemsInput(next)
  }
  
  const handleRestockToggle = (index: number, val: boolean) => {
    const next = [...refundItemsInput]
    next[index].restock = val
    setRefundItemsInput(next)
  }
  
  const handleRefundAllToggle = (refundAll: boolean) => {
    const next = refundItemsInput.map(item => ({
      ...item,
      refundQty: refundAll ? Math.max(0, item.orderQty - item.returnedQty) : 0
    }))
    setRefundItemsInput(next)
  }
  
  const handleExecutePartialRefund = async () => {
    if (!refundOrder) return
    const activeItems = refundItemsInput.filter(item => item.refundQty > 0)
    if (activeItems.length === 0) {
      showToast('Bitte wähle mindestens einen Artikel mit einer Menge größer als 0 aus.', 'error')
      return
    }

    // Aggregate by SKU in case multiple line items share the same SKU
    const aggregatedPayload: { sku: string; quantity: number; restock?: boolean }[] = []
    const map = new Map<string, { sku: string; quantity: number; restock?: boolean }>()
    for (const item of activeItems) {
      const existing = map.get(item.sku)
      if (existing) {
        existing.quantity += item.refundQty
        if (item.restock === false) existing.restock = false
      } else {
        const entry = { sku: item.sku, quantity: item.refundQty, restock: item.restock }
        map.set(item.sku, entry)
        aggregatedPayload.push(entry)
      }
    }

    startRefundItemsTransition(async () => {
      try {
        const res = await refundOrderPartialAction(refundOrder.id, aggregatedPayload)
        if ('success' in res && res.success && 'creditNoteNumber' in res) {
          showToast(`Erstattung erfolgreich veranlasst (Gutschrift: ${res.creditNoteNumber}).`, 'success')
          setRefundOrder(null)
        } else if ('error' in res && res.error) {
          showToast(res.error || 'Fehler bei der Rückerstattung.', 'error')
        } else {
          showToast('Ein unbekannter Fehler ist aufgetreten.', 'error')
        }
      } catch (err: any) {
        showToast(err.message || 'Fehler bei der Rückerstattung.', 'error')
      }
    })
  }

  const handleGenerateInvoicesBulk = async () => {
    if (!dhlConfig) {
      showToast('DHL ist nicht konfiguriert. Bitte richte die DHL-Verbindung unter Integrationen ein.', 'error')
      return
    }

    const filteredOrders = orders.filter(o => selectedIds.has(o.id))
    setIsGeneratingInvoices(true)
    try {
      const result = await generateOrDownloadInvoicesBulkAction(filteredOrders.map(o => o.id))
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(result.message, 'success')
      }
    } catch (e) {
      showToast('Fehler beim Erstellen der Rechnungen.', 'error')
    } finally {
      setIsGeneratingInvoices(false)
    }
  }

  const sortedOrders = orders;
const filteredOrders = orders;
  // Get unique countries for filter, prefer passed allUniqueCountries or fallback to dynamically computed ones
  const uniqueCountries = allUniqueCountries.length > 0 ? allUniqueCountries : Array.from(new Set(orders.map(o => {
    const raw = (o.shippingCountry || '').toUpperCase()
    const iso3to2: Record<string, string> = {
      DEU: 'DE', AUT: 'AT', CHE: 'CH', FRA: 'FR', NLD: 'NL',
      BEL: 'BE', POL: 'PL', CZE: 'CZ', SVK: 'SK', LUX: 'LU',
      ITA: 'IT', ESP: 'ES', GBR: 'GB', USA: 'US', CHN: 'CN',
    }
    return raw.length === 3 ? (iso3to2[raw] ?? raw.slice(0, 2)) : raw
  }))).filter(Boolean).sort()

  // Pagination Logic
  const totalPages = Math.max(1, Math.ceil(totalOrdersCount / pageSize))
  const paginatedOrders = sortedOrders

  // Reset to page 1 when filters change
  const handleFilterChange = (setter: (val: any) => void, value: any) => {
    setter(value)
    pushParams({ page: '1' })
  }

  const toggleAll = () => {
    const pageIds = paginatedOrders.map(o => o.id)
    const areAllOnPageSelected = paginatedOrders.length > 0 && paginatedOrders.every(o => selectedIds.has(o.id))
    
    if (areAllOnPageSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(pageIds))
    }
  }

  const toggleOne = (id: string) => {
    const next = new Set(selectedIds)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    setSelectedIds(next)
  }

  const toggleExpand = (id: string) => {
    const next = new Set(expandedIds)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    setExpandedIds(next)
  }

  const areAllExpanded = paginatedOrders.length > 0 && paginatedOrders.every(o => expandedIds.has(o.id))

  const toggleExpandAll = () => {
    if (areAllExpanded) {
      setExpandedIds(prev => {
        const next = new Set(prev)
        paginatedOrders.forEach(o => next.delete(o.id))
        return next
      })
    } else {
      setExpandedIds(prev => {
        const next = new Set(prev)
        paginatedOrders.forEach(o => next.add(o.id))
        return next
      })
    }
  }

  // Helper: open a label — handles http URLs, data URIs, and raw base64 PDFs


  const [isOpeningLabel, setIsOpeningLabel] = useState(false)

  const openLabel = async (orderId: string, type: 'labelUrl' | 'returnLabelUrl') => {
    const newTab = window.open('about:blank', '_blank')
    try {
      setIsOpeningLabel(true)
      const res = await getOrderLabelsAction(orderId)
      
      if (res.error) {
        showToast(res.error, 'error')
        if (newTab) newTab.close()
        return
      }

      const url = type === 'labelUrl' ? res.labelUrl : res.returnLabelUrl
      if (!url) {
        showToast('Etikett nicht gefunden.', 'error')
        if (newTab) newTab.close()
        return
      }

      let base64: string | null = null

      if (url.startsWith('data:application/pdf;base64,')) {
        // Already a proper data URI
        base64 = url.split(',')[1]
      } else if (!url.startsWith('http')) {
        // Raw base64 string (e.g. from DHL Sandbox returning label.b64)
        base64 = url
      }

      if (base64) {
        try {
          const binary = atob(base64)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
          const blob = new Blob([bytes], { type: 'application/pdf' })
          const blobUrl = URL.createObjectURL(blob)
          if (newTab) {
            newTab.location.href = blobUrl
          } else {
            window.open(blobUrl, '_blank')
          }
        } catch (e) {
          showToast('Das Label konnte nicht geöffnet werden. Bitte versuche es erneut.', 'error')
          console.error('[openLabel] base64 decode error:', e)
          if (newTab) newTab.close()
        }
      } else {
        if (newTab) {
          newTab.location.href = url
        } else {
          window.open(url, '_blank')
        }
      }
    } catch (e) {
      showToast('Ein Fehler ist aufgetreten.', 'error')
      if (newTab) newTab.close()
    } finally {
      setIsOpeningLabel(false)
    }
  }

  const handleOpenInvoice = async (invoiceId: string) => {
    try {
      setLoadingInvoiceId(invoiceId)
      const url = await getInvoiceDownloadUrl(invoiceId)
      window.open(url, '_blank')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fehler beim Laden der Rechnung.', 'error')
    } finally {
      setLoadingInvoiceId(null)
    }
  }

  const getBillingAddress = (order: OrderWithItems) => {
    return resolveBillingAddress(order)
  }

  const handleGenerateLabels = async () => {
    const visibleUnshipped = orders.filter(o => selectedIds.has(o.id) && o.status !== 'shipped')
    if (visibleUnshipped.length === 0) {
      showToast('Keine unversendeten Bestellungen ausgewählt.', 'error')
      return
    }
    
    // Initialize with the configured default parcel class
    const initialSelections: Record<string, string> = {}
    visibleUnshipped.forEach(order => {
      initialSelections[order.id] = hermesDefaultParcelClass
    })
    setHermesSelections(initialSelections)
    setShowHermesModal(true)
  }

  const confirmGenerateHermesLabels = async () => {
    setShowHermesModal(false)
    setIsGenerating(true)
    const newTab = window.open('about:blank', '_blank')
    try {
      const ids = Object.keys(hermesSelections).filter(id => orders.some(o => o.id === id))
      const result = await generateHermesLabelsAction(ids, hermesSelections)
      if (result.error) {
        showToast(result.error, 'error')
        if (newTab) newTab.close()
      } else {
        if (result.warning) {
          showToast(result.warning, 'error')
        } else {
          showToast(result.message, 'success')
        }
        
        if (result.generatedIds && result.generatedIds.length > 0) {
          const url = `/api/orders/bulk/shipping-labels?ids=${ids.join(',')}`
          if (newTab) {
            newTab.location.href = url
          } else {
            window.open(url, '_blank') || (window.location.href = url)
          }
        } else {
          if (newTab) newTab.close()
        }
      }
    } catch (e) {
      showToast('Fehler: ' + (e instanceof Error ? e.message : String(e)), 'error')
      if (newTab) newTab.close()
    } finally {
      setIsGenerating(false)
    }
  }

  const handleGenerateDhlLabels = async () => {
    if (!dhlConfig) {
      showToast('DHL ist nicht konfiguriert. Bitte richte die DHL-Verbindung unter Integrationen ein.', 'error')
      return
    }

    const visibleUnshipped = orders.filter(o => selectedIds.has(o.id) && o.status !== 'shipped')
    if (visibleUnshipped.length === 0) {
      showToast('Keine unversendeten Bestellungen ausgewählt.', 'error')
      return
    }

    // Initialize selections for each order
    const initialSelections: Record<string, DhlOrderSelection> = {}
    visibleUnshipped.forEach(order => {
      // Determine if destination is domestic (Germany)
      const isDomestic = !order.shippingCountry || ['DE', 'DEU'].includes(order.shippingCountry.toUpperCase())
      
      // Default dynamically based on country and user's DHL configurations
      let productCode = getDefaultDhlProductCode(order.shippingCountry, dhlConfig)
      let weight = dhlConfig.defaultWeight ?? 1

      if (order.totalWeight && Number(order.totalWeight) > 0) {
        weight = Number(order.totalWeight)
      } else {
        // Fallback to configured default weight for that product type
        if (productCode === 'V62WP') {
          weight = dhlConfig.defaultWeightWarenpost ?? 0.2
        } else if (productCode === 'V66WPI') {
          weight = dhlConfig.defaultWeightWarenpostInternational ?? 0.2
        } else if (productCode === 'V62KP') {
          weight = dhlConfig.defaultWeightKleinpaket ?? 0.5
        }
      }

      const withReturnLabel = getInitialWithReturnLabel(order, productCode)
      const postalDeliveryDutyPaid = getInitialPostalDeliveryDutyPaid(order, productCode)
      const shippingState = resolveShippingState(order)
      const customsItems = buildInitialCustomsItemsForOrder(order)
      initialSelections[order.id] = {
        productCode,
        weight,
        withReturnLabel,
        postalDeliveryDutyPaid,
        shippingState,
        customsItems,
        saveCustomsToProducts: true,
      }
    })

    setDhlSelections(initialSelections)
    setShowDhlModal(true)
  }

  const confirmGenerateDhlLabels = async () => {
    const ids = Object.keys(dhlSelections).filter(id => orders.some(o => o.id === id))

    // Client-side pre-validation so the modal stays open and inputs are preserved on missing fields
    for (const id of ids) {
      const order = orders.find(o => o.id === id)
      const sel = dhlSelections[id]
      if (!order || !sel) continue
      const orderNum = getOrderNumber(order)
      const isUs = isUsShippingCountry(order.shippingCountry)
      const isNonEu = isNonEuShippingCountry(order.shippingCountry)

      if (isUs && !sel.shippingState?.trim()) {
        showToast(
          `Bestellung ${orderNum}: Bitte wähle für Lieferungen in die USA den US-Bundesstaat (State) aus.`,
          'error'
        )
        return
      }

      if (isNonEu) {
        const requiresHs = isUs || sel.postalDeliveryDutyPaid
        for (const item of sel.customsItems || []) {
          const rawHs = (item.hsCode || '').trim()
          const digits = rawHs.replace(/\D/g, '')
          const valid = digits.length >= 6 && digits.length <= 11
          if (rawHs.length > 0 && !valid) {
            showToast(
              `Bestellung ${orderNum}: Ungültige Zolltarifnr. / Custom Tariff Number (HS-Code) "${rawHs}" bei "${item.sku || item.title}". Erforderlich sind 6–11 Ziffern.`,
              'error'
            )
            return
          }
          if (requiresHs && !valid) {
            showToast(
              `Bestellung ${orderNum}: Bitte gib für "${item.sku || item.title}" eine 6–11-stellige Zolltarifnummer / Custom Tariff Number (HS-Code) ein.`,
              'error'
            )
            return
          }
        }
      }
    }

    setShowDhlModal(false)
    setIsDhlGenerating(true)
    const newTab = window.open('about:blank', '_blank')
    try {
      const payloadMap = Object.fromEntries(
        ids.map(id => {
          const sel = dhlSelections[id]
          return [
            id,
            {
              productCode: sel.productCode,
              weight: sel.weight,
              withReturnLabel: sel.withReturnLabel,
              postalDeliveryDutyPaid: sel.postalDeliveryDutyPaid,
              shippingState: sel.shippingState?.trim() || undefined,
              customsItems: (sel.customsItems || []).map(item => ({
                orderItemId: item.orderItemId,
                sku: item.sku,
                hsCode: item.hsCode,
                countryOfOrigin: item.countryOfOrigin,
              })),
              saveCustomsToProducts: sel.saveCustomsToProducts,
            },
          ]
        })
      )
      const result = await generateDhlLabelsAction(ids, payloadMap)
      if (result.error) {
        showToast(result.error, 'error')
        if (newTab) newTab.close()
      } else {
        if (result.warning) {
          showToast(result.warning, 'error')
        } else {
          showToast(result.message, 'success')
        }
        if (result.generatedIds && result.generatedIds.length > 0) {
          const url = `/api/orders/bulk/shipping-labels?ids=${ids.join(',')}`
          if (newTab) {
            newTab.location.href = url
          } else {
            window.open(url, '_blank') || (window.location.href = url)
          }
        } else {
          if (newTab) newTab.close()
        }
      }
    } catch (e) {
      showToast('Fehler: ' + (e instanceof Error ? e.message : String(e)), 'error')
      if (newTab) newTab.close()
    } finally {
      setIsDhlGenerating(false)
    }
  }

  const handleDhlProductChange = (orderId: string, newProductCode: string) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev

      // Determine default weight for the new product code
      let defaultW = dhlConfig?.defaultWeight ?? 1
      if (newProductCode === 'V62WP') {
        defaultW = dhlConfig?.defaultWeightWarenpost ?? 0.2
      } else if (newProductCode === 'V66WPI') {
        defaultW = dhlConfig?.defaultWeightWarenpostInternational ?? 0.2
      } else if (newProductCode === 'V62KP') {
        defaultW = dhlConfig?.defaultWeightKleinpaket ?? 0.5
      }

      const matchingProduct = dhlConfig?.products?.find(p => p.productCode === newProductCode)
      const withReturnLabel = matchingProduct?.returnType && matchingProduct.returnType !== '' && matchingProduct.returnType !== 'none'
        ? true
        : current.withReturnLabel

      const targetOrder = orders.find(o => o.id === orderId)
      const postalDeliveryDutyPaid =
        targetOrder && isNonEuShippingCountry(targetOrder.shippingCountry)
          ? (productHasPddpService(matchingProduct?.additionalServices) || current.postalDeliveryDutyPaid)
          : false

      return {
        ...prev,
        [orderId]: {
          ...current,
          productCode: newProductCode,
          weight: defaultW,
          withReturnLabel,
          postalDeliveryDutyPaid
        }
      }
    })
  }

  const handleDhlWeightChange = (orderId: string, newWeight: number) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev
      return {
        ...prev,
        [orderId]: {
          ...current,
          weight: newWeight
        }
      }
    })
  }

  const handleDhlReturnLabelToggle = (orderId: string, withReturnLabel: boolean) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev
      return {
        ...prev,
        [orderId]: {
          ...current,
          withReturnLabel
        }
      }
    })
  }

  const handleDhlPddpToggle = (orderId: string, postalDeliveryDutyPaid: boolean) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev
      return {
        ...prev,
        [orderId]: {
          ...current,
          postalDeliveryDutyPaid
        }
      }
    })
  }

  const handleDhlShippingStateChange = (orderId: string, shippingState: string) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev
      return {
        ...prev,
        [orderId]: {
          ...current,
          shippingState,
        },
      }
    })
  }

  const handleDhlCustomsItemChange = (
    orderId: string,
    index: number,
    field: 'hsCode' | 'countryOfOrigin',
    value: string
  ) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev
      const nextItems = (current.customsItems || []).map((item, idx) =>
        idx === index ? { ...item, [field]: value } : item
      )
      return {
        ...prev,
        [orderId]: {
          ...current,
          customsItems: nextItems,
        },
      }
    })
  }

  const handleDhlSaveCustomsToggle = (orderId: string, saveCustomsToProducts: boolean) => {
    setDhlSelections(prev => {
      const current = prev[orderId]
      if (!current) return prev
      return {
        ...prev,
        [orderId]: {
          ...current,
          saveCustomsToProducts,
        },
      }
    })
  }

  const handleDhlBulkReturnToggle = (enable: boolean) => {
    setDhlSelections(prev => {
      const next: typeof prev = {}
      for (const [id, val] of Object.entries(prev)) {
        next[id] = { ...val, withReturnLabel: enable }
      }
      return next
    })
  }

  const getSuggestedDhlReturnWeight = (order: OrderWithItems): { weight: number; sourceLabel: string } => {
    if (order.totalWeight && Number(order.totalWeight) > 0) {
      return {
        weight: Math.min(31.5, Math.max(0.01, Number(order.totalWeight))),
        sourceLabel: 'Bestell-/Versandgewicht',
      }
    }
    if (order.items && order.items.length > 0) {
      let sumWeight = 0
      let matchedAny = false
      for (const item of order.items) {
        const skuKey = (item.sku || '').trim().toLowerCase()
        const prod = skuKey ? productCustomsBySku[skuKey] : undefined
        if (prod?.weight && prod.weight > 0) {
          const qty = Math.max(1, Math.round(Number(item.quantity) || 1))
          sumWeight += prod.weight * qty
          matchedAny = true
        }
      }
      if (matchedAny && sumWeight > 0) {
        return {
          weight: Number(Math.min(31.5, Math.max(0.01, sumWeight)).toFixed(3)),
          sourceLabel: 'Artikelgewicht',
        }
      }
    }
    const defaultWeight =
      dhlConfig?.defaultWeight && Number(dhlConfig.defaultWeight) > 0
        ? Number(dhlConfig.defaultWeight)
        : 1
    return {
      weight: Math.min(31.5, Math.max(0.01, defaultWeight)),
      sourceLabel: 'DHL-Standardgewicht',
    }
  }

  const openDhlReturnLabelModal = (order: OrderWithItems) => {
    setOpenMenuOrderId(null)
    setMenuPosition(null)
    setDhlReturnLabelModalOrder(order)
  }

  const handleGenerateSingleDhlReturnLabel = async (order: OrderWithItems, weightKg?: number) => {
    setOpenMenuOrderId(null)
    setMenuPosition(null)
    setIsGeneratingReturnLabelId(order.id)
    const newTab = window.open('about:blank', '_blank')
    try {
      const result = await generateSingleDhlReturnLabelAction(order.id, weightKg)
      if (result.error) {
        showToast(result.error, 'error')
        if (newTab) newTab.close()
      } else {
        setDhlReturnLabelModalOrder(null)
        showToast(result.message || 'DHL-Retourenlabel erfolgreich erstellt!', 'success')
        router.refresh()
        if (result.returnLabelUrl) {
          let base64: string | null = null
          if (result.returnLabelUrl.startsWith('data:application/pdf;base64,')) {
            base64 = result.returnLabelUrl.split(',')[1]
          } else if (!result.returnLabelUrl.startsWith('http')) {
            base64 = result.returnLabelUrl
          }

          if (base64) {
            try {
              const binary = atob(base64)
              const bytes = new Uint8Array(binary.length)
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
              const blob = new Blob([bytes], { type: 'application/pdf' })
              const blobUrl = URL.createObjectURL(blob)
              if (newTab) {
                newTab.location.href = blobUrl
              } else {
                window.open(blobUrl, '_blank')
              }
            } catch {
              if (newTab) newTab.location.href = result.returnLabelUrl
            }
          } else {
            if (newTab) {
              newTab.location.href = result.returnLabelUrl
            } else {
              window.open(result.returnLabelUrl, '_blank')
            }
          }
        } else {
          if (newTab) newTab.close()
        }
      }
    } catch (err: any) {
      showToast('Fehler beim Erstellen des Retourenlabels: ' + (err?.message || String(err)), 'error')
      if (newTab) newTab.close()
    } finally {
      setIsGeneratingReturnLabelId(null)
    }
  }

  const handleGenerateDpdLabels = async () => {
    if (!hasDpdIntegration) {
      showToast('DPD ist nicht konfiguriert. Bitte richte die DPD-Verbindung unter Integrationen ein.', 'error')
      return
    }

    const visibleUnshipped = orders.filter(o => selectedIds.has(o.id) && o.status !== 'shipped')
    if (visibleUnshipped.length === 0) {
      showToast('Keine unversendeten Bestellungen ausgewählt.', 'error')
      return
    }

    const initialSelections: Record<string, { weight: number }> = {}
    visibleUnshipped.forEach(order => {
      const weight = order.totalWeight && Number(order.totalWeight) > 0
        ? Number(order.totalWeight)
        : (dpdConfig?.defaultWeight ?? 1.0)
      initialSelections[order.id] = { weight }
    })

    setDpdSelections(initialSelections)
    setShowDpdModal(true)
  }

  const confirmGenerateDpdLabels = async () => {
    setShowDpdModal(false)
    setIsDpdGenerating(true)
    const newTab = window.open('about:blank', '_blank')
    try {
      const ids = Object.keys(dpdSelections).filter(id => orders.some(o => o.id === id))
      const result = await generateDpdLabelsAction(ids, dpdSelections)
      if (result.error) {
        showToast(result.error, 'error')
        if (newTab) newTab.close()
      } else {
        if (result.warning) {
          showToast(result.warning, 'error')
        } else {
          showToast(result.message || 'DPD-Labels erfolgreich generiert!', 'success')
        }

        if (result.generatedIds && result.generatedIds.length > 0) {
          const url = `/api/orders/bulk/shipping-labels?ids=${ids.join(',')}`
          if (newTab) {
            newTab.location.href = url
          } else {
            window.open(url, '_blank') || (window.location.href = url)
          }
        } else {
          if (newTab) newTab.close()
        }
      }
    } catch (e) {
      showToast('Fehler: ' + (e instanceof Error ? e.message : String(e)), 'error')
      if (newTab) newTab.close()
    } finally {
      setIsDpdGenerating(false)
    }
  }

  const [retryingConfirmationOrderId, setRetryingConfirmationOrderId] = useState<string | null>(null)

  const handleRetryMarketplaceConfirmation = async (order: OrderWithItems) => {
    setRetryingConfirmationOrderId(order.id)
    try {
      const res = await retryMarketplaceConfirmationAction(order.id)
      if (res.error) {
        showToast(res.error, 'error')
      } else {
        showToast(res.message || 'Versand erfolgreich an Marktplatz übermittelt!', 'success')
      }
    } catch (err: any) {
      showToast('Fehler bei der Marktplatz-Übermittlung: ' + (err?.message || String(err)), 'error')
    } finally {
      setRetryingConfirmationOrderId(null)
    }
  }

  const handleMarkMarketplaceConfirmationAsConfirmed = async (orderId: string) => {
    setMarkingConfirmedOrderId(orderId)
    try {
      const res = await markMarketplaceConfirmationAsConfirmedAction(orderId)
      if (res.error) {
        showToast(res.error, 'error')
      } else {
        showToast(res.message || 'Bestellung manuell als bestätigt markiert!', 'success')
      }
    } catch (err: any) {
      showToast('Fehler: ' + (err?.message || String(err)), 'error')
    } finally {
      setMarkingConfirmedOrderId(null)
    }
  }

  const handleBulkMarkMarketplaceConfirmationAsConfirmed = async () => {
    const failedOrders = orders.filter(o => selectedIds.has(o.id) && o.marketplaceConfirmationStatus === 'failed')
    const ids = failedOrders.length > 0 ? failedOrders.map(o => o.id) : orders.filter(o => selectedIds.has(o.id)).map(o => o.id)
    if (ids.length === 0) return

    setIsBulkMarkingConfirmed(true)
    try {
      const res = await markMarketplaceConfirmationsBulkAction(ids)
      if (res.error) {
        showToast(res.error, 'error')
      } else {
        showToast(res.message || `${ids.length} Bestellung(en) als bestätigt markiert!`, 'success')
      }
    } catch (err: any) {
      showToast('Fehler: ' + (err?.message || String(err)), 'error')
    } finally {
      setIsBulkMarkingConfirmed(false)
    }
  }

  const handleArchive = (orderId: string) => {
    setArchiveModalConfig({ show: true, isBulk: false, orderId })
  }

  const handleBulkArchive = () => {
    const visibleSelected = orders.filter(o => selectedIds.has(o.id))
    if (visibleSelected.length === 0) return
    setArchiveModalConfig({ show: true, isBulk: true })
  }

  const confirmArchive = async () => {
    if (archiveModalConfig.isBulk) {
      setIsArchiving(true)
      try {
        const ids = orders.filter(o => selectedIds.has(o.id)).map(o => o.id)
        const result = await archiveOrdersBulkAction(ids)
        if (result.error) {
          showToast(result.error, 'error')
        } else {
          showToast(result.message || 'Bestellungen wurden archiviert.', 'success')
          setSelectedIds(new Set())
        }
      } catch (e) {
        showToast('Fehler: ' + (e instanceof Error ? e.message : String(e)), 'error')
      } finally {
        setIsArchiving(false)
        setArchiveModalConfig({ show: false, isBulk: false })
      }
    } else {
      if (!archiveModalConfig.orderId) return
      setIsArchiving(true)
      try {
        const result = await archiveOrderAction(archiveModalConfig.orderId)
        if (result.error) {
          showToast(result.error, 'error')
        } else {
          showToast(result.message || 'Bestellung wurde archiviert.', 'success')
          setSelectedIds(prev => {
            const next = new Set(prev)
            next.delete(archiveModalConfig.orderId!)
            return next
          })
        }
      } catch (e) {
        showToast('Fehler beim Archivieren.', 'error')
      } finally {
        setIsArchiving(false)
        setArchiveModalConfig({ show: false, isBulk: false })
      }
    }
  }

  const handleUnarchive = (orderId: string) => {
    setUnarchiveModalConfig({ show: true, isBulk: false, orderId })
  }

  const handleBulkUnarchive = () => {
    const visibleSelected = orders.filter(o => selectedIds.has(o.id))
    if (visibleSelected.length === 0) return
    setUnarchiveModalConfig({ show: true, isBulk: true })
  }

  const confirmUnarchive = async () => {
    if (unarchiveModalConfig.isBulk) {
      setIsUnarchiving(true)
      try {
        const ids = orders.filter(o => selectedIds.has(o.id)).map(o => o.id)
        const result = await unarchiveOrdersBulkAction(ids)
        if (result.error) {
          showToast(result.error, 'error')
        } else {
          showToast(result.message || 'Bestellungen wurden wiederhergestellt.', 'success')
          setSelectedIds(new Set())
        }
      } catch (e) {
        showToast('Fehler: ' + (e instanceof Error ? e.message : String(e)), 'error')
      } finally {
        setIsUnarchiving(false)
        setUnarchiveModalConfig({ show: false, isBulk: false })
      }
    } else {
      if (!unarchiveModalConfig.orderId) return
      setIsUnarchiving(true)
      try {
        const result = await unarchiveOrderAction(unarchiveModalConfig.orderId)
        if (result.error) {
          showToast(result.error, 'error')
        } else {
          showToast(result.message || 'Bestellung wurde wiederhergestellt.', 'success')
          setSelectedIds(prev => {
            const next = new Set(prev)
            next.delete(unarchiveModalConfig.orderId!)
            return next
          })
        }
      } catch (e) {
        showToast('Fehler beim Wiederherstellen.', 'error')
      } finally {
        setIsUnarchiving(false)
        setUnarchiveModalConfig({ show: false, isBulk: false })
      }
    }
  }

  const handleDelete = handleArchive
  const handleBulkDelete = handleBulkArchive
  const confirmDelete = confirmArchive

  const handleRefund = (orderId: string) => {
    setRefundModalConfig({ show: true, orderId })
  }

  const confirmRefund = async () => {
    if (!refundModalConfig.orderId) return
    setIsRefunding(true)
    try {
      const result = await refundOrderAction(refundModalConfig.orderId)
      if (result.error) {
        showToast(result.error, 'error')
      } else {
        showToast(result.message, 'success')
      }
    } catch (e) {
      showToast('Fehler bei der Rückerstattung.', 'error')
    } finally {
      setIsRefunding(false)
      setRefundModalConfig({ show: false })
    }
  }

  const handleBulkDeliveryNotes = () => {
    const ids = orders.filter(o => selectedIds.has(o.id)).map(o => o.id)
    if (ids.length === 0) return
    window.open(`/api/orders/bulk/delivery-note?ids=${ids.join(',')}`, '_blank')
  }

  const handleBulkInvoices = () => {
    const ids = orders
      .filter(o => selectedIds.has(o.id) && !!o.invoiceId)
      .map(o => o.id)

    if (ids.length === 0) {
      showToast('Keine Rechnungen für die ausgewählten Bestellungen gefunden.', 'error')
      return
    }
    window.open(`/api/orders/bulk/invoices?ids=${ids.join(',')}`, '_blank')
  }

  // Collect stored label URLs from already-processed orders and open them merged
  const handleReprintLabels = () => {
    const ids = orders
      .filter(o => selectedIds.has(o.id) && !!o.labelUrl)
      .map(o => o.id)

    if (ids.length === 0) {
      showToast('Keine gespeicherten Versandlabels für die ausgewählten Bestellungen gefunden.', 'error')
      return
    }
    window.open(`/api/orders/bulk/shipping-labels?ids=${ids.join(',')}`, '_blank')
  }

  const handleBulkGenerateInvoices = async () => {
    const selectedOrders = orders.filter(o => selectedIds.has(o.id) && !o.invoiceId)
    const ids = selectedOrders
      .filter(o => !getOrderNoInvoiceReason(o))
      .map(o => o.id)
    if (ids.length === 0) {
      if (selectedOrders.length > 0) {
        showToast(getOrderNoInvoiceReason(selectedOrders[0]) || 'Für die ausgewählten Bestellungen wird keine Rechnung erstellt.', 'error')
      }
      return
    }

    setIsGeneratingInvoices(true)
    try {
      const result = await generateOrDownloadInvoicesBulkAction(ids)
      if (result.error) {
        showToast(result.error, 'error')
      } else if (result.errorCount && result.errorCount > 0) {
        const details = result.errorsList?.map((e: any) => `• ${e.orderNumber}: ${e.error}`).join('\n') || ''
        showToast(`Rechnungserstellung teilweise fehlgeschlagen (Fehler verschwinden nicht automatisch):\n${details}`, 'error')
        
        // Remove successfully processed orders from selection
        setSelectedIds(prev => {
          const next = new Set(prev)
          const successIds = ids.filter(id => !result.errorsList?.some((err: any) => err.orderNumber === orders.find(o => o.id === id)?.marketplaceOrderId))
          successIds.forEach(id => next.delete(id))
          return next
        })
      } else {
        showToast(result.message, 'success')
        setSelectedIds(prev => {
          const next = new Set(prev)
          ids.forEach(id => next.delete(id))
          return next
        })
      }
    } catch (e) {
      showToast('Fehler beim Erstellen der Rechnungen: ' + (e instanceof Error ? e.message : String(e)), 'error')
    } finally {
      setIsGeneratingInvoices(false)
    }
  }

  const selectedVisibleOrders = orders.filter(o => selectedIds.has(o.id))
  const selectedVisibleCount = selectedVisibleOrders.length

  // Count selected orders that have a stored label
  const selectedWithLabel = selectedVisibleOrders.filter(o => !!o.labelUrl).length

  // Count selected orders that have an invoice
  const selectedWithInvoice = selectedVisibleOrders.filter(o => !!o.invoiceId).length

  // Count selected orders that are not shipped
  const selectedUnshippedCount = selectedVisibleOrders.filter(o => o.status !== 'shipped').length

  // Count selected orders that do not have an invoice yet (and are billable)
  const selectedWithoutInvoice = selectedVisibleOrders.filter(o => !o.invoiceId && !getOrderNoInvoiceReason(o)).length

  // Count selected orders with failed marketplace confirmation
  const selectedFailedConfirmationCount = selectedVisibleOrders.filter(o => o.marketplaceConfirmationStatus === 'failed').length

  const renderSortableHeader = (label: string, field: string, align: 'left' | 'right' = 'left') => {
    const isSorted = sortField === field
    return (
      <th
        scope="col"
        onClick={() => handleSort(field)}
        className={`px-3 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 hover:text-gray-700 select-none transition-colors group ${
          align === 'right' ? 'text-right' : 'text-left'
        }`}
      >
        <div className={`flex items-center gap-1.5 ${align === 'right' ? 'justify-end' : ''}`}>
          <span>{label}</span>
          <span className="inline-flex items-center">
            {isSorted ? (
              sortDirection === 'asc' ? (
                <svg className="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M5 15l7-7 7 7" />
                </svg>
              ) : (
                <svg className="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M19 9l-7 7-7-7" />
                </svg>
              )
            ) : (
              <svg className="w-3.5 h-3.5 text-gray-400 opacity-0 group-hover:opacity-100 transition-opacity" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 9l4-4 4 4m0 6l-4 4-4-4" />
              </svg>
            )}
          </span>
        </div>
      </th>
    )
  }

  return (
    <div className="relative">
      <div>
      <div className="mb-4 flex flex-col lg:flex-row lg:justify-between lg:items-center gap-4">
        <div className="flex items-center gap-4">
          <p className="text-sm text-gray-500">
            {selectedVisibleCount} von {totalOrdersCount} Bestellungen ausgewählt
          </p>
          <button
            onClick={toggleExpandAll}
            className="text-xs text-blue-600 hover:text-blue-800 font-semibold flex items-center gap-1.5 border border-blue-200 hover:bg-blue-50 px-2.5 py-1.5 rounded-md bg-white transition-all shadow-sm cursor-pointer"
          >
            {areAllExpanded ? (
              <>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 15l7-7 7 7" />
                </svg>
                Details einklappen
              </>
            ) : (
              <>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
                </svg>
                Details aufklappen
              </>
            )}
          </button>
          {selectedVisibleCount > 0 && (
            <button
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-gray-600 hover:text-gray-800 font-semibold flex items-center gap-1.5 border border-gray-200 hover:bg-gray-50 px-2.5 py-1.5 rounded-md bg-white transition-all shadow-sm cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
              Auswahl aufheben
            </button>
          )}
        </div>
        
        <div className="flex flex-wrap gap-2">
          {selectedVisibleCount > 0 && (
            <button
              onClick={handleBulkDeliveryNotes}
              className="flex items-center gap-2 bg-white text-gray-700 hover:bg-gray-50 border border-gray-300 font-semibold py-2 px-4 rounded-md transition-colors text-sm shadow-sm"
            >
              <svg className="w-4 h-4 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
              </svg>
              Lieferscheine ({selectedVisibleCount})
            </button>
          )}

          {selectedWithInvoice > 0 && (
            <button
              onClick={handleBulkInvoices}
              className="flex items-center gap-2 bg-white text-gray-700 hover:bg-gray-50 border border-gray-300 font-semibold py-2 px-4 rounded-md transition-colors text-sm shadow-sm"
            >
              <svg className="w-4 h-4 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              Rechnungen ({selectedWithInvoice})
            </button>
          )}

          {selectedWithoutInvoice > 0 && (
            <button
              onClick={handleBulkGenerateInvoices}
              disabled={isGeneratingInvoices || isDeletingBulk || isGenerating || isDhlGenerating}
              className="flex items-center gap-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 font-semibold py-2 px-4 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm shadow-sm"
            >
              {isGeneratingInvoices ? (
                <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
              ) : (
                <svg className="w-4 h-4 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
              )}
              Rechnungen erstellen/abrufen ({selectedWithoutInvoice})
            </button>
          )}

          {/* Reprint stored labels button – only visible when selected orders have saved labels */}
          {selectedWithLabel > 0 && (
            <button
              onClick={handleReprintLabels}
              className="flex items-center gap-2 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200 font-semibold py-2 px-4 rounded-md transition-colors text-sm shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
              </svg>
              Labels drucken ({selectedWithLabel})
            </button>
          )}

          {selectedUnshippedCount > 0 && (
            <button
              onClick={() => openLaterShipmentModal(undefined, true)}
              className="flex items-center gap-2 bg-purple-50 text-purple-700 hover:bg-purple-100 border border-purple-200 font-semibold py-2 px-4 rounded-md transition-colors text-sm shadow-sm"
            >
              <Clock className="w-4 h-4 text-purple-600" />
              Späterer Versand ({selectedUnshippedCount})
            </button>
          )}

          {selectedFailedConfirmationCount > 0 && (
            <button
              onClick={handleBulkMarkMarketplaceConfirmationAsConfirmed}
              disabled={isBulkMarkingConfirmed}
              className="flex items-center gap-1.5 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 border border-emerald-300 font-semibold py-2 px-3.5 rounded-md transition-colors disabled:opacity-50 text-sm shadow-sm"
              title="Ausgewählte nicht bestätigte Bestellungen als auf Marktplatz bestätigt markieren"
            >
              {isBulkMarkingConfirmed ? (
                <RefreshCw className="w-4 h-4 animate-spin text-emerald-600" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              )}
              Als bestätigt markieren ({selectedFailedConfirmationCount})
            </button>
          )}

          {selectedVisibleCount > 0 && isArchivedView && (
            <button
              onClick={handleBulkUnarchive}
              disabled={isUnarchiving || isArchiving || isGenerating}
              className="flex items-center gap-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-300 font-semibold py-2 px-4 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm shadow-sm cursor-pointer"
            >
              {isUnarchiving ? (
                <RefreshCw className="w-4 h-4 animate-spin text-emerald-600" />
              ) : (
                <ArchiveRestore className="w-4 h-4 text-emerald-600" />
              )}
              Wiederherstellen ({selectedVisibleCount})
            </button>
          )}

          {selectedVisibleCount > 0 && !isArchivedView && (
            <button
              onClick={handleBulkArchive}
              disabled={isArchiving || isUnarchiving || isGenerating}
              className="flex items-center gap-2 bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-300 font-semibold py-2 px-4 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm shadow-sm cursor-pointer"
            >
              {isArchiving ? (
                <RefreshCw className="w-4 h-4 animate-spin text-slate-600" />
              ) : (
                <Archive className="w-4 h-4 text-slate-600" />
              )}
              Archivieren ({selectedVisibleCount})
            </button>
          )}

          <button
            onClick={handleGenerateDhlLabels}
            disabled={selectedUnshippedCount === 0 || isDhlGenerating || isDeletingBulk || isGenerating}
            className="flex items-center gap-2 bg-yellow-400 text-gray-900 hover:bg-yellow-500 font-semibold py-2 px-4 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm shadow-sm"
          >
            {isDhlGenerating ? (
              <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
              </svg>
            ) : (
              <span className="font-black text-xs tracking-tighter">DHL</span>
            )}
            {selectedUnshippedCount > 0 ? `Labels generieren (${selectedUnshippedCount})` : 'DHL Labels'}
          </button>

          <button
            onClick={handleGenerateLabels}
            disabled={selectedUnshippedCount === 0 || isGenerating || isDeletingBulk || isDhlGenerating || isDpdGenerating}
            className="flex items-center gap-2 bg-blue-600 text-white hover:bg-blue-700 font-semibold py-2 px-4 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm shadow-sm"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2" />
            </svg>
            {selectedUnshippedCount > 0 ? `Hermes Labels generieren (${selectedUnshippedCount})` : 'Hermes Labels generieren'}
          </button>

          {hasDpdIntegration && (
            <button
              onClick={handleGenerateDpdLabels}
              disabled={selectedUnshippedCount === 0 || isDpdGenerating || isDeletingBulk || isGenerating || isDhlGenerating}
              className="flex items-center gap-2 bg-red-600 text-white hover:bg-red-700 font-semibold py-2 px-4 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm shadow-sm"
            >
              {isDpdGenerating ? (
                <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
                </svg>
              ) : (
                <span className="font-black text-xs tracking-tight">DPD</span>
              )}
              {selectedUnshippedCount > 0 ? `DPD Labels (${selectedUnshippedCount})` : 'DPD Labels'}
            </button>
          )}
        </div>
      </div>

      {/* Filters Bar */}
      <div className="flex flex-col gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
        {/* Row 1: Search */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 w-full">
          <div className="flex flex-col sm:flex-row gap-4 items-center w-full lg:max-w-2xl">
            <select
              value={draftSearchField}
              onChange={(e) => {
                setDraftSearchField(e.target.value)
              }}
              className="hidden sm:block px-3 py-2 border border-slate-200 rounded-lg bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500 text-sm text-slate-900 font-medium transition-all min-w-[140px]"
            >
              <option value="all">Überall suchen</option>
              <option value="sku">Nur SKU</option>
              <option value="ean">Nur EAN</option>
              <option value="order_id">Bestellnummer</option>
              <option value="buyer">Kundenname</option>
              <option value="tracking">Sendungsnummer</option>
            </select>
            <div className="relative flex-1 w-full">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <svg className="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
            </div>
            <input
              type="text"
              id="search"
              value={draftSearch}
              onChange={(e) => {
                setDraftSearch(e.target.value)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleApplyFilters()
                }
              }}
              onFocus={() => setIsSearchFocused(true)}
              onBlur={() => setIsSearchFocused(false)}
              placeholder={process.env.NEXT_PUBLIC_APP_VARIANT === 'craft' ? "Nach Auftragsnummer, Kunde oder Sendungsnummer suchen..." : "Nach Bestellnummer, Kunde oder Sendungsnummer suchen..."}
              className="w-full pl-10 pr-10 py-2 border border-slate-200 rounded-lg bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500 text-sm text-slate-900 font-medium placeholder:text-slate-500 transition-all"
            />
            {draftSearch && (
              <button
                type="button"
                onClick={handleClearSearch}
                className="absolute inset-y-0 right-0 pr-3 flex items-center text-gray-400 hover:text-gray-600 transition-colors"
                title="Suche leeren"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
            {isSearchFocused && searchSuggestions.length > 0 && (
              <div className="absolute left-0 right-0 top-full z-30 mt-2 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg">
                {searchSuggestions.map((suggestion) => (
                  <button
                    key={`${suggestion.label}-${suggestion.value}`}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleSelectSearchSuggestion(suggestion.value)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-sm hover:bg-blue-50 transition-colors"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-bold text-gray-900">{suggestion.value}</span>
                      <span className="block truncate text-xs text-gray-500">{suggestion.detail}</span>
                    </span>
                    <span className="shrink-0 rounded-md bg-gray-100 px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-gray-500">
                      {suggestion.label}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleApplyFilters}
            disabled={isPending}
            className="px-5 py-2 w-full sm:w-auto bg-blue-600 text-white text-sm font-semibold rounded-lg hover:bg-blue-700 transition-colors shadow-sm whitespace-nowrap flex items-center justify-center gap-2 disabled:opacity-75 disabled:cursor-not-allowed"
          >
            {isPending ? (
              <>
                <RefreshCw className="h-4 w-4 animate-spin" />
                Sucht...
              </>
            ) : (
              'Suchen'
            )}
          </button>
        </div>
          
        <div className="hidden lg:flex items-center gap-2 px-3 text-sm text-gray-500 font-medium">
          {totalOrdersCount} {totalOrdersCount === 1 ? 'Bestellung' : 'Bestellungen'}
        </div>
      </div>

      {/* Row 2: Selects & Dates & Apply */}
      <div className="flex flex-wrap items-center gap-3">
          <select
            value={draftMarketplace}
            onChange={(e) => {
              const val = e.target.value
              setDraftMarketplace(val)
              pushParams({ marketplace: val === 'all' ? undefined : val, page: '1' })
            }}
            className="px-3 py-2 border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 min-w-[150px] text-gray-900 font-medium text-sm"
          >
            <option value="all">Alle Marktplätze</option>
            <option value="manual">Manuell</option>
            
            {groupedMarketplaces.direct.length > 0 && (
              <>
                <option value="group_direct" className="font-semibold bg-gray-50">Direkte Integrationen</option>
                {groupedMarketplaces.direct.map((m) => (
                  <option key={m.value} value={m.value}>{"\u00A0\u00A0"}{m.label}</option>
                ))}
              </>
            )}

            {groupedMarketplaces.decathlon.length > 0 && (
              <>
                <option value="group_decathlon" className="font-semibold bg-gray-50">Decathlon Marktplätze</option>
                {groupedMarketplaces.decathlon.map((m) => (
                  <option key={m.value} value={m.value}>{"\u00A0\u00A0"}{m.label}</option>
                ))}
              </>
            )}

            {groupedMarketplaces.secretSales.length > 0 && (
              <>
                <option value="group_secret_sales" className="font-semibold bg-gray-50">Secret Sales Marktplätze</option>
                {groupedMarketplaces.secretSales.map((m) => (
                  <option key={m.value} value={m.value}>{"\u00A0\u00A0"}{m.label}</option>
                ))}
              </>
            )}

            {groupedMarketplaces.other.length > 0 && (
              <>
                <option value="group_other" className="font-semibold bg-gray-50">Weitere Marktplätze</option>
                {groupedMarketplaces.other.map((m) => (
                  <option key={m.value} value={m.value}>{"\u00A0\u00A0"}{m.label}</option>
                ))}
              </>
            )}
          </select>
          
          <select
            value={draftStatus}
            onChange={(e) => {
              const val = e.target.value
              setDraftStatus(val)
              pushParams({ status: val === 'all' ? undefined : val, page: '1' })
            }}
            className="px-3 py-2 border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 min-w-[150px] text-gray-900 font-medium text-sm"
          >
            <option value="all">Alle Status</option>
            <option value="pending">Pending</option>
            <option value="processing">Processing</option>
            <option value="later_shipment">Späterer Versand</option>
            <option value="shipped">Versendet</option>
            <option value="cancelled">Storniert</option>
            <option value="refunded">Erstattet</option>
            <option value="partially_refunded">Teilerstattet</option>
            <option value="marketplace_failed">⚠️ Marktplatz nicht bestätigt</option>
            <option value="archived">📦 Archiviert</option>
          </select>

          {/* Shipping status filter temporarily hidden per user request */}

          <div id="progress-dropdown-container" className="relative">
            <button
              type="button"
              onClick={() => setIsProgressDropdownOpen(!isProgressDropdownOpen)}
              className="px-3 py-2 border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 min-w-[150px] text-gray-900 font-medium text-sm flex items-center justify-between gap-2"
            >
              <span>
                {(() => {
                  const activeProgressCount = Object.values(draftProgress).filter(v => v !== 'all').length
                  return activeProgressCount === 0
                    ? 'Alle Verläufe'
                    : `Verlauf (${activeProgressCount})`
                })()}
              </span>
              <svg
                className={`w-4 h-4 text-gray-500 transition-transform ${isProgressDropdownOpen ? 'rotate-180' : ''}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {isProgressDropdownOpen && (
              <div className="absolute left-0 mt-1 w-[380px] bg-white border border-gray-200 rounded-md shadow-lg z-[150] py-3 px-4 space-y-3">
                <div className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-2">
                  Verlaufsfilter einstellen
                </div>
                {[
                  { id: 'ordered', label: 'Bestellt' },
                  { id: 'paid', label: 'Bezahlt' },
                  { id: 'shipped', label: 'Versendet' },
                  { id: 'invoice', label: 'Rechnung erstellt' },
                  { id: 'label', label: 'Versandlabel erstellt' },
                ].map((item) => {
                  const currentValue = draftProgress[item.id] || 'all'
                  return (
                    <div key={item.id} className="flex items-center justify-between gap-4">
                      <span className="text-sm font-medium text-gray-700">{item.label}</span>
                      
                      <div className="flex items-center rounded-lg bg-gray-100 p-0.5 border border-gray-200/60 shadow-inner">
                        <button
                          type="button"
                          onClick={() => {
                            const next = { ...draftProgress, [item.id]: 'all' as const }
                            setDraftProgress(next)
                            pushParams({ [item.id]: undefined, page: '1' })
                          }}
                          className={`px-3 py-1 text-xs font-bold rounded-md transition-all ${
                            currentValue === 'all'
                              ? 'bg-white text-gray-700 shadow-sm'
                              : 'text-gray-400 hover:text-gray-600'
                          }`}
                        >
                          Egal
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = { ...draftProgress, [item.id]: 'yes' as const }
                            setDraftProgress(next)
                            pushParams({ [item.id]: 'yes', page: '1' })
                          }}
                          className={`px-3 py-1 text-xs font-bold rounded-md transition-all ${
                            currentValue === 'yes'
                              ? 'bg-emerald-500 text-white shadow-sm'
                              : 'text-gray-400 hover:text-gray-600'
                          }`}
                        >
                          Ja
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = { ...draftProgress, [item.id]: 'no' as const }
                            setDraftProgress(next)
                            pushParams({ [item.id]: 'no', page: '1' })
                          }}
                          className={`px-3 py-1 text-xs font-bold rounded-md transition-all ${
                            currentValue === 'no'
                              ? 'bg-rose-500 text-white shadow-sm'
                              : 'text-gray-400 hover:text-gray-600'
                          }`}
                        >
                          Nein
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <select
            value={draftCountry}
            onChange={(e) => {
              const val = e.target.value
              setDraftCountry(val)
              pushParams({ country: val === 'all' ? undefined : val, page: '1' })
            }}
            className="px-3 py-2 border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 min-w-[120px] text-gray-900 font-medium text-sm"
          >
            <option value="all">Alle Länder</option>
            {uniqueCountries.map(c => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>

          <select
            value={draftInvoiceFilter}
            onChange={(e) => {
              const val = e.target.value
              setDraftInvoiceFilter(val)
              pushParams({ invoiceFilter: val === 'all' ? undefined : val, page: '1' })
            }}
            className="px-3 py-2 border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 min-w-[150px] text-gray-900 font-medium text-sm"
          >
            <option value="all">Alle Rechnungen</option>
            <option value="with_invoice">Mit Rechnung</option>
            <option value="without_invoice">Ohne Rechnung</option>
          </select>

          <select
            value={draftDateType}
            onChange={(e) => {
              const val = e.target.value
              setDraftDateType(val)
              pushParams({ dateType: val, page: '1' })
            }}
            className="px-3 py-2 border border-slate-200 rounded-lg bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500 min-w-[150px] text-slate-900 font-medium text-sm"
          >
            <option value="purchase">{process.env.NEXT_PUBLIC_APP_VARIANT === 'craft' ? 'Auftragsdatum' : 'Bestelldatum'}</option>
            <option value="invoice">Rechnungsdatum</option>
            <option value="shipping">Versanddatum</option>
          </select>

          <div className="flex items-center gap-2">
            <input
              type="date"
              value={draftFromDate}
              onChange={(e) => {
                const val = e.target.value
                setDraftFromDate(val)
                pushParams({ fromDate: val || undefined, page: '1' })
              }}
              className="px-3 py-2 border border-slate-200 rounded-lg bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500 text-sm text-slate-900 font-medium"
              title="Von Datum"
            />
            <span className="text-gray-400 font-bold">-</span>
            <input
              type="date"
              value={draftToDate}
              onChange={(e) => {
                const val = e.target.value
                setDraftToDate(val)
                pushParams({ page: '1' })
              }}
              className="px-2 py-2 border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 text-sm text-gray-900 font-medium"
              title="Bis Datum"
            />
          </div>

          <div className="ml-auto flex gap-2">
            <button
              onClick={handleResetFilters}
              className="px-4 py-2 text-sm font-semibold text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-md transition-all"
            >
              Zurücksetzen
            </button>
          </div>
        </div>
      </div>

      {/* Archived Orders Notice Banner */}
      {isArchivedView && (
        <div className="my-4 bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-slate-200 text-slate-700 rounded-lg shrink-0">
              <Archive className="w-5 h-5" />
            </div>
            <div>
              <h4 className="text-sm font-semibold text-slate-900">Archivierte Bestellungen</h4>
              <p className="text-xs text-slate-500">Diese Bestellungen sind aus der regulären Übersicht ausgeblendet. Du kannst sie jederzeit wiederherstellen.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setDraftStatus('all')
              pushParams({ status: undefined, page: '1' })
            }}
            className="text-xs font-semibold text-blue-600 hover:text-blue-800 bg-white border border-slate-300 px-3 py-1.5 rounded-lg hover:bg-slate-50 transition-colors shadow-xs shrink-0 cursor-pointer"
          >
            Zurück zur aktiven Übersicht
          </button>
        </div>
      )}

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 overflow-x-auto">
        {totalOrdersCount === 0 ? (
          <div className="p-8 text-center text-gray-500">
            {orders.length === 0 ? 'Noch keine Bestellungen importiert.' : 'Keine Bestellungen entsprechen den Filtern.'}
          </div>
        ) : (
          <table className="min-w-[1100px] w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                <th scope="col" className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">
                  <input
                    type="checkbox"
                    className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    checked={paginatedOrders.length > 0 && paginatedOrders.every(o => selectedIds.has(o.id))}
                    onChange={toggleAll}
                  />
                </th>
                {renderSortableHeader(process.env.NEXT_PUBLIC_APP_VARIANT === 'craft' ? 'Auftragsdatum' : 'Bestelldatum', 'bestelldatum')}
                {renderSortableHeader('Marktplatz', 'marketplace')}
                {renderSortableHeader('Status', 'status')}
                {renderSortableHeader(process.env.NEXT_PUBLIC_APP_VARIANT === 'craft' ? 'Auftragsnummer' : 'Bestellnummer', 'orderNumber')}
                {renderSortableHeader('Kunde', 'kunde')}
                {renderSortableHeader('Land', 'land')}
                {renderSortableHeader('Umsatz', 'umsatz', 'right')}
                {renderSortableHeader('Versanddatum', 'versanddatum')}
                {/* <th scope="col" className="px-3 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wider">Versandstatus</th> */}
                <th scope="col" className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Verlauf</th>
                <th scope="col" className="px-3 py-3 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider sticky right-0 bg-gray-50 shadow-[-4px_0_4px_-2px_rgba(0,0,0,0.05)]">Aktion</th>
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200">
              {paginatedOrders.map((order) => {
                const formattedTotal = new Intl.NumberFormat('de-DE', { style: 'currency', currency: order.currency }).format(order.totalAmount ? Number(order.totalAmount) : 0)
                
                const rawBestellDate = order.marketplacePurchaseDate || order.createdAt
                const formattedBestellDate = formatDate(rawBestellDate, true)

                const rawRechnungsDate = order.invoice?.issuedAt || order.invoice?.createdAt
                const formattedRechnungsDate = order.invoice ? formatDate(rawRechnungsDate, false) : '—'

                const rawVersandDate = order.status === 'shipped' ? order.updatedAt : null
                const formattedVersandDate = formatDate(rawVersandDate, false)
                const shippingInfo = getMarketplaceShippingInfo(order)

                const refundStats = calculateOrderRefundStats(order.items, order.returns);
                const isOrderFullyRefunded = refundStats.isFullyRefunded;
                const isOrderPartiallyRefunded = refundStats.isPartiallyRefunded;

                const canSplitOrder = 
                  order.status !== 'shipped' && 
                  order.status !== 'cancelled' && 
                  !order.invoiceId && 
                  ((order.items?.length || 0) > 1 || (Number(order.items?.[0]?.quantity || 0) > 1));

                const isSelected = selectedIds.has(order.id)
                const isExpanded = expandedIds.has(order.id)
                
                const orderNumber = getOrderNumber(order as any)

                const formatCustomerName = (name: string) => {
                  if (name.length <= 20) return name;
                  return name.match(/.{1,20}(\s|$)/g)?.join('\n') || name;
                };

                const getShippingStatusDetails = (status: string | null | undefined) => {
                  switch (status) {
                    case 'in_preparation': return { icon: '🛠️', text: 'In Vorbereitung', bg: 'bg-slate-50', border: 'border-slate-200' }
                    case 'in_transit': return { icon: '🚚', text: 'Unterwegs', bg: 'bg-blue-50', border: 'border-blue-200' }
                    case 'delivered': return { icon: '✅', text: 'Zugestellt', bg: 'bg-emerald-50', border: 'border-emerald-200' }
                    case 'ready_for_pickup': return { icon: '📬', text: 'Abholbereit', bg: 'bg-amber-50', border: 'border-amber-200' }
                    case 'delayed': return { icon: '⏳', text: 'Zustellung verzögert', bg: 'bg-purple-50', border: 'border-purple-200' }
                    case 'not_possible': return { icon: '🚫', text: 'Zustellung nicht möglich', bg: 'bg-rose-50', border: 'border-rose-200' }
                    case 'returned': return { icon: '🔄', text: 'Retoure', bg: 'bg-slate-50', border: 'border-slate-200' }
                    default: return { icon: '🛠️', text: 'In Vorbereitung', bg: 'bg-slate-50', border: 'border-slate-200' }
                  }
                };

                return (
                  <Fragment key={order.id}>
                    <tr 
                      className={`group hover:bg-gray-50 transition-colors cursor-pointer ${isSelected ? 'bg-blue-50 hover:bg-blue-100/50' : ''}`}
                      onClick={() => toggleExpand(order.id)}
                    >
                      <td className="px-3 py-4 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          checked={isSelected}
                          onChange={() => toggleOne(order.id)}
                        />
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap text-sm text-gray-500" suppressHydrationWarning>
                        {formattedBestellDate}
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap">
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium capitalize" 
                          style={getMarketplaceBadgeStyle(formatMarketplaceName(order.marketplace, order.shippingCountry))}>
                          {formatMarketplaceName(order.marketplace, order.shippingCountry)}
                        </span>
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap">
                        {isOrderFullyRefunded ? (
                          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium capitalize bg-red-100 text-red-800">
                            Erstattet
                          </span>
                        ) : isOrderPartiallyRefunded ? (
                          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium capitalize bg-orange-100 text-orange-800">
                            Teilerstattet
                          </span>
                        ) : (
                          <div className="flex flex-col gap-1 items-start">
                            <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium capitalize ${
                              getDisplayStatus(order.status) === 'pending' ? 'bg-yellow-100 text-yellow-800' :
                              getDisplayStatus(order.status) === 'processing' ? 'bg-blue-100 text-blue-800' :
                              getDisplayStatus(order.status) === 'later_shipment' ? 'bg-purple-100 text-purple-800' :
                              getDisplayStatus(order.status) === 'shipped' ? 'bg-green-100 text-green-800' :
                              'bg-gray-100 text-gray-800'
                            }`}>
                              {getDisplayStatus(order.status) === 'later_shipment' ? 'Späterer Versand' : getDisplayStatus(order.status)}
                            </span>
                            {order.marketplaceConfirmationStatus === 'failed' && (
                              <span 
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-300 shadow-xs cursor-help"
                                title={order.marketplaceConfirmationError || 'Marktplatz-Übertragung fehlgeschlagen'}
                              >
                                <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                                Nicht bestätigt
                              </span>
                            )}
                            {order.isArchived && (
                              <span 
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-300 shadow-xs"
                                title="Bestellung ist archiviert"
                              >
                                <Archive className="w-3 h-3 text-slate-500 shrink-0" />
                                Archiviert
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap text-sm font-medium text-gray-900 group/order">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-xs font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 px-2.5 py-1 rounded-md">{orderNumber}</span>
                          {Boolean((order.rawPayload as any)?.isSplit) && (
                            <span 
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-purple-700 bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-md"
                              title="Teillieferung (Splittversand)"
                            >
                              <Scissors className="w-3 h-3 rotate-90 text-purple-600" />
                              Teillieferung {(order.rawPayload as any)?.splitPart || 1}
                            </span>
                          )}
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              navigator.clipboard.writeText(orderNumber)
                              showToast('Bestellnummer kopiert', 'success')
                            }}
                            className="p-1 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 opacity-0 group-hover:opacity-100 transition-all focus:opacity-100"
                            title="Bestellnummer kopieren"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                      <td className="px-3 py-4">
                        <div className="font-semibold text-slate-900 text-sm" style={{ whiteSpace: 'pre-line' }}>
                          {/* @ts-ignore */}
                          {formatCustomerName(order.buyerName || order.buyer?.name || 'Unbekannt')}
                        </div>
                        {order.status !== 'shipped' && order.status !== 'cancelled' && (!order.shippingStreet || !order.shippingCity || !order.shippingZip) && (
                          <div className="mt-1">
                            <span 
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-300 shadow-2xs"
                              title="Lieferadresse unvollständig: Straße, PLZ oder Ort fehlen"
                            >
                              <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                              Adresse unvollständig
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap">
                        {(() => {
                          const raw = order.shippingCountry ?? ''
                          const iso3to2: Record<string, string> = {
                            DEU: 'DE', AUT: 'AT', CHE: 'CH', FRA: 'FR', NLD: 'NL',
                            BEL: 'BE', POL: 'PL', CZE: 'CZ', SVK: 'SK', LUX: 'LU',
                            ITA: 'IT', ESP: 'ES', GBR: 'GB', USA: 'US', CHN: 'CN',
                          }
                          const code = raw.length === 3 ? (iso3to2[raw.toUpperCase()] ?? raw.slice(0, 2)) : raw.toUpperCase()
                          return code ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-gray-100 text-gray-600 border border-gray-200 tracking-wide font-mono">
                              {code}
                            </span>
                          ) : <span className="text-gray-300 text-xs">—</span>
                        })()}
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap text-sm font-medium text-gray-900 text-right">
                        {formattedTotal}
                      </td>
                      <td className="px-3 py-4 whitespace-nowrap text-sm text-gray-500" suppressHydrationWarning>
                        {order.status === 'later_shipment' ? (
                          <div className="flex flex-col gap-1 items-start">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                openLaterShipmentModal(order)
                              }}
                              className="group/scheduled inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-800 border border-purple-200 font-semibold text-xs transition-colors cursor-pointer shadow-xs"
                              title="Geplantes Versanddatum bearbeiten"
                            >
                              <Calendar className="w-3.5 h-3.5 text-purple-600 group-hover/scheduled:scale-110 transition-transform" />
                              {(order as any).scheduledShipmentDate ? (
                                <span>{formatDate((order as any).scheduledShipmentDate, false)}</span>
                              ) : (
                                <span className="text-purple-600 italic">Datum festlegen</span>
                              )}
                            </button>
                            <span className="text-[10px] text-purple-500 font-medium pl-1">Späterer Versand</span>
                          </div>
                        ) : order.status === 'shipped' ? (
                          <>
                            <div className="text-slate-900 font-medium">{formattedVersandDate}</div>
                            {order.trackingNumber && (
                              <div className="mt-1 flex items-center gap-1 group/tracking">
                                <a
                                  href={getTrackingUrl(order.trackingNumber)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-100 hover:bg-blue-100 transition-colors text-xs font-semibold font-mono"
                                  onClick={(e) => e.stopPropagation()}
                                  title="Sendungsverfolgung öffnen"
                                >
                                  {order.trackingNumber}
                                  <svg className="w-3 h-3 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                  </svg>
                                </a>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    navigator.clipboard.writeText(order.trackingNumber || '')
                                    showToast('Sendungsnummer kopiert', 'success')
                                  }}
                                  className="p-1 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 opacity-0 group-hover/tracking:opacity-100 transition-all focus:opacity-100"
                                  title="Sendungsnummer kopieren"
                                >
                                  <Copy className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            )}
                          </>
                        ) : shippingInfo.isPreOrder ? (
                          <div className="flex flex-col gap-1 items-start">
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300 shadow-2xs">
                              <Clock className="w-3.5 h-3.5 text-amber-700" />
                              Vorbestellung
                            </span>
                            {shippingInfo.targetDate ? (
                              <span className="text-xs font-medium text-slate-700 pl-0.5">
                                <span className="text-slate-400 text-[11px] font-normal">{shippingInfo.dateType === 'delivery' ? 'Lieferung: ' : 'Versand: '}</span>
                                <span className="font-semibold text-slate-900">{formatDate(shippingInfo.targetDate, false)}</span>
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-400 italic pl-0.5">Termin offen</span>
                            )}
                          </div>
                        ) : shippingInfo.targetDate ? (
                          <div className="flex flex-col gap-0.5 items-start">
                            <div className={`text-xs ${shippingInfo.isOverdue ? 'text-amber-800 font-bold' : 'text-slate-900 font-semibold'}`}>
                              {formatDate(shippingInfo.targetDate, false)}
                            </div>
                            <div className="text-[10px] text-slate-400 font-medium">
                              {shippingInfo.label}
                              {shippingInfo.isOverdue && <span className="ml-1 text-red-500 font-bold">(fällig)</span>}
                            </div>
                          </div>
                        ) : (
                          <span className="text-gray-300 text-xs">—</span>
                        )}
                      </td>
                      {/* <td className="px-3 py-4 whitespace-nowrap text-center">
                        <div className="relative inline-flex group">
                          <span 
                            className={`inline-flex items-center justify-center w-8 h-8 rounded-full text-lg border shadow-sm transition-transform hover:scale-110 cursor-pointer ${getShippingStatusDetails((order as any).shippingStatus).bg} ${getShippingStatusDetails((order as any).shippingStatus).border}`}
                          >
                            {getShippingStatusDetails((order as any).shippingStatus).icon}
                          </span>
                          <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2.5 py-1.5 bg-slate-800 text-white text-xs font-medium rounded opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-10 shadow-lg">
                            {getShippingStatusDetails((order as any).shippingStatus).text}
                            <svg className="absolute text-slate-800 h-2 w-full left-0 top-full" x="0px" y="0px" viewBox="0 0 255 255" xmlSpace="preserve"><polygon className="fill-current" points="0,0 127.5,127.5 255,0"/></svg>
                          </div>
                        </div>
                      </td> */}
                      <td className="px-3 py-4 whitespace-nowrap text-sm text-gray-500">
                        {renderOrderProgress(order, customMiraklIntegrations)}
                      </td>
                      <td className={`px-3 py-4 whitespace-nowrap text-right text-sm font-medium sticky right-0 transition-colors shadow-[-4px_0_4px_-2px_rgba(0,0,0,0.05)] ${
                        openMenuOrderId === order.id ? 'z-50 shadow-2xl' : 'z-10'
                      } ${
                        isSelected 
                          ? 'bg-blue-50 group-hover:bg-blue-100/50' 
                          : 'bg-white group-hover:bg-gray-50'
                      }`} onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-2 relative">
                          {/* Menu Toggle Button */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleMenu(order.id, e.currentTarget)
                            }}
                            className="order-row-menu-btn text-slate-400 hover:text-slate-600 hover:bg-slate-100 p-1.5 rounded-lg transition-colors"
                            title="Aktionen"
                          >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <circle cx="12" cy="12" r="1.5" strokeWidth="2" />
                              <circle cx="6" cy="12" r="1.5" strokeWidth="2" />
                              <circle cx="18" cy="12" r="1.5" strokeWidth="2" />
                            </svg>
                          </button>

                          {/* Archive / Restore Button */}
                          {order.isArchived ? (
                            <button
                              onClick={() => handleUnarchive(order.id)}
                              className="text-emerald-600 hover:text-emerald-800 transition-colors p-1.5 rounded-lg hover:bg-emerald-50"
                              title="Aus Archiv wiederherstellen"
                            >
                              <ArchiveRestore className="w-5 h-5" />
                            </button>
                          ) : (
                            <button
                              onClick={() => handleArchive(order.id)}
                              className="text-slate-400 hover:text-slate-700 transition-colors p-1.5 rounded-lg hover:bg-slate-100"
                              title="Bestellung archivieren"
                            >
                              <Archive className="w-5 h-5" />
                            </button>
                          )}

                          {/* Dropdown Menu Portal */}
                          {openMenuOrderId === order.id && menuPosition && typeof document !== 'undefined' && createPortal(
                            <div
                              className={`order-row-menu-dropdown fixed w-72 overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-2xl z-[9999] flex flex-col py-1 animate-in fade-in duration-150 custom-scrollbar ${
                                menuPosition.bottom !== undefined ? 'slide-in-from-bottom-2' : 'slide-in-from-top-2'
                              }`}
                              style={{
                                top: menuPosition.top !== undefined ? `${menuPosition.top}px` : undefined,
                                bottom: menuPosition.bottom !== undefined ? `${menuPosition.bottom}px` : undefined,
                                left: `${menuPosition.left}px`,
                                maxHeight: menuPosition.maxHeight !== undefined ? `${menuPosition.maxHeight}px` : 'calc(100vh - 24px)',
                              }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              {/* 1. Lieferschein öffnen */}
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuOrderId(null)
                                  setMenuPosition(null)
                                  window.open(`/api/orders/${order.id}/delivery-note`, '_blank')
                                }}
                                className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                              >
                                <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" /></svg>
                                Lieferschein öffnen
                              </button>

                              {/* 2. Rechnung öffnen */}
                              {order.invoiceId ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleOpenInvoice(order.invoiceId!)
                                  }}
                                  disabled={loadingInvoiceId === order.invoiceId}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-blue-700 hover:bg-blue-50/50 transition-colors disabled:opacity-50 whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                                  {loadingInvoiceId === order.invoiceId ? 'Rechnung lädt...' : 'Rechnung öffnen'}
                                </button>
                              ) : (
                                <span className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-400 bg-slate-50/30 cursor-not-allowed select-none whitespace-nowrap">
                                  <svg className="w-4 h-4 text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                                  Rechnung öffnen
                                </span>
                              )}

                              {/* 3. Rechnung generieren / abrufen oder stornieren & neu erstellen */}
                              {order.invoiceId ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    setReissueInvoiceModal(order)
                                  }}
                                  className={`flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm transition-colors whitespace-nowrap ${
                                    order.invoice?.status === 'cancelled'
                                      ? 'text-emerald-700 hover:bg-emerald-50/70'
                                      : 'text-amber-700 hover:bg-amber-50/70'
                                  }`}
                                >
                                  {order.invoice?.status === 'cancelled' ? (
                                    <>
                                      <FilePlus2 className="w-4 h-4 text-emerald-600" />
                                      Neue Rechnung erstellen
                                    </>
                                  ) : (
                                    <>
                                      <FileX2 className="w-4 h-4 text-amber-600" />
                                      Rechnung stornieren / neu erstellen
                                    </>
                                  )}
                                </button>
                              ) : !getOrderNoInvoiceReason(order) ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleSingleOrderInvoice(order.id)
                                  }}
                                  disabled={isGeneratingInvoices}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v3m0 0v3m0-3h3m-3 0H9m12 0a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                  Rechnung generieren/abrufen
                                </button>
                              ) : (
                                <span className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-400 bg-slate-50/30 cursor-not-allowed select-none whitespace-nowrap">
                                  <svg className="w-4 h-4 text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v3m0 0v3m0-3h3m-3 0H9m12 0a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                  Keine Rechnung erforderlich
                                </span>
                              )}

                              <div className="border-t border-slate-100 my-1"></div>

                              {/* 4. DHL-Label erstellen */}
                              {dhlConfig ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleSingleOrderDhl(order)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
                                  {order.status === 'shipped' ? 'DHL-Ersatzlabel erstellen' : 'DHL-Label erstellen'}
                                </button>
                              ) : (
                                <span className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-400 bg-slate-50/30 cursor-not-allowed select-none whitespace-nowrap" title="DHL nicht konfiguriert">
                                  <svg className="w-4 h-4 text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
                                  DHL-Label erstellen
                                </span>
                              )}

                              {/* 4.1 DHL-Retourenlabel erstellen */}
                              {dhlConfig && (
                                <button
                                  type="button"
                                  onClick={() => openDhlReturnLabelModal(order)}
                                  disabled={isGeneratingReturnLabelId === order.id}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-amber-800 hover:bg-amber-50 transition-colors disabled:opacity-50 whitespace-nowrap font-medium"
                                >
                                  {isGeneratingReturnLabelId === order.id ? (
                                    <svg className="w-4 h-4 animate-spin text-amber-600" fill="none" viewBox="0 0 24 24">
                                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
                                    </svg>
                                  ) : (
                                    <RefreshCw className="w-4 h-4 text-amber-600" />
                                  )}
                                  {order.returnTrackingNumber ? 'DHL-Retourenlabel erneut erstellen' : 'DHL-Retourenlabel erstellen'}
                                </button>
                              )}

                              {/* 5. Hermes-Label erstellen */}
                              {order.marketplace === 'otto' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    setShowOttoRefundModal(order)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                  Otto Teilerstattung
                                </button>
                              )}
                              {formatMarketplaceName(order.marketplace, order.shippingCountry).toLowerCase().includes('decathlon') && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    setShowDecathlonRefundModal(order)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                  Decathlon Teilerstattung
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuOrderId(null)
                                  setMenuPosition(null)
                                  handleSingleOrderHermes(order)
                                }}
                                className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                              >
                                <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
                                {order.status === 'shipped' ? 'Hermes-Ersatzlabel erstellen' : 'Hermes-Label erstellen'}
                              </button>

                              {/* DPD-Label erstellen */}
                              {hasDpdIntegration && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleSingleOrderDpd(order)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                                >
                                  <span className="w-4 h-4 bg-red-600 text-white rounded flex items-center justify-center font-black text-[9px]">D</span>
                                  {order.status === 'shipped' ? 'DPD-Ersatzlabel erstellen' : 'DPD-Label erstellen'}
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuOrderId(null)
                                  setMenuPosition(null)
                                  handleOpenRefundItems(order)
                                }}
                                className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                              >
                                <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                Retourenerstattung
                              </button>

                              {/* 6. Manuell versenden */}
                              {order.status !== 'shipped' ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    setShowManualShipModal(order)
                                    setManualTrackingNumber(order.trackingNumber || '')
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-emerald-700 hover:bg-emerald-50/50 transition-colors whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-emerald-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" /></svg>
                                  Manuell versenden
                                </button>
                              ) : (
                                <span className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-400 bg-slate-50/30 cursor-not-allowed select-none whitespace-nowrap">
                                  <svg className="w-4 h-4 text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" /></svg>
                                  Manuell versenden
                                </span>
                              )}

                              {order.marketplace !== 'manual' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleRetryMarketplaceConfirmation(order)
                                  }}
                                  disabled={retryingConfirmationOrderId === order.id}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-amber-700 hover:bg-amber-50/50 transition-colors whitespace-nowrap disabled:opacity-50"
                                >
                                  {retryingConfirmationOrderId === order.id ? (
                                    <RefreshCw className="w-4 h-4 animate-spin text-amber-600" />
                                  ) : (
                                    <RotateCcw className="w-4 h-4 text-amber-600" />
                                  )}
                                  Marktplatz-Bestätigung wiederholen
                                </button>
                              )}

                              {order.marketplace !== 'manual' && order.marketplaceConfirmationStatus === 'failed' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleMarkMarketplaceConfirmationAsConfirmed(order.id)
                                  }}
                                  disabled={markingConfirmedOrderId === order.id}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-emerald-700 hover:bg-emerald-50/50 transition-colors whitespace-nowrap disabled:opacity-50"
                                >
                                  {markingConfirmedOrderId === order.id ? (
                                    <RefreshCw className="w-4 h-4 animate-spin text-emerald-600" />
                                  ) : (
                                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                                  )}
                                  Auf Marktplatz als bestätigt markieren
                                </button>
                              )}

                              <div className="border-t border-slate-100 my-1"></div>

                              {/* 7. Status updates: Versand auf später / Zurück zu Pending */}
                              {order.status === 'pending' ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    openLaterShipmentModal(order)
                                  }}
                                  disabled={isUpdatingStatus === order.id}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-purple-700 hover:bg-purple-50 transition-colors disabled:opacity-50 whitespace-nowrap"
                                >
                                  <Clock className="w-4 h-4 text-purple-500" />
                                  Versand auf später
                                </button>
                              ) : order.status === 'later_shipment' ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpenMenuOrderId(null)
                                      setMenuPosition(null)
                                      openLaterShipmentModal(order)
                                    }}
                                    disabled={isUpdatingStatus === order.id}
                                    className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-purple-700 hover:bg-purple-50 transition-colors disabled:opacity-50 whitespace-nowrap"
                                  >
                                    <Calendar className="w-4 h-4 text-purple-500" />
                                    Versandtermin bearbeiten
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpenMenuOrderId(null)
                                      setMenuPosition(null)
                                      handleStatusUpdate(order.id, 'pending')
                                    }}
                                    disabled={isUpdatingStatus === order.id}
                                    className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-yellow-700 hover:bg-yellow-50 transition-colors disabled:opacity-50 whitespace-nowrap"
                                  >
                                    <svg className="w-4 h-4 text-yellow-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                                    Zurück zu Pending
                                  </button>
                                </>
                              ) : order.status === 'processing' ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleStatusUpdate(order.id, 'pending')
                                  }}
                                  disabled={isUpdatingStatus === order.id}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-yellow-700 hover:bg-yellow-50 transition-colors disabled:opacity-50 whitespace-nowrap"
                                >
                                  <svg className="w-4 h-4 text-yellow-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                                  Zurück zu Pending
                                </button>
                              ) : (
                                <span className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-400 bg-slate-50/30 cursor-not-allowed select-none whitespace-nowrap">
                                  <Clock className="w-4 h-4 text-slate-300" />
                                  Versand auf später
                                </span>
                              )}

                              {/* Splittversand / Bestellung aufteilen */}
                              {canSplitOrder && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    setSplitOrderModal(order)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-indigo-700 hover:bg-indigo-50/50 transition-colors whitespace-nowrap"
                                >
                                  <Scissors className="w-4 h-4 text-indigo-500 rotate-90" />
                                  Bestellung aufteilen (Splittversand)
                                </button>
                              )}

                              <div className="border-t border-slate-100 my-1"></div>

                              {order.status !== 'cancelled' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    setCancelOrderModal(order)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-red-600 hover:bg-red-50 transition-colors whitespace-nowrap"
                                >
                                  <XCircle className="w-4 h-4 text-red-500" />
                                  Bestellung stornieren
                                </button>
                              )}

                              {/* 8. Bestellung archivieren / wiederherstellen */}
                              {order.isArchived ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleUnarchive(order.id)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-emerald-700 hover:bg-emerald-50 transition-colors whitespace-nowrap"
                                >
                                  <ArchiveRestore className="w-4 h-4 text-emerald-600" />
                                  Aus Archiv wiederherstellen
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuOrderId(null)
                                    setMenuPosition(null)
                                    handleArchive(order.id)
                                  }}
                                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-slate-700 hover:bg-slate-100 transition-colors whitespace-nowrap"
                                >
                                  <Archive className="w-4 h-4 text-slate-500" />
                                  Bestellung archivieren
                                </button>
                              )}
                            </div>,
                            document.body
                          )}
                        </div>
                      </td>
                    </tr>
                    
                    {isExpanded && (
                      <tr className="bg-gray-50 border-t border-b border-gray-100">
                        <td colSpan={11} className="px-6 py-6">
                          {order.marketplaceConfirmationStatus === 'failed' && (
                            <div className="mb-6 p-4 bg-amber-50/90 border border-amber-300 rounded-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm">
                              <div className="flex items-start gap-3">
                                <AlertTriangle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
                                <div>
                                  <div className="text-sm font-bold text-amber-950">
                                    Marktplatz-Übertragung fehlgeschlagen
                                  </div>
                                  <div className="text-xs text-amber-900 mt-0.5 max-w-2xl font-mono">
                                    {order.marketplaceConfirmationError || 'Die Sendung wurde lokal erstellt, konnte aber noch nicht an den Marktplatz übermittelt werden. Die Bestellung ist auf dem Marktplatz weiterhin offen.'}
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleMarkMarketplaceConfirmationAsConfirmed(order.id)
                                  }}
                                  disabled={markingConfirmedOrderId === order.id}
                                  className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold rounded-lg border border-amber-300 shadow-xs transition-all flex items-center gap-1.5 shrink-0 disabled:opacity-50 cursor-pointer"
                                  title="Bestätigung manuell als erfolgreich markieren, falls die Bestellung bereits direkt im Marktplatz-Portal bestätigt wurde"
                                >
                                  {markingConfirmedOrderId === order.id ? (
                                    <RefreshCw className="w-4 h-4 animate-spin text-slate-600" />
                                  ) : (
                                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                                  )}
                                  Als bestätigt markieren
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleRetryMarketplaceConfirmation(order)
                                  }}
                                  disabled={retryingConfirmationOrderId === order.id}
                                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg shadow-sm transition-all flex items-center gap-2 shrink-0 disabled:opacity-50 cursor-pointer"
                                >
                                  {retryingConfirmationOrderId === order.id ? (
                                    <>
                                      <RefreshCw className="w-4 h-4 animate-spin" />
                                      Übertrage an Marktplatz...
                                    </>
                                  ) : (
                                    <>
                                      <RotateCcw className="w-4 h-4" />
                                      Bestätigung wiederholen
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                            {/* Addresses & Info */}
                            <div>
                              <h4 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-3">Bestelldetails</h4>
                              <div className="space-y-4 text-sm text-gray-700">
                                <div>
                                  <span className="font-medium">System Auftrags-ID:</span>{' '}
                                  <div className="inline-flex items-center gap-2 group/copy">
                                    <span className="text-gray-500">{order.marketplaceOrderId?.startsWith('MAN-NO-ORDER-') ? '–' : order.marketplaceOrderId}</span>
                                    {(order.marketplaceOrderId && !order.marketplaceOrderId.startsWith('MAN-NO-ORDER-')) && (
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          navigator.clipboard.writeText(order.marketplaceOrderId || '')
                                          showToast('ID kopiert', 'success')
                                        }}
                                        className="p-1 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 opacity-0 group-hover/copy:opacity-100 transition-all focus:opacity-100"
                                        title="ID kopieren"
                                      >
                                        <Copy className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                  </div>
                                </div>
                                <div>
                                  <span className="font-medium">{process.env.NEXT_PUBLIC_APP_VARIANT === 'craft' ? 'Auftragsdatum' : 'Bestelldatum'}:</span> <span className="text-gray-500">{formattedBestellDate}</span>
                                </div>
                                {(() => {
                                  const repl = getOrderReplacementDetails(order)
                                  if (!repl.isReplacement) return null
                                  return (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 font-semibold text-xs">
                                        Ersatzlieferung (ohne Rechnung/Umsatz)
                                      </span>
                                      {(repl.replacementForOrderNumber || repl.replacementForOrderId) && (
                                        <span className="text-xs text-gray-500">
                                          für Bestellung {repl.replacementForOrderNumber || repl.replacementForOrderId}
                                        </span>
                                      )}
                                    </div>
                                  )
                                })()}
                                {order.status === 'later_shipment' ? (
                                  <div className="flex items-center gap-2">
                                    <span className="font-medium text-purple-900">Geplanter Versand:</span>
                                    {(order as any).scheduledShipmentDate ? (
                                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-purple-50 text-purple-700 font-bold text-xs border border-purple-200">
                                        <Calendar className="w-3.5 h-3.5 text-purple-500" />
                                        {formatDate((order as any).scheduledShipmentDate, false)}
                                      </span>
                                    ) : (
                                      <span className="text-purple-600 italic text-xs">Nicht festgelegt</span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        openLaterShipmentModal(order)
                                      }}
                                      className="text-xs text-purple-600 hover:text-purple-800 underline font-semibold ml-1 cursor-pointer"
                                    >
                                      Bearbeiten
                                    </button>
                                  </div>
                                ) : order.status === 'shipped' ? (
                                  <div>
                                    <span className="font-medium">Versanddatum:</span> <span className="text-gray-500">{formattedVersandDate}</span>
                                  </div>
                                ) : (
                                  <div>
                                    <span className="font-medium">Marktplatz-Termin:</span>{' '}
                                    {shippingInfo.targetDate ? (
                                      <span className="inline-flex items-center gap-1.5 text-gray-700">
                                        <span className="font-semibold text-slate-900">{formatDate(shippingInfo.targetDate, false)}</span>
                                        <span className="text-xs text-gray-400">({shippingInfo.label})</span>
                                        {shippingInfo.isPreOrder && (
                                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                                            <Clock className="w-3 h-3 text-amber-700" />
                                            Vorbestellung
                                          </span>
                                        )}
                                      </span>
                                    ) : (
                                      <span className="text-gray-400">—</span>
                                    )}
                                  </div>
                                )}
                                <div>
                                  <span className="font-medium">Rechnungsdatum:</span>{' '}
                                  <span className="text-gray-500">{formattedRechnungsDate}</span>
                                  {order.invoice?.invoiceNumber && (
                                    <span className="ml-2 inline-flex items-center gap-1.5">
                                      <span className="font-mono text-xs text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded">
                                        {order.invoice.invoiceNumber}
                                      </span>
                                      {order.invoice.status === 'cancelled' && (
                                        <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-red-100 text-red-700 border border-red-200 text-[11px] font-bold">
                                          Storniert
                                        </span>
                                      )}
                                    </span>
                                  )}
                                </div>
                                {Boolean((order.rawPayload as any)?.manualMetadata?.recipientVatId) && (
                                  <div>
                                    <span className="font-medium">Kunden-USt-IdNr.:</span>{' '}
                                    <span className="font-mono text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded">
                                      {(order.rawPayload as any).manualMetadata.recipientVatId}
                                    </span>
                                  </div>
                                )}
                                <div>
                                  <span className="font-medium">MwSt. (Gesamt):</span> <span className="text-gray-500">{new Intl.NumberFormat('de-DE', { style: 'currency', currency: order.currency }).format(order.taxAmount ? Number(order.taxAmount) : 0)}</span>
                                </div>
                                <div>
                                  <span className="font-medium">Gesamtbetrag (Brutto):</span> <span className="text-gray-900 font-bold">{new Intl.NumberFormat('de-DE', { style: 'currency', currency: order.currency }).format(order.totalAmount ? Number(order.totalAmount) : 0)}</span>
                                </div>
                                <div>
                                  <span className="font-medium">Dokumente:</span>
                                  <div className="flex flex-wrap gap-2 mt-1">
                                    <button 
                                      onClick={() => window.open(`/api/orders/${order.id}/delivery-note`, '_blank')}
                                      className="inline-flex items-center gap-1.5 px-3 py-1 bg-white border border-gray-200 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 transition-all shadow-sm"
                                    >
                                      <svg className="w-3.5 h-3.5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" /></svg>
                                      Lieferschein öffnen
                                    </button>

                                    {/* @ts-ignore */}
                                    {order.invoiceId && (
                                      <>
                                        <button 
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            handleOpenInvoice(order.invoiceId!)
                                          }}
                                          disabled={loadingInvoiceId === order.invoiceId}
                                          className="inline-flex items-center gap-1.5 px-3 py-1 bg-blue-50 border border-blue-200 rounded-lg text-xs font-bold text-blue-700 hover:bg-blue-100 transition-all shadow-sm disabled:opacity-50"
                                        >
                                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                                          {loadingInvoiceId === order.invoiceId
                                            ? 'Lädt...'
                                            : order.invoice?.status === 'cancelled'
                                              ? 'Stornierte RG öffnen'
                                              : 'Rechnung öffnen'}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            setReissueInvoiceModal(order)
                                          }}
                                          className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold transition-all shadow-sm border ${
                                            order.invoice?.status === 'cancelled'
                                              ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                                              : 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100'
                                          }`}
                                          title={
                                            order.invoice?.status === 'cancelled'
                                              ? 'Neue Rechnung für diese Bestellung erstellen (z.B. B2B mit USt-IdNr.)'
                                              : 'Nur Rechnung stornieren (ohne Erstattung) und optional direkt neu erstellen (z.B. B2B mit USt-IdNr.)'
                                          }
                                        >
                                          {order.invoice?.status === 'cancelled' ? (
                                            <>
                                              <FilePlus2 className="w-3.5 h-3.5 text-emerald-600" />
                                              Neue Rechnung erstellen
                                            </>
                                          ) : (
                                            <>
                                              <FileX2 className="w-3.5 h-3.5 text-amber-600" />
                                              Rechnung stornieren / neu erstellen
                                            </>
                                          )}
                                        </button>
                                      </>
                                    )}

                                    {order.status === 'pending' && (
                                      <button 
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          openLaterShipmentModal(order)
                                        }}
                                        disabled={isUpdatingStatus === order.id}
                                        className="inline-flex items-center gap-1.5 px-3 py-1 bg-purple-50 border border-purple-200 rounded-lg text-xs font-bold text-purple-700 hover:bg-purple-100 transition-all shadow-sm disabled:opacity-50"
                                      >
                                        <Clock className="w-3.5 h-3.5 text-purple-500" />
                                        {isUpdatingStatus === order.id ? 'Lädt...' : 'Versand auf später'}
                                      </button>
                                    )}

                                    {order.status === 'later_shipment' && (
                                      <>
                                        <button 
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            openLaterShipmentModal(order)
                                          }}
                                          className="inline-flex items-center gap-1.5 px-3 py-1 bg-purple-50 border border-purple-200 rounded-lg text-xs font-bold text-purple-700 hover:bg-purple-100 transition-all shadow-sm"
                                        >
                                          <Calendar className="w-3.5 h-3.5 text-purple-500" />
                                          Versandtermin ändern
                                        </button>
                                        <button 
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            handleStatusUpdate(order.id, 'pending')
                                          }}
                                          disabled={isUpdatingStatus === order.id}
                                          className="inline-flex items-center gap-1.5 px-3 py-1 bg-yellow-50 border border-yellow-200 rounded-lg text-xs font-bold text-yellow-700 hover:bg-yellow-100 transition-all shadow-sm disabled:opacity-50"
                                        >
                                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                                          {isUpdatingStatus === order.id ? 'Lädt...' : 'Zurück zu Pending'}
                                        </button>
                                      </>
                                    )}

                                    {order.status === 'processing' && (
                                      <button 
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          handleStatusUpdate(order.id, 'pending')
                                        }}
                                        disabled={isUpdatingStatus === order.id}
                                        className="inline-flex items-center gap-1.5 px-3 py-1 bg-yellow-50 border border-yellow-200 rounded-lg text-xs font-bold text-yellow-700 hover:bg-yellow-100 transition-all shadow-sm disabled:opacity-50"
                                      >
                                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                                        {isUpdatingStatus === order.id ? 'Lädt...' : 'Zurück zu Pending'}
                                      </button>
                                    )}

                                    {order.status !== 'shipped' && (
                                      <button 
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          setShowManualShipModal(order)
                                          setManualTrackingNumber(order.trackingNumber || '')
                                        }}
                                        className="inline-flex items-center gap-1.5 px-3 py-1 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-bold text-emerald-700 hover:bg-emerald-100 transition-all shadow-sm"
                                      >
                                        <svg className="w-3.5 h-3.5 text-emerald-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
                                        </svg>
                                        Manuell versenden
                                      </button>
                                    )}
                                  </div>
                                </div>

                                <div className="mt-4">
                                  <span className="font-medium">Ersatzlabels & Erstattungen:</span>
                                  <div className="flex flex-wrap gap-2 mt-1">
                                    {dhlConfig && (
                                      <>
                                        <button 
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            handleSingleOrderDhl(order)
                                          }}
                                          className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100 transition-all shadow-sm"
                                        >
                                          <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
                                          {order.status === 'shipped' ? 'DHL-Ersatzlabel' : 'DHL-Label'}
                                        </button>
                                        <button 
                                          disabled={isGeneratingReturnLabelId === order.id}
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            openDhlReturnLabelModal(order)
                                          }}
                                          className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-50 border border-amber-200 rounded-lg text-xs font-bold text-amber-800 hover:bg-amber-100 transition-all shadow-sm disabled:opacity-50"
                                          title={order.returnLabelUrl ? "DHL-Retourenlabel erneut erstellen" : "DHL-Retourenlabel erstellen"}
                                        >
                                          {isGeneratingReturnLabelId === order.id ? (
                                            <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-600" />
                                          ) : (
                                            <RotateCcw className="w-3.5 h-3.5 text-amber-600" />
                                          )}
                                          {order.returnLabelUrl ? 'DHL-Retoure erneut' : 'DHL-Retourenlabel'}
                                        </button>
                                      </>
                                    )}

                                    {order.marketplace === 'otto' && (
                                      <button 
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          setShowOttoRefundModal(order)
                                        }}
                                        className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100 transition-all shadow-sm"
                                      >
                                        <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                        OTTO Teilerstattung
                                      </button>
                                    )}
                                    {formatMarketplaceName(order.marketplace, order.shippingCountry).toLowerCase().includes('decathlon') && (
                                      <button 
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          setShowDecathlonRefundModal(order)
                                        }}
                                        className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100 transition-all shadow-sm"
                                      >
                                        <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                        Decathlon Teilerstattung
                                      </button>
                                    )}

                                    <button 
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        handleSingleOrderHermes(order)
                                      }}
                                      className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100 transition-all shadow-sm"
                                    >
                                      <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
                                      {order.status === 'shipped' ? 'Hermes-Ersatzlabel' : 'Hermes-Label'}
                                    </button>

                                    {hasDpdIntegration && (
                                      <button 
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          handleSingleOrderDpd(order)
                                        }}
                                        className="inline-flex items-center gap-1.5 px-3 py-1 bg-red-50 border border-red-200 rounded-lg text-xs font-bold text-red-700 hover:bg-red-100 transition-all shadow-sm"
                                      >
                                        <span className="w-3.5 h-3.5 bg-red-600 text-white rounded flex items-center justify-center font-black text-[8px]">D</span>
                                        {order.status === 'shipped' ? 'DPD-Ersatzlabel' : 'DPD-Label'}
                                      </button>
                                    )}

                                    <button 
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        handleOpenRefundItems(order)
                                      }}
                                      className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100 transition-all shadow-sm"
                                    >
                                      <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                      Retourenerstattung
                                    </button>
                                  </div>
                                </div>
                                {/* Weight display - now enabled after DB migration */}
                                <div>
                                  <span className="font-medium">Gesamtgewicht:</span> <span className="text-gray-500">{order.totalWeight ? `${Number(order.totalWeight).toFixed(3)} kg` : 'Nicht hinterlegt'}</span>
                                </div>
                                {order.trackingNumber && (
                                  <div>
                                    <span className="font-medium">Sendungsnummer:</span>{' '}
                                    <div className="inline-flex items-center gap-2 group/copy-tracking">
                                      <a
                                        href={getTrackingUrl(order.trackingNumber)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-blue-600 hover:text-blue-800 hover:underline inline-flex items-center gap-1 font-mono font-medium"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        {order.trackingNumber}
                                        <svg className="w-3.5 h-3.5 text-blue-500 inline-block" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                        </svg>
                                      </a>
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          navigator.clipboard.writeText(order.trackingNumber || '')
                                          showToast('Sendungsnummer kopiert', 'success')
                                        }}
                                        className="p-1 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 opacity-0 group-hover/copy-tracking:opacity-100 transition-all focus:opacity-100"
                                        title="Sendungsnummer kopieren"
                                      >
                                        <Copy className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  </div>
                                )}
                                {order.labelUrl && (
                                  <div>
                                    <span className="font-medium">Versandetikett:</span> 
                                    <button 
                                      onClick={() => openLabel(order.id, 'labelUrl')}
                                      disabled={isOpeningLabel}
                                      className="ml-2 text-blue-600 hover:text-blue-800 underline inline-flex items-center gap-1 disabled:opacity-50"
                                    >
                                      Label öffnen
                                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" /></svg>
                                    </button>
                                    <span className="text-xs text-gray-400 ml-2">
                                      {(() => {
                                        const date = new Date(order.updatedAt)
                                        const dateStr = date.toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })
                                        const timeStr = date.toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })
                                        return `(erstellt am ${dateStr} um ${timeStr} Uhr)`
                                      })()}
                                    </span>
                                  </div>
                                )}
                                {order.returnTrackingNumber && (
                                  <div>
                                    <span className="font-medium">Retouren-Nr:</span>{' '}
                                    <div className="inline-flex items-center gap-2 group/copy-return">
                                      <a
                                        href={getTrackingUrl(order.returnTrackingNumber)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-blue-600 hover:text-blue-800 hover:underline inline-flex items-center gap-1 font-mono font-medium"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        {order.returnTrackingNumber}
                                        <svg className="w-3.5 h-3.5 text-blue-500 inline-block" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                        </svg>
                                      </a>
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          navigator.clipboard.writeText(order.returnTrackingNumber || '')
                                          showToast('Retouren-Nr kopiert', 'success')
                                        }}
                                        className="p-1 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 opacity-0 group-hover/copy-return:opacity-100 transition-all focus:opacity-100"
                                        title="Retouren-Nr kopieren"
                                      >
                                        <Copy className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  </div>
                                )}
                                {order.returnLabelUrl && (
                                  <div>
                                    <button 
                                      onClick={() => openLabel(order.id, 'returnLabelUrl')}
                                      disabled={isOpeningLabel}
                                      className="ml-2 text-blue-600 hover:text-blue-800 underline inline-flex items-center gap-1 disabled:opacity-50"
                                    >
                                      Retoure öffnen
                                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" /></svg>
                                    </button>
                                  </div>
                                )}
                                <div className="pt-2">
                                  <span className="font-medium block mb-1">Interne Notiz zur Bestellung:</span>
                                  <div className="relative">
                                    <textarea
                                      className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-2 pb-9 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500 bg-amber-50/30 min-h-[70px]"
                                      placeholder="Z.B. Achtung nicht erstatten Umtausch versendet..."
                                      value={editNotes[order.id] ?? ''}
                                      onChange={(e) => setEditNotes(prev => ({ ...prev, [order.id]: e.target.value }))}
                                      onBlur={() => handleNoteBlur(order.id)}
                                    />
                                    <button 
                                      onClick={() => handleNoteBlur(order.id)}
                                      className="absolute bottom-2 right-2 px-2.5 py-1 bg-white border border-gray-300 rounded text-xs font-bold text-gray-700 hover:bg-gray-50 hover:text-blue-600 transition-all shadow-sm flex items-center gap-1"
                                    >
                                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" /></svg>
                                      Speichern
                                    </button>
                                  </div>
                                </div>
                                <div>
                                  {editingBillingAddressId === order.id ? (
                                    <div>
                                      <span className="font-medium">Rechnungsadresse bearbeiten:</span>
                                      <div className="mt-1 space-y-2 bg-white p-3 rounded-md border border-gray-200">
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Name</label>
                                          <input 
                                            type="text" 
                                            value={editBillingName} 
                                            onChange={(e) => setEditBillingName(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                          <div>
                                            <label className="block text-[10px] uppercase font-bold text-gray-400">Firma</label>
                                            <input 
                                              type="text" 
                                              value={editBillingCompany} 
                                              onChange={(e) => setEditBillingCompany(e.target.value)}
                                              className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                            />
                                          </div>
                                          <div>
                                            <label className="block text-[10px] uppercase font-bold text-gray-400">Adresszusatz</label>
                                            <input 
                                              type="text" 
                                              value={editBillingAddressAddition} 
                                              onChange={(e) => setEditBillingAddressAddition(e.target.value)}
                                              className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                            />
                                          </div>
                                        </div>
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Straße & Hausnummer</label>
                                          <input 
                                            type="text" 
                                            value={editBillingStreet} 
                                            onChange={(e) => setEditBillingStreet(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                          <div>
                                            <label className="block text-[10px] uppercase font-bold text-gray-400">PLZ</label>
                                            <input 
                                              type="text" 
                                              value={editBillingZip} 
                                              onChange={(e) => setEditBillingZip(e.target.value)}
                                              className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                            />
                                          </div>
                                          <div>
                                            <label className="block text-[10px] uppercase font-bold text-gray-400">Stadt</label>
                                            <input 
                                              type="text" 
                                              value={editBillingCity} 
                                              onChange={(e) => setEditBillingCity(e.target.value)}
                                              className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                            />
                                          </div>
                                        </div>
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Land (ISO 2)</label>
                                          <input 
                                            type="text" 
                                            value={editBillingCountry} 
                                            onChange={(e) => setEditBillingCountry(e.target.value)}
                                            maxLength={3}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                          <div>
                                            <label className="block text-[10px] uppercase font-bold text-gray-400">E-Mail</label>
                                            <input 
                                              type="email" 
                                              value={editBillingEmail} 
                                              onChange={(e) => setEditBillingEmail(e.target.value)}
                                              className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                            />
                                          </div>
                                          <div>
                                            <label className="block text-[10px] uppercase font-bold text-gray-400">Telefon</label>
                                            <input 
                                              type="text" 
                                              value={editBillingPhone} 
                                              onChange={(e) => setEditBillingPhone(e.target.value)}
                                              className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                            />
                                          </div>
                                        </div>
                                        <div className="flex justify-end gap-2 pt-1">
                                          <button 
                                            onClick={() => setEditingBillingAddressId(null)}
                                            disabled={isUpdatingBillingAddress}
                                            className="text-xs px-2.5 py-1.5 border border-gray-300 hover:bg-gray-50 rounded-md transition-colors"
                                          >
                                            Abbrechen
                                          </button>
                                          <button 
                                            onClick={() => handleSaveBillingAddress(order.id)}
                                            disabled={isUpdatingBillingAddress}
                                            className="text-xs px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-md transition-colors disabled:opacity-50"
                                          >
                                            {isUpdatingBillingAddress ? 'Speichert...' : 'Speichern'}
                                          </button>
                                        </div>
                                      </div>
                                    </div>
                                  ) : (
                                    <div>
                                      <div className="flex items-center justify-between">
                                        <span className="font-medium">Rechnungsadresse:</span>
                                        <button 
                                          onClick={() => startEditingBillingAddress(order)}
                                          className="text-xs text-blue-600 hover:text-blue-800 font-medium flex items-center gap-1 transition-colors"
                                        >
                                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                                          </svg>
                                          Bearbeiten
                                        </button>
                                      </div>
                                      <div className="mt-1 text-gray-600 bg-white p-3 rounded-md border border-gray-200">
                                        {(() => {
                                          const addr = getBillingAddress(order)
                                          if (!addr) return <span>Keine Rechnungsadresse hinterlegt</span>
                                          const billingName = addr.name || order.buyerName || order.buyerEmail
                                          const billingEmail = addr.email || order.buyerEmail
                                          return (
                                            <>
                                              {billingName && <>{billingName}<br/></>}
                                              {addr.company && <>{addr.company}<br/></>}
                                              {addr.addressAddition && <>{addr.addressAddition}<br/></>}
                                              {addr.street}<br/>
                                              {addr.zip} {addr.city}<br/>
                                              {formatCountry(addr.country)}
                                              {billingEmail && billingName !== billingEmail && <><br/>{billingEmail}</>}
                                              {addr.phone && <><br/>{addr.phone}</>}
                                            </>
                                          )
                                        })()}
                                      </div>
                                    </div>
                                  )}
                                </div>
                                 {editingAddressId === order.id ? (
                                  <div>
                                    <span className="font-medium">Lieferadresse bearbeiten:</span>
                                    <div className="mt-1 space-y-2 bg-white p-3 rounded-md border border-gray-200">
                                      <div>
                                        <label className="block text-[10px] uppercase font-bold text-gray-400">Name</label>
                                        <input 
                                          type="text" 
                                          value={editName} 
                                          onChange={(e) => setEditName(e.target.value)}
                                          className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                        />
                                      </div>
                                      <div className="grid grid-cols-2 gap-2">
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Firma</label>
                                          <input 
                                            type="text" 
                                            value={editCompany} 
                                            onChange={(e) => setEditCompany(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Adresszusatz</label>
                                          <input 
                                            type="text" 
                                            value={editAddressAddition} 
                                            onChange={(e) => setEditAddressAddition(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                      </div>
                                      <div>
                                        <label className="block text-[10px] uppercase font-bold text-gray-400">Straße & Hausnummer</label>
                                        <input 
                                          type="text" 
                                          value={editStreet} 
                                          onChange={(e) => setEditStreet(e.target.value)}
                                          className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                        />
                                      </div>
                                      <div className="grid grid-cols-2 gap-2">
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">PLZ</label>
                                          <input 
                                            type="text" 
                                            value={editZip} 
                                            onChange={(e) => setEditZip(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Stadt</label>
                                          <input 
                                            type="text" 
                                            value={editCity} 
                                            onChange={(e) => setEditCity(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                      </div>
                                      <div className="grid grid-cols-2 gap-2">
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Land (ISO 2)</label>
                                          <input 
                                            type="text" 
                                            value={editCountry} 
                                            onChange={(e) => setEditCountry(e.target.value)}
                                            maxLength={3}
                                            className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">
                                            {isUsShippingCountry(editCountry) ? 'US-State (Pflicht)' : 'Bundesland / State'}
                                          </label>
                                          {isUsShippingCountry(editCountry) ? (
                                            <select
                                              value={editState}
                                              onChange={(e) => setEditState(e.target.value)}
                                              className="w-full text-sm bg-white !text-slate-900 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
                                            >
                                              <option value="">– State wählen –</option>
                                              {US_STATE_CODES.map(([code, name]) => (
                                                <option key={code} value={code}>
                                                  {code} – {name}
                                                </option>
                                              ))}
                                            </select>
                                          ) : (
                                            <input
                                              type="text"
                                              value={editState}
                                              onChange={(e) => setEditState(e.target.value)}
                                              placeholder="optional"
                                              maxLength={20}
                                              className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
                                            />
                                          )}
                                        </div>
                                      </div>
                                      <div className="grid grid-cols-2 gap-2">
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">E-Mail</label>
                                          <input 
                                            type="email" 
                                            value={editEmail} 
                                            onChange={(e) => setEditEmail(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                        <div>
                                          <label className="block text-[10px] uppercase font-bold text-gray-400">Telefon</label>
                                          <input 
                                            type="text" 
                                            value={editPhone} 
                                            onChange={(e) => setEditPhone(e.target.value)}
                                            className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                          />
                                        </div>
                                      </div>
                                      <div className="flex justify-end gap-2 pt-1">
                                        <button 
                                          onClick={() => setEditingAddressId(null)}
                                          disabled={isUpdatingAddress}
                                          className="text-xs px-2.5 py-1.5 border border-gray-300 hover:bg-gray-50 rounded-md transition-colors"
                                        >
                                          Abbrechen
                                        </button>
                                        <button 
                                          onClick={() => handleSaveAddress(order.id)}
                                          disabled={isUpdatingAddress}
                                          className="text-xs px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-md transition-colors disabled:opacity-50"
                                        >
                                          {isUpdatingAddress ? 'Speichert...' : 'Speichern'}
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                ) : (
                                  <div>
                                    <div className="flex items-center justify-between">
                                      <span className="font-medium">Lieferadresse:</span>
                                      <button 
                                        onClick={() => startEditingAddress(order)}
                                        className="text-xs text-blue-600 hover:text-blue-800 font-medium flex items-center gap-1 transition-colors"
                                      >
                                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                                        </svg>
                                        Bearbeiten
                                      </button>
                                    </div>
                                    <div className="mt-1 text-gray-600 bg-white p-3 rounded-md border border-gray-200">
                                      {order.shippingName}<br/>
                                      {(order as any).shippingCompany && <>{(order as any).shippingCompany}<br/></>}
                                      {(order as any).shippingAddressAddition && <>{(order as any).shippingAddressAddition}<br/></>}
                                      {order.shippingStreet}<br/>
                                      {order.shippingZip} {order.shippingCity}{resolveShippingState(order) ? `, ${resolveShippingState(order)}` : ''}<br/>
                                      {formatCountry(order.shippingCountry)}
                                      {order.buyerEmail && <><br/>{order.buyerEmail}</>}
                                      {((order as any).shippingPhone || (order as any).buyerPhone) && <><br/>{(order as any).shippingPhone || (order as any).buyerPhone}</>}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>

                            {/* Items List */}
                            <div>
                              <h4 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-3">Bestellte Produkte</h4>
                              <div className="bg-white rounded-md border border-gray-200 overflow-hidden mb-4">
                                <ul className="divide-y divide-gray-200">
                                  {allocateRefundsToOrderItems(order.items || [], refundStats.refundedBySku).map((item) => {
                                    const isFullyRefunded = item.isFullyRefunded;
                                    const isPartiallyRefunded = item.isPartiallyRefunded;
                                    const refundedCount = item.allocatedRefund;

                                    return (
                                      <li key={item.id} className={`p-3 hover:bg-gray-50 flex items-start gap-3 ${isFullyRefunded ? 'opacity-75 bg-red-50/30' : ''}`}>
                                        <div className={`text-xs font-bold px-2 py-1 rounded-md mt-0.5 ${isFullyRefunded ? 'bg-red-100 text-red-700' : 'bg-blue-100 text-blue-700'}`}>
                                          {item.quantity}x
                                        </div>
                                        <div className="flex-1">
                                          <div className="flex flex-wrap items-center gap-2">
                                            <p className={`text-sm font-medium text-gray-900 line-clamp-2 ${isFullyRefunded ? 'line-through text-gray-500' : ''}`}>
                                              {item.title}
                                            </p>
                                            {isFullyRefunded && (
                                              <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700 ring-1 ring-inset ring-red-600/10">
                                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 15v-1a4 4 0 00-4-4H8m0 0l3 3m-3-3l3-3m9 14V5a2 2 0 00-2-2H6a2 2 0 00-2 2v16l4-2 4 2 4-2 4 2z" />
                                                </svg>
                                                Erstattet
                                              </span>
                                            )}
                                            {isPartiallyRefunded && (
                                              <span className="inline-flex items-center gap-1 rounded-full bg-orange-50 px-2 py-0.5 text-xs font-medium text-orange-700 ring-1 ring-inset ring-orange-600/10">
                                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 15v-1a4 4 0 00-4-4H8m0 0l3 3m-3-3l3-3m9 14V5a2 2 0 00-2-2H6a2 2 0 00-2 2v16l4-2 4 2 4-2 4 2z" />
                                                </svg>
                                                Teilerstattet ({refundedCount}x)
                                              </span>
                                            )}
                                          </div>
                                          {(() => {
                                            const itemDateInfo = shippingInfo.itemDates.find(i => i.sku && item.sku && i.sku.toLowerCase() === item.sku.toLowerCase()) || (shippingInfo.itemDates.length === 1 ? shippingInfo.itemDates[0] : null)
                                            return (
                                              <div className="flex flex-wrap items-center gap-2 mt-1">
                                                <span className="text-xs text-gray-500">SKU: {item.sku}</span>
                                                {itemDateInfo?.expectedDeliveryDate && (
                                                  <span className="text-xs text-slate-700 bg-slate-100 px-2 py-0.5 rounded border border-slate-200 font-medium">
                                                    Lieferung bis: {formatDate(itemDateInfo.expectedDeliveryDate, false)}
                                                  </span>
                                                )}
                                                {itemDateInfo?.isPreOrder && (
                                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                                                    <Clock className="w-2.5 h-2.5 text-amber-700" />
                                                    Vorbestellung
                                                  </span>
                                                )}
                                              </div>
                                            )
                                          })()}
                                        </div>
                                        <div className="text-right whitespace-nowrap">
                                          <div className={`text-sm font-medium text-gray-900 ${isFullyRefunded ? 'line-through text-gray-500' : ''}`}>
                                            {new Intl.NumberFormat('de-DE', { style: 'currency', currency: order.currency }).format(Number(item.unitPrice) * Number(item.quantity) * (1 + Number(item.taxRate)))}
                                          </div>
                                          <div className="text-xs text-gray-500 mt-1">
                                            inkl. {Number((Number(item.taxRate || 0) * 100).toFixed(2)).toLocaleString('de-DE')}% MwSt.
                                          </div>
                                        </div>
                                      </li>
                                    )
                                  })}
                                  {(!order.items || order.items.length === 0) && (
                                    <li className="p-4 text-sm text-gray-500 text-center">Keine Produkte gefunden.</li>
                                  )}
                                </ul>
                              </div>
                              <div className="flex justify-end gap-2 flex-wrap">
                                {canSplitOrder && (
                                  <button
                                    type="button"
                                    onClick={() => setSplitOrderModal(order)}
                                    className="text-sm text-indigo-600 hover:text-indigo-800 font-medium px-3 py-1.5 border border-indigo-200 hover:bg-indigo-50 rounded-md transition-colors flex items-center gap-2"
                                  >
                                    <Scissors className="w-4 h-4 text-indigo-500 rotate-90" />
                                    Splittversand / Aufteilen
                                  </button>
                                )}
                                <button
                                  onClick={() => handleOpenRefundItems(order)}
                                  className="text-sm text-orange-600 hover:text-orange-800 font-medium px-3 py-1.5 border border-orange-200 hover:bg-orange-50 rounded-md transition-colors flex items-center gap-2"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M16 15v-1a4 4 0 00-4-4H8m0 0l3 3m-3-3l3-3m9 14V5a2 2 0 00-2-2H6a2 2 0 00-2 2v16l4-2 4 2 4-2 4 2z" />
                                  </svg>
                                  Bestellung erstatten
                                </button>
                                {order.status !== 'cancelled' && (
                                  <button
                                    type="button"
                                    onClick={() => setCancelOrderModal(order)}
                                    className="text-sm text-red-600 hover:text-red-800 font-medium px-3 py-1.5 border border-red-200 hover:bg-red-50 rounded-md transition-colors flex items-center gap-2"
                                  >
                                    <XCircle className="w-4 h-4 text-red-500" />
                                    Bestellung stornieren
                                  </button>
                                )}
                                {order.isArchived ? (
                                  <button
                                    onClick={() => handleUnarchive(order.id)}
                                    className="text-sm text-emerald-700 hover:text-emerald-900 font-medium px-3 py-1.5 border border-emerald-300 hover:bg-emerald-50 rounded-md transition-colors flex items-center gap-2"
                                  >
                                    <ArchiveRestore className="w-4 h-4 text-emerald-600" />
                                    Aus Archiv wiederherstellen
                                  </button>
                                ) : (
                                  <button
                                    onClick={() => handleArchive(order.id)}
                                    className="text-sm text-slate-700 hover:text-slate-900 font-medium px-3 py-1.5 border border-slate-300 hover:bg-slate-100 rounded-md transition-colors flex items-center gap-2"
                                  >
                                    <Archive className="w-4 h-4 text-slate-500" />
                                    Bestellung archivieren
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Pagination Controls */}
      {totalOrdersCount > 0 && (
        <div className="mt-6 flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="text-sm text-gray-500">
            Zeige <span className="font-medium">{(currentPage - 1) * pageSize + 1}</span> bis <span className="font-medium">{Math.min(currentPage * pageSize, totalOrdersCount)}</span> von <span className="font-medium">{totalOrdersCount}</span> Ergebnissen
          </div>
          
          <div className="flex flex-wrap items-center gap-4">
            {/* Page Size Select on Bottom Right */}
            <div className="flex items-center gap-2 bg-gray-50 px-3 py-1.5 rounded-lg border border-gray-100">
              <label htmlFor="pageSizeBottom" className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Zeilen:</label>
              <select
                id="pageSizeBottom"
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value))
                }}
                className="bg-transparent focus:outline-none text-sm text-gray-700 font-bold cursor-pointer"
              >
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
                <option value={999999}>Alle</option>
              </select>
            </div>

            {/* Page Navigation */}
            {totalPages > 1 && (
              <div className="flex gap-2">
                <button
                  onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                  disabled={currentPage === 1}
                  className="px-3 py-1 border border-gray-300 rounded-md bg-white text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Zurück
                </button>
                <div className="flex items-center gap-1">
                  {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                    let pageNum = i + 1
                    if (totalPages > 5 && currentPage > 3) {
                      pageNum = currentPage - 2 + i
                      if (pageNum + (4 - i) > totalPages) {
                        pageNum = totalPages - 4 + i
                      }
                    }
                    if (pageNum <= 0) return null
                    if (pageNum > totalPages) return null

                    return (
                      <button
                        key={pageNum}
                        onClick={() => setCurrentPage(pageNum)}
                        className={`px-3 py-1 text-sm font-medium rounded-md ${
                          currentPage === pageNum
                            ? 'bg-blue-600 text-white'
                            : 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50'
                        }`}
                      >
                        {pageNum}
                      </button>
                    )
                  })}
                </div>
                <button
                  onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
                  disabled={currentPage === totalPages}
                  className="px-3 py-1 border border-gray-300 rounded-md bg-white text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Weiter
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Hermes Parcel Class Modal */}
      {showHermesModal && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => setShowHermesModal(false)}></div>
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-xl border border-slate-200 flex flex-col max-h-[85vh]">
            <div className="mb-6">
              <h3 className="text-2xl font-black text-slate-900">Hermes Paketgrößen</h3>
              <p className="text-slate-500 text-sm mt-1">Wähle für jede Bestellung die passende Größe aus.</p>
            </div>
            
            <div className="flex-1 overflow-y-auto pr-2 space-y-4 custom-scrollbar">
              {orders.filter(o => o.id in hermesSelections).map((order) => {
                const orderNum = getOrderNumber(order as any)
                const currentSize = hermesSelections[order.id] || 'S'
                const itemSummary = order.items && order.items.length > 0
                  ? order.items.filter(item => item.sku).map(item => {
                      const q = Math.max(1, Math.round(Number(item.quantity) || 1))
                      return { sku: item.sku, quantity: q, display: q > 1 ? `${q}x ${item.sku}` : item.sku }
                    })
                  : []
                
                return (
                  <div key={order.id} className="p-4 border border-slate-100 rounded-2xl bg-slate-50/50 hover:bg-slate-50 transition-colors">
                    <div className="flex justify-between items-start mb-3">
                      <div>
                        <div className="text-xs font-bold text-blue-600 uppercase tracking-wider">Bestellung</div>
                        <div className="font-black text-slate-900">{orderNum}</div>
                      </div>
                      <button
                        onClick={() => {
                          const newSelections = { ...hermesSelections }
                          delete newSelections[order.id]
                          setHermesSelections(newSelections)
                          if (Object.keys(newSelections).length === 0) {
                            setShowHermesModal(false)
                          }
                        }}
                        className="text-[11px] text-red-500 hover:text-red-700 font-bold flex items-center gap-1 transition-colors"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                        Entfernen
                      </button>
                    </div>

                    <div className="mb-4 bg-white p-3 rounded-xl border border-slate-100 shadow-sm">
                      {editingAddressId === order.id ? (
                        <div>
                          <span className="font-medium text-sm">Lieferadresse bearbeiten:</span>
                          <div className="mt-2 space-y-2">
                            <div>
                              <label className="block text-[10px] uppercase font-bold text-slate-400">Name</label>
                              <input 
                                type="text" 
                                value={editName} 
                                onChange={(e) => setEditName(e.target.value)}
                                className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Firma</label>
                                <input 
                                  type="text" 
                                  value={editCompany} 
                                  onChange={(e) => setEditCompany(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Adresszusatz</label>
                                <input 
                                  type="text" 
                                  value={editAddressAddition} 
                                  onChange={(e) => setEditAddressAddition(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                            </div>
                            <div>
                              <label className="block text-[10px] uppercase font-bold text-slate-400">Straße & Hausnummer</label>
                              <input 
                                type="text" 
                                value={editStreet} 
                                onChange={(e) => setEditStreet(e.target.value)}
                                className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">PLZ</label>
                                <input 
                                  type="text" 
                                  value={editZip} 
                                  onChange={(e) => setEditZip(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Stadt</label>
                                <input 
                                  type="text" 
                                  value={editCity} 
                                  onChange={(e) => setEditCity(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Land (ISO 2)</label>
                                <input 
                                  type="text" 
                                  value={editCountry} 
                                  onChange={(e) => setEditCountry(e.target.value)}
                                  maxLength={3}
                                  className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">
                                  {isUsShippingCountry(editCountry) ? 'US-State (Pflicht)' : 'Bundesland / State'}
                                </label>
                                {isUsShippingCountry(editCountry) ? (
                                  <select
                                    value={editState}
                                    onChange={(e) => setEditState(e.target.value)}
                                    className="w-full text-sm bg-white !text-slate-900 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
                                  >
                                    <option value="">– State wählen –</option>
                                    {US_STATE_CODES.map(([code, name]) => (
                                      <option key={code} value={code}>
                                        {code} – {name}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    type="text"
                                    value={editState}
                                    onChange={(e) => setEditState(e.target.value)}
                                    placeholder="optional"
                                    maxLength={20}
                                    className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
                                  />
                                )}
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">E-Mail</label>
                                <input 
                                  type="email" 
                                  value={editEmail} 
                                  onChange={(e) => setEditEmail(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Telefon</label>
                                <input 
                                  type="text" 
                                  value={editPhone} 
                                  onChange={(e) => setEditPhone(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500" 
                                />
                              </div>
                            </div>
                            <div className="flex justify-end gap-2 pt-2">
                              <button 
                                onClick={() => setEditingAddressId(null)}
                                disabled={isUpdatingAddress}
                                className="text-xs px-2.5 py-1.5 border border-slate-300 hover:bg-slate-50 rounded-md transition-colors font-medium text-slate-600"
                              >
                                Abbrechen
                              </button>
                              <button 
                                onClick={() => handleSaveAddress(order.id)}
                                disabled={isUpdatingAddress}
                                className="text-xs px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-md transition-colors disabled:opacity-50"
                              >
                                {isUpdatingAddress ? 'Speichert...' : 'Speichern'}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Lieferadresse</span>
                            <button 
                              onClick={() => startEditingAddress(order)}
                              className="text-[11px] text-blue-600 hover:text-blue-800 font-bold flex items-center gap-1 transition-colors"
                            >
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                              </svg>
                              Bearbeiten
                            </button>
                          </div>
                          <div className="text-sm text-slate-700">
                            <div className="font-bold">{order.shippingName || 'Unbekannt'}</div>
                            {(order as any).shippingCompany && <div>{(order as any).shippingCompany}</div>}
                            <div>{order.shippingStreet}</div>
                            {(order as any).shippingAddressAddition && <div>{(order as any).shippingAddressAddition}</div>}
                            <div>{order.shippingZip} {order.shippingCity}{resolveShippingState(order) ? `, ${resolveShippingState(order)}` : ''}</div>
                            <div>{formatCountry(order.shippingCountry)}</div>
                            {(!order.shippingStreet || !order.shippingCity || !order.shippingZip) && (
                              <div className="mt-2 p-2 bg-amber-50 border border-amber-200 rounded-md text-xs text-amber-800 flex items-start gap-1.5">
                                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                                <span>Lieferadresse unvollständig (Straße, PLZ oder Ort fehlen). Bitte über <strong>Bearbeiten</strong> nachtragen.</span>
                              </div>
                            )}
                            {order.buyerEmail && <div className="text-slate-500 mt-0.5">{order.buyerEmail}</div>}
                            {((order as any).shippingPhone || (order as any).buyerPhone) && <div className="text-slate-500">{(order as any).shippingPhone || (order as any).buyerPhone}</div>}
                          </div>
                        </div>
                      )}
                    </div>
                    
                    {itemSummary.length > 0 && (
                      <div className="mb-4 flex flex-wrap gap-1.5 items-center">
                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mr-1">SKU:</span>
                        {itemSummary.map((item, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded-lg bg-slate-100 text-[10px] font-mono font-bold text-slate-700 border border-slate-200">
                            {item.quantity > 1 ? (
                              <>
                                <span className="text-yellow-600 font-black mr-1">{item.quantity}x</span>
                                <span>{item.sku}</span>
                              </>
                            ) : (
                              <span>{item.sku}</span>
                            )}
                          </span>
                        ))}
                      </div>
                    )}
                    
                    <div className="flex gap-2">
                      {['XS', 'S', 'M', 'L', 'XL'].map((size) => (
                        <button
                          key={size}
                          onClick={() => setHermesSelections(prev => ({ ...prev, [order.id]: size }))}
                          className={`flex-1 py-2.5 rounded-xl font-black text-sm transition-all duration-200 border-2 ${
                            currentSize === size 
                              ? 'bg-blue-600 border-blue-600 text-white shadow-lg shadow-blue-600/20 scale-[1.02]' 
                              : 'bg-white border-slate-100 text-slate-400 hover:border-slate-200 hover:text-slate-600'
                          }`}
                        >
                          {size}
                        </button>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="mt-8 flex gap-4 pt-4 border-t border-slate-100">
              <button 
                onClick={() => setShowHermesModal(false)} 
                className="flex-1 py-4 bg-white border-2 border-slate-100 text-slate-600 font-black rounded-2xl hover:bg-slate-50 hover:border-slate-200 transition-all"
              >
                Abbrechen
              </button>
              <button 
                onClick={confirmGenerateHermesLabels} 
                className="flex-1 py-4 bg-blue-600 text-white font-black rounded-2xl hover:bg-blue-700 shadow-xl shadow-blue-600/30 transition-all transform active:scale-[0.98]"
              >
                Labels erstellen ({Object.keys(hermesSelections).length})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Archive Confirmation Modal */}
      {(archiveModalConfig.show || deleteModalConfig.show) && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div 
            className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" 
            onClick={() => !isArchiving && (setArchiveModalConfig({ show: false, isBulk: false }), setDeleteModalConfig({ show: false, isBulk: false }))}
          ></div>
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-md border border-slate-200 flex flex-col animate-in fade-in zoom-in-95 duration-150">
            <div className="mb-6 flex flex-col items-center text-center">
              <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mb-4 text-slate-700">
                <Archive className="w-6 h-6 text-slate-700" />
              </div>
              <h3 className="text-xl font-bold text-slate-900 mb-2">
                Bestellung{(archiveModalConfig.isBulk || deleteModalConfig.isBulk) ? 'en' : ''} archivieren?
              </h3>
              <p className="text-slate-500 text-sm">
                Möchtest du wirklich {(archiveModalConfig.isBulk || deleteModalConfig.isBulk) ? `${selectedVisibleCount} Bestellungen` : 'diese Bestellung'} archivieren? Archivierte Bestellungen werden aus der aktiven Übersicht ausgeblendet und können im Archiv jederzeit eingesehen oder wiederhergestellt werden.
              </p>
            </div>
            
            <div className="flex gap-3 justify-end mt-2">
              <button
                type="button"
                onClick={() => {
                  setArchiveModalConfig({ show: false, isBulk: false })
                  setDeleteModalConfig({ show: false, isBulk: false })
                }}
                disabled={isArchiving}
                className="flex-1 px-4 py-2.5 bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 font-medium transition-colors disabled:opacity-50 cursor-pointer"
              >
                Abbrechen
              </button>
              <button
                type="button"
                onClick={confirmArchive}
                disabled={isArchiving}
                className="flex-1 flex justify-center items-center gap-2 px-4 py-2.5 bg-slate-900 text-white rounded-lg hover:bg-slate-800 font-medium transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {isArchiving ? (
                  <>
                    <RefreshCw className="animate-spin h-4 w-4 text-white" />
                    <span>Archiviert...</span>
                  </>
                ) : (
                  <>
                    <Archive className="w-4 h-4 text-white" />
                    <span>Ja, archivieren</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Unarchive / Restore Confirmation Modal */}
      {unarchiveModalConfig.show && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div 
            className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" 
            onClick={() => !isUnarchiving && setUnarchiveModalConfig({ show: false, isBulk: false })}
          ></div>
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-md border border-slate-200 flex flex-col animate-in fade-in zoom-in-95 duration-150">
            <div className="mb-6 flex flex-col items-center text-center">
              <div className="w-12 h-12 rounded-full bg-emerald-100 flex items-center justify-center mb-4 text-emerald-700">
                <ArchiveRestore className="w-6 h-6 text-emerald-600" />
              </div>
              <h3 className="text-xl font-bold text-slate-900 mb-2">
                Bestellung{unarchiveModalConfig.isBulk ? 'en' : ''} wiederherstellen?
              </h3>
              <p className="text-slate-500 text-sm">
                Möchtest du wirklich {unarchiveModalConfig.isBulk ? `${selectedVisibleCount} Bestellungen` : 'diese Bestellung'} aus dem Archiv wiederherstellen? Sie werden wieder in der aktiven Bestellübersicht angezeigt.
              </p>
            </div>
            
            <div className="flex gap-3 justify-end mt-2">
              <button
                type="button"
                onClick={() => setUnarchiveModalConfig({ show: false, isBulk: false })}
                disabled={isUnarchiving}
                className="flex-1 px-4 py-2.5 bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 font-medium transition-colors disabled:opacity-50 cursor-pointer"
              >
                Abbrechen
              </button>
              <button
                type="button"
                onClick={confirmUnarchive}
                disabled={isUnarchiving}
                className="flex-1 flex justify-center items-center gap-2 px-4 py-2.5 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 font-medium transition-colors shadow-sm shadow-emerald-200 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {isUnarchiving ? (
                  <>
                    <RefreshCw className="animate-spin h-4 w-4 text-white" />
                    <span>Wiederherstellen...</span>
                  </>
                ) : (
                  <>
                    <ArchiveRestore className="w-4 h-4 text-white" />
                    <span>Ja, wiederherstellen</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Refund Confirmation Modal */}
      {refundModalConfig.show && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => !isRefunding && setRefundModalConfig({ show: false })}></div>
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-md border border-slate-200 flex flex-col">
            <div className="mb-6 flex flex-col items-center text-center">
              <div className="w-12 h-12 rounded-full bg-orange-100 flex items-center justify-center mb-4">
                <svg className="w-6 h-6 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <h3 className="text-xl font-bold text-slate-900 mb-2">
                Bestellung vollständig erstatten?
              </h3>
              <p className="text-slate-500 text-sm">
                Möchtest du diese Bestellung vollständig erstatten? Es wird eine Retoure angelegt und eine Gutschrift über alle Artikel erzeugt. Diese Aktion kann nicht rückgängig gemacht werden.
              </p>
            </div>
            
            <div className="flex gap-3 justify-end mt-4">
              <button
                onClick={() => setRefundModalConfig({ show: false })}
                disabled={isRefunding}
                className="flex-1 px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 font-medium transition-colors disabled:opacity-50"
              >
                Abbrechen
              </button>
              <button
                onClick={confirmRefund}
                disabled={isRefunding}
                className="flex-1 flex justify-center items-center px-4 py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 font-medium transition-colors shadow-sm shadow-orange-200 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isRefunding ? (
                  <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                ) : (
                  'Ja, erstatten'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Partial Refund Modal Dialog */}
      {refundOrder && (
        <div className="fixed inset-0 z-[10000] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
          <div className="bg-white w-full max-w-3xl rounded-2xl border border-slate-200 shadow-2xl overflow-hidden animate-scale-in">
            {/* Header */}
            <div className="p-6 border-b border-slate-100 bg-slate-50/80 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-slate-900">Retourenerstattung veranlassen</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Veranlasse eine Erstattung für Bestellung <span className="font-bold">{refundOrder.marketplaceOrderId?.startsWith('MAN-NO-ORDER-') ? '–' : refundOrder.marketplaceOrderId}</span>. Es wird eine entsprechende Gutschrift (Credit Note) generiert.
                </p>
              </div>
              <button
                onClick={() => !isRefundingItems && setRefundOrder(null)}
                disabled={isRefundingItems}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-all disabled:opacity-50"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Content Form */}
            <div className="p-6 space-y-6 max-h-[60vh] overflow-y-auto">
              
              {/* Internal Order Note Alert */}
              {refundOrder.notes && (
                <div className="bg-amber-50 border-l-4 border-amber-500 p-4 rounded-xl flex items-start gap-3 shadow-sm mb-2">
                  <div className="bg-amber-100 p-2 rounded-lg shrink-0">
                    <svg className="w-5 h-5 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-amber-900">Achtung: Interne Notiz zur Bestellung liegt vor!</h4>
                    <p className="text-sm text-amber-800 mt-1 whitespace-pre-wrap">{refundOrder.notes}</p>
                  </div>
                </div>
              )}

              {/* Quick Actions */}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleRefundAllToggle(true)}
                  className="px-3 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 text-xs font-bold transition-all"
                >
                  Alles erstatten (Komplett-Storno)
                </button>
                <button
                  type="button"
                  onClick={() => handleRefundAllToggle(false)}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-all"
                >
                  Auswahl aufheben
                </button>
              </div>

              {/* Items List */}
              <div className="space-y-4">
                <div className="grid grid-cols-12 gap-2 text-xs font-bold text-slate-500 uppercase tracking-wider pb-2 border-b border-slate-100">
                  <div className="col-span-5">Artikel / SKU</div>
                  <div className="col-span-2 text-center">Bestellt</div>
                  <div className="col-span-2 text-center">Bereits erstattet</div>
                  <div className="col-span-3 text-right">Menge Erstatten</div>
                </div>

                <div className="space-y-3">
                  {refundItemsInput.map((item, idx) => (
                    <div key={idx} className="grid grid-cols-12 gap-2 items-center text-sm py-2 bg-slate-50 rounded-lg px-3 border border-slate-100 hover:border-slate-200 transition-colors">
                      <div className="col-span-5">
                        <div className="font-bold text-slate-900 truncate" title={item.title}>{item.title}</div>
                        <div className="text-xs text-slate-500 mt-0.5 font-mono">{item.sku}</div>
                        <div className="mt-2 flex items-center">
                          <input
                            type="checkbox"
                            id={`restock-${idx}`}
                            checked={item.restock}
                            onChange={(e) => handleRestockToggle(idx, e.target.checked)}
                            className="w-3.5 h-3.5 text-indigo-600 border-gray-300 rounded focus:ring-indigo-500 cursor-pointer"
                          />
                          <label htmlFor={`restock-${idx}`} className="ml-1.5 text-xs text-slate-600 font-medium cursor-pointer">
                            Wieder einlagern
                          </label>
                        </div>
                      </div>
                      
                      <div className="col-span-2 text-center">
                        <span className="inline-flex items-center justify-center min-w-[28px] h-7 bg-white border border-slate-200 rounded font-bold text-slate-700">
                          {item.orderQty}
                        </span>
                      </div>
                      
                      <div className="col-span-2 text-center">
                        <span className={`inline-flex items-center justify-center min-w-[28px] h-7 rounded font-bold border ${item.returnedQty > 0 ? 'bg-amber-50 border-amber-200 text-amber-700' : 'bg-white border-slate-200 text-slate-400'}`}>
                          {item.returnedQty}
                        </span>
                      </div>
                      
                      <div className="col-span-3 text-right flex justify-end">
                        <div className="flex items-center border border-indigo-200 rounded-lg bg-white overflow-hidden shadow-sm">
                          <button
                            type="button"
                            onClick={() => handleRefundQtyChange(idx, item.refundQty - 1)}
                            className="px-3 py-1.5 hover:bg-indigo-50 text-indigo-600 transition-colors"
                          >
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M20 12H4" /></svg>
                          </button>
                          <input
                            type="number"
                            min="0"
                            max={item.orderQty - item.returnedQty}
                            value={item.refundQty}
                            onChange={(e) => handleRefundQtyChange(idx, Number(e.target.value) || 0)}
                            className="w-12 text-center border-x border-indigo-100 py-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-500 font-bold !text-slate-900"
                          />
                          <button
                            type="button"
                            onClick={() => handleRefundQtyChange(idx, item.refundQty + 1)}
                            className="px-3 py-1.5 hover:bg-indigo-50 text-indigo-600 transition-colors"
                          >
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4" /></svg>
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="p-6 border-t border-slate-100 bg-slate-50 flex justify-end gap-3 rounded-b-2xl">
              <button
                type="button"
                onClick={() => setRefundOrder(null)}
                disabled={isRefundingItems}
                className="px-5 py-2.5 rounded-lg bg-white border border-slate-200 text-slate-700 text-sm font-bold hover:bg-slate-50 transition-colors disabled:opacity-50"
              >
                Abbrechen
              </button>
              <button
                type="button"
                onClick={handleExecutePartialRefund}
                disabled={isRefundingItems || refundItemsInput.every(i => i.refundQty === 0)}
                className="px-5 py-2.5 rounded-lg bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 shadow-sm shadow-indigo-200 flex items-center gap-2 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isRefundingItems ? (
                  <>
                    <svg className="animate-spin w-4 h-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    Verarbeite...
                  </>
                ) : 'Erstattung ausführen'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DHL Product & Weight Selection Modal */}
      {showDhlModal && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => setShowDhlModal(false)}></div>
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-2xl border border-slate-200 flex flex-col max-h-[85vh]">
            <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-2xl font-black text-slate-900 flex items-center gap-2">
                  <span className="bg-yellow-400 text-gray-900 px-3 py-1 rounded-lg text-sm font-black tracking-wider uppercase">DHL</span>
                  Produktauswahl & Gewichte
                </h3>
                <p className="text-slate-500 text-sm mt-1">Passe Versandprodukt, Gewicht (kg) und Retourenbeileger für jede Sendung an.</p>
              </div>
              {Object.keys(dhlSelections).length > 1 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleDhlBulkReturnToggle(true)}
                    className="text-xs px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 hover:bg-amber-100 font-bold transition-all shadow-sm"
                  >
                    Alle mit Retoure
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDhlBulkReturnToggle(false)}
                    className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-100 border border-slate-200 text-slate-600 hover:bg-slate-200 font-bold transition-all"
                  >
                    Keine Retoure
                  </button>
                </div>
              )}
            </div>
            
            <div className="flex-1 overflow-y-auto pr-2 space-y-4 custom-scrollbar">
              {orders.filter(o => o.id in dhlSelections).map((order) => {
                const orderNum = getOrderNumber(order as any)
                const selection = dhlSelections[order.id] || {
                  productCode: getDefaultDhlProductCode(order.shippingCountry, dhlConfig),
                  weight: 1,
                  withReturnLabel: false,
                  postalDeliveryDutyPaid: false,
                  shippingState: resolveShippingState(order),
                  customsItems: buildInitialCustomsItemsForOrder(order),
                  saveCustomsToProducts: true,
                }
                const itemSummary = order.items && order.items.length > 0
                  ? order.items.filter(item => item.sku).map(item => {
                      const q = Math.max(1, Math.round(Number(item.quantity) || 1))
                      return { sku: item.sku, quantity: q, display: q > 1 ? `${q}x ${item.sku}` : item.sku }
                    })
                  : []
                
                return (
                  <div key={order.id} className="p-5 border border-slate-100 rounded-2xl bg-slate-50/50 hover:bg-slate-50 transition-colors">
                    <div className="flex justify-between items-start mb-3">
                      <div>
                        <div className="text-xs font-bold text-yellow-600 uppercase tracking-wider">Bestellung</div>
                        <div className="font-black text-slate-900">{orderNum}</div>
                      </div>
                      <button
                        onClick={() => {
                          const newSelections = { ...dhlSelections }
                          delete newSelections[order.id]
                          setDhlSelections(newSelections)
                          if (Object.keys(newSelections).length === 0) {
                            setShowDhlModal(false)
                          }
                        }}
                        className="text-[11px] text-red-500 hover:text-red-700 font-bold flex items-center gap-1 transition-colors"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                        Entfernen
                      </button>
                    </div>

                    <div className="mb-4 bg-white p-3 rounded-xl border border-slate-100 shadow-sm">
                      {editingAddressId === order.id ? (
                        <div>
                          <span className="font-medium text-sm">Lieferadresse bearbeiten:</span>
                          <div className="mt-2 space-y-2">
                            <div>
                              <label className="block text-[10px] uppercase font-bold text-slate-400">Name</label>
                              <input 
                                type="text" 
                                value={editName} 
                                onChange={(e) => setEditName(e.target.value)}
                                className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Firma</label>
                                <input 
                                  type="text" 
                                  value={editCompany} 
                                  onChange={(e) => setEditCompany(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Adresszusatz</label>
                                <input 
                                  type="text" 
                                  value={editAddressAddition} 
                                  onChange={(e) => setEditAddressAddition(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                            </div>
                            <div>
                              <label className="block text-[10px] uppercase font-bold text-slate-400">Straße & Hausnummer</label>
                              <input 
                                type="text" 
                                value={editStreet} 
                                onChange={(e) => setEditStreet(e.target.value)}
                                className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">PLZ</label>
                                <input 
                                  type="text" 
                                  value={editZip} 
                                  onChange={(e) => setEditZip(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Stadt</label>
                                <input 
                                  type="text" 
                                  value={editCity} 
                                  onChange={(e) => setEditCity(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Land (ISO 2)</label>
                                <input 
                                  type="text" 
                                  value={editCountry} 
                                  onChange={(e) => setEditCountry(e.target.value)}
                                  maxLength={3}
                                  className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">
                                  {isUsShippingCountry(editCountry) ? 'US-State (Pflicht)' : 'Bundesland / State'}
                                </label>
                                {isUsShippingCountry(editCountry) ? (
                                  <select
                                    value={editState}
                                    onChange={(e) => setEditState(e.target.value)}
                                    className="w-full text-sm bg-white !text-slate-900 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400"
                                  >
                                    <option value="">– State wählen –</option>
                                    {US_STATE_CODES.map(([code, name]) => (
                                      <option key={code} value={code}>
                                        {code} – {name}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    type="text"
                                    value={editState}
                                    onChange={(e) => setEditState(e.target.value)}
                                    placeholder="optional"
                                    maxLength={20}
                                    className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400"
                                  />
                                )}
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">E-Mail</label>
                                <input 
                                  type="email" 
                                  value={editEmail} 
                                  onChange={(e) => setEditEmail(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Telefon</label>
                                <input 
                                  type="text" 
                                  value={editPhone} 
                                  onChange={(e) => setEditPhone(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-yellow-400" 
                                />
                              </div>
                            </div>
                            <div className="flex justify-end gap-2 pt-2">
                              <button 
                                onClick={() => setEditingAddressId(null)}
                                disabled={isUpdatingAddress}
                                className="text-xs px-2.5 py-1.5 border border-slate-300 hover:bg-slate-50 rounded-md transition-colors font-medium text-slate-600"
                              >
                                Abbrechen
                              </button>
                              <button 
                                onClick={() => handleSaveAddress(order.id)}
                                disabled={isUpdatingAddress}
                                className="text-xs px-2.5 py-1.5 bg-yellow-400 hover:bg-yellow-500 text-slate-900 font-bold rounded-md transition-colors disabled:opacity-50"
                              >
                                {isUpdatingAddress ? 'Speichert...' : 'Speichern'}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Lieferadresse</span>
                            <button 
                              onClick={() => startEditingAddress(order)}
                              className="text-[11px] text-yellow-600 hover:text-yellow-700 font-bold flex items-center gap-1 transition-colors"
                            >
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                              </svg>
                              Bearbeiten
                            </button>
                          </div>
                          <div className="text-sm text-slate-700">
                            <div className="font-bold">{order.shippingName || 'Unbekannt'}</div>
                            {(order as any).shippingCompany && <div>{(order as any).shippingCompany}</div>}
                            <div>{order.shippingStreet}</div>
                            {(order as any).shippingAddressAddition && <div>{(order as any).shippingAddressAddition}</div>}
                            <div>{order.shippingZip} {order.shippingCity}{(selection.shippingState || resolveShippingState(order)) ? `, ${selection.shippingState || resolveShippingState(order)}` : ''}</div>
                            <div>{formatCountry(order.shippingCountry)}</div>
                            {order.buyerEmail && <div className="text-slate-500 mt-0.5">{order.buyerEmail}</div>}
                            {((order as any).shippingPhone || (order as any).buyerPhone) && <div className="text-slate-500">{(order as any).shippingPhone || (order as any).buyerPhone}</div>}
                          </div>
                        </div>
                      )}
                    </div>
                    
                    {itemSummary.length > 0 && (
                      <div className="mb-4 flex flex-wrap gap-1.5 items-center">
                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mr-1">SKU:</span>
                        {itemSummary.map((item, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded-lg bg-slate-100 text-[10px] font-mono font-bold text-slate-700 border border-slate-200">
                            {item.quantity > 1 ? (
                              <>
                                <span className="text-yellow-600 font-black mr-1">{item.quantity}x</span>
                                <span>{item.sku}</span>
                              </>
                            ) : (
                              <span>{item.sku}</span>
                            )}
                          </span>
                        ))}
                      </div>
                    )}
                    
                    {(() => {
                      const categorized = getProductsCategorizedForCountry(order.shippingCountry)
                      const countryCode = order.shippingCountry?.toUpperCase() || 'DE'
                      const isDE = ['DE', 'DEU'].includes(countryCode)
                      const activeGroupLabel = isDE 
                        ? 'Verfügbar für Lieferland DE (Deutschland):'
                        : `Verfügbar für Lieferland ${countryCode}:`
                      const incompatibleGroupLabel = isDE
                        ? 'Hinterlegte Auslandsprodukte (nur bei Auslandsversand):'
                        : 'Hinterlegte Inlandsprodukte (nur bei Inlandsversand DE):'
                      const returnProd = categorized.returnProducts[0] || (dhlConfig?.products?.find(p => p.productCode === 'V07PAK') ? { label: dhlConfig.products.find(p => p.productCode === 'V07PAK')?.name || 'DHL Retoure Online', billingNumber: dhlConfig.products.find(p => p.productCode === 'V07PAK')?.billingNumber } : null)
                      const returnBillingNum = returnProd?.billingNumber || (dhlConfig?.accountNumber ? `${dhlConfig.accountNumber.trim()}0701` : null)
                      const returnProdName = returnProd?.label || 'DHL Retoure Online'

                      return (
                        <>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <div className="flex items-center justify-between mb-1.5">
                                <label className="block text-xs font-bold text-slate-700 uppercase">
                                  DHL Produkt
                                </label>
                                <span className="text-[10px] font-bold text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200">
                                  {categorized.available.length} passend für {isDE ? 'DE' : countryCode}
                                </span>
                              </div>
                              <select
                                value={selection.productCode}
                                onChange={(e) => handleDhlProductChange(order.id, e.target.value)}
                                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-yellow-400 focus:border-transparent bg-white text-slate-900 font-bold"
                              >
                                <optgroup label={activeGroupLabel}>
                                  {categorized.available.map(p => (
                                    <option key={p.value} value={p.value} className="text-slate-900 font-bold">
                                      {p.label}
                                    </option>
                                  ))}
                                </optgroup>
                                {categorized.incompatible.length > 0 && (
                                  <optgroup label={incompatibleGroupLabel}>
                                    {categorized.incompatible.map(p => (
                                      <option key={p.value} value={p.value} disabled className="text-slate-400 bg-slate-50">
                                        {p.label} (nur für {isDE ? 'Ausland' : 'DE'})
                                      </option>
                                    ))}
                                  </optgroup>
                                )}
                              </select>
                              {categorized.incompatible.length > 0 && (
                                <p className="text-[11px] text-slate-500 mt-1 leading-tight">
                                  {isDE 
                                    ? `Hinweis: Deine ${categorized.incompatible.length} hinterlegten Auslandsprodukte sind für DE-Lieferungen ausgeblendet.`
                                    : `Hinweis: Für ${countryCode} werden deine passenden Auslandsprodukte verwendet (Inlandsprodukte sind nur für DE verfügbar).`}
                                </p>
                              )}
                            </div>
                            
                            <div>
                              <label className="block text-xs font-bold text-slate-700 uppercase mb-1.5">Gewicht (in kg)</label>
                              <div className="flex">
                                <input
                                  type="number"
                                  min="0.01"
                                  step="0.01"
                                  value={selection.weight}
                                  onChange={(e) => handleDhlWeightChange(order.id, Number(e.target.value))}
                                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-l-xl focus:outline-none focus:ring-2 focus:ring-yellow-400 focus:border-transparent text-slate-900 placeholder:text-slate-500 font-bold bg-white"
                                  placeholder="z.B. 0.2"
                                />
                                <span className="px-3 py-2 bg-slate-100 border border-l-0 border-slate-200 rounded-r-xl text-slate-600 font-bold text-sm">
                                  kg
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="mt-3 pt-3 border-t border-slate-200/60">
                            <div className="flex items-center justify-between">
                              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={selection.withReturnLabel ?? false}
                                  onChange={(e) => handleDhlReturnLabelToggle(order.id, e.target.checked)}
                                  className="w-4 h-4 rounded border-slate-300 text-yellow-500 focus:ring-yellow-400 focus:ring-offset-0"
                                />
                                <span className="text-xs font-bold text-slate-800">
                                  Retourenlabel beilegen (Beilegeretoure)
                                </span>
                              </label>
                              <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${selection.withReturnLabel ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-slate-100 border-slate-200 text-slate-500'}`}>
                                {selection.withReturnLabel 
                                  ? (order.shippingCountry && !['DE', 'DEU'].includes(order.shippingCountry.toUpperCase()) ? 'Retoure aktiv (Ausland)' : 'Retoure aktiv')
                                  : 'Keine Beilegeretoure'}
                              </span>
                            </div>
                            {selection.withReturnLabel && (
                              <div className="mt-2 text-[11px] bg-amber-50/70 border border-amber-200/70 rounded-lg px-2.5 py-1.5 text-amber-900 flex items-center justify-between flex-wrap gap-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-semibold text-amber-950">Retouren-Produkt:</span>
                                  <span>{returnProdName}</span>
                                </div>
                                {returnBillingNum && (
                                  <span className="font-mono text-[10px] text-amber-800 bg-amber-100/60 px-1.5 py-0.5 rounded border border-amber-200">
                                    Abrechnungs-Nr.: {returnBillingNum}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          {isNonEuShippingCountry(order.shippingCountry) && (
                            <div className="mt-3 pt-3 border-t border-slate-200/60">
                              <div className="flex items-center justify-between gap-3">
                                <div className="flex items-center gap-2.5">
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={selection.postalDeliveryDutyPaid ?? false}
                                    aria-label={`PDDP (Postal Delivered Duty Paid) für Bestellung ${orderNum}`}
                                    onClick={() => handleDhlPddpToggle(order.id, !(selection.postalDeliveryDutyPaid ?? false))}
                                    className={`relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-400 focus-visible:ring-offset-1 ${
                                      selection.postalDeliveryDutyPaid ? 'bg-emerald-600' : 'bg-slate-300'
                                    }`}
                                  >
                                    <span
                                      aria-hidden="true"
                                      className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                                        selection.postalDeliveryDutyPaid ? 'translate-x-4' : 'translate-x-0'
                                      }`}
                                    />
                                  </button>
                                  <span className="text-xs font-bold text-slate-800">
                                    PDDP (Postal Delivered Duty Paid)
                                  </span>
                                </div>
                                <span
                                  className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${
                                    selection.postalDeliveryDutyPaid
                                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                      : 'bg-slate-100 border-slate-200 text-slate-500'
                                  }`}
                                >
                                  {selection.postalDeliveryDutyPaid ? 'PDDP aktiv (DDP)' : 'Standard (DAP)'}
                                </span>
                              </div>
                              {selection.postalDeliveryDutyPaid && (
                                <p className="mt-1.5 text-[11px] text-emerald-900 bg-emerald-50/70 border border-emerald-200/70 rounded-lg px-2.5 py-1.5">
                                  Zoll- und Einfuhrabgaben für {countryCode} werden über DHL PDDP direkt über dein Geschäftskundenkonto abgerechnet.
                                </p>
                              )}
                            </div>
                          )}

                          {isUsShippingCountry(order.shippingCountry) && (
                            <div className="mt-3 pt-3 border-t border-slate-200/60">
                              <div className="flex items-center justify-between mb-1.5">
                                <label className="block text-xs font-bold text-slate-700 uppercase">
                                  US-Bundesstaat (State) <span className="text-red-500">*</span>
                                </label>
                                <span
                                  className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                    selection.shippingState
                                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                      : 'bg-amber-50 border-amber-300 text-amber-800'
                                  }`}
                                >
                                  {selection.shippingState ? `US-${selection.shippingState} (DHL-Format)` : 'Pflichtfeld für USA'}
                                </span>
                              </div>
                              <select
                                value={selection.shippingState || ''}
                                onChange={(e) => handleDhlShippingStateChange(order.id, e.target.value)}
                                className={`w-full px-3 py-2 text-sm rounded-xl bg-white text-slate-900 font-semibold focus:outline-none focus:ring-2 focus:ring-yellow-400 border ${
                                  selection.shippingState ? 'border-slate-200' : 'border-amber-400 bg-amber-50/30'
                                }`}
                              >
                                <option value="">– Bitte US-Bundesstaat (State) auswählen –</option>
                                {US_STATE_CODES.map(([code, name]) => (
                                  <option key={code} value={code}>
                                    {code} – {name}
                                  </option>
                                ))}
                              </select>
                              <p className="mt-1 text-[11px] text-slate-500">
                                Wird automatisch im offiziellen DHL-ISO-Format (z. B. <span className="font-mono font-semibold text-slate-700">US-NY</span>) übermittelt – bitte nicht hinter die Stadt schreiben.
                              </p>
                            </div>
                          )}

                          {isNonEuShippingCountry(order.shippingCountry) && (
                            <div className="mt-3 pt-3 border-t border-slate-200/60">
                              {(() => {
                                const customsList = selection.customsItems || []
                                const requiresHs = isUsShippingCountry(order.shippingCountry) || Boolean(selection.postalDeliveryDutyPaid)
                                const missingHsCount = customsList.filter((item) => {
                                  const digits = (item.hsCode || '').replace(/\D/g, '')
                                  return digits.length < 6 || digits.length > 11
                                }).length
                                const anyMatchedProduct = customsList.some((item) => item.hasMatchedProduct || Boolean(item.sku))

                                return (
                                  <div>
                                    <div className="flex items-center justify-between gap-2 mb-2">
                                      <span className="text-xs font-bold text-slate-700 uppercase">
                                        Zolldaten · Custom Tariff Number (HS-Code)
                                        {requiresHs && <span className="text-red-500 ml-1">*</span>}
                                      </span>
                                      <span
                                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                          missingHsCount === 0
                                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                            : requiresHs
                                            ? 'bg-amber-50 border-amber-300 text-amber-800'
                                            : 'bg-slate-100 border-slate-200 text-slate-600'
                                        }`}
                                      >
                                        {missingHsCount === 0
                                          ? 'HS-Code vollständig'
                                          : requiresHs
                                          ? `${missingHsCount}× HS-Code erforderlich`
                                          : `${missingHsCount}× optional leer`}
                                      </span>
                                    </div>

                                    <div className="space-y-2">
                                      {customsList.map((cItem, idx) => {
                                        const digits = (cItem.hsCode || '').replace(/\D/g, '')
                                        const isValidHs = digits.length >= 6 && digits.length <= 11
                                        const showInvalidBorder =
                                          (cItem.hsCode.trim().length > 0 && !isValidHs) || (requiresHs && !isValidHs)
                                        return (
                                          <div
                                            key={cItem.orderItemId || `${cItem.sku || 'item'}-${idx}`}
                                            className="p-2.5 rounded-xl bg-white border border-slate-200/80 space-y-2"
                                          >
                                            <div className="flex items-center justify-between gap-2 text-xs">
                                              <div className="font-semibold text-slate-800 truncate">
                                                <span className="text-yellow-700 font-black mr-1">{cItem.quantity}×</span>
                                                {cItem.title}
                                              </div>
                                              {cItem.sku && (
                                                <span className="shrink-0 font-mono text-[10px] font-bold bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded border border-slate-200">
                                                  {cItem.sku}
                                                </span>
                                              )}
                                            </div>
                                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                              <div className="sm:col-span-2">
                                                <label className="block text-[10px] uppercase font-bold text-slate-500 mb-0.5">
                                                  Zolltarifnr. / Custom Tariff Number (HS-Code)
                                                </label>
                                                <input
                                                  type="text"
                                                  inputMode="numeric"
                                                  value={cItem.hsCode}
                                                  onChange={(e) =>
                                                    handleDhlCustomsItemChange(order.id, idx, 'hsCode', e.target.value)
                                                  }
                                                  placeholder="z. B. 64041100 (6–11 Ziffern)"
                                                  maxLength={14}
                                                  className={`w-full px-2.5 py-1.5 text-sm font-mono bg-white text-slate-900 placeholder:text-slate-500 rounded-lg focus:outline-none focus:ring-2 focus:ring-yellow-400 border ${
                                                    showInvalidBorder ? 'border-amber-400' : 'border-slate-300'
                                                  }`}
                                                />
                                              </div>
                                              <div>
                                                <label className="block text-[10px] uppercase font-bold text-slate-500 mb-0.5">
                                                  Ursprungsland (ISO 2)
                                                </label>
                                                <input
                                                  type="text"
                                                  value={cItem.countryOfOrigin}
                                                  onChange={(e) =>
                                                    handleDhlCustomsItemChange(
                                                      order.id,
                                                      idx,
                                                      'countryOfOrigin',
                                                      e.target.value.toUpperCase()
                                                    )
                                                  }
                                                  placeholder="DE"
                                                  maxLength={2}
                                                  className="w-full px-2.5 py-1.5 text-sm font-mono uppercase bg-white text-slate-900 placeholder:text-slate-500 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-yellow-400"
                                                />
                                              </div>
                                            </div>
                                          </div>
                                        )
                                      })}
                                    </div>

                                    {anyMatchedProduct && (
                                      <label className="mt-2 flex items-center gap-2 cursor-pointer select-none">
                                        <input
                                          type="checkbox"
                                          checked={selection.saveCustomsToProducts ?? true}
                                          onChange={(e) => handleDhlSaveCustomsToggle(order.id, e.target.checked)}
                                          className="w-3.5 h-3.5 rounded border-slate-300 text-yellow-500 focus:ring-yellow-400"
                                        />
                                        <span className="text-[11px] font-medium text-slate-700">
                                          Eingegebene HS-Codes & Ursprungsländer dauerhaft in den Produkten speichern
                                        </span>
                                      </label>
                                    )}
                                    <p className="mt-1 text-[11px] text-slate-500">
                                      Tipp: Zolltarifnummern (HS-Codes) können auch dauerhaft unter <strong>Produkte → Produktdetails</strong> oder per Massenaktion <strong>Zolldaten setzen</strong> gepflegt werden.
                                    </p>
                                  </div>
                                )
                              })()}
                            </div>
                          )}
                        </>
                      )
                    })()}
                  </div>
                )
              })}
            </div>

            {(() => {
              const totalOrders = Object.keys(dhlSelections).length
              const totalReturns = Object.values(dhlSelections).filter(s => s.withReturnLabel).length
              return (
                <div className="mt-8 flex gap-4 pt-4 border-t border-slate-100">
                  <button 
                    onClick={() => setShowDhlModal(false)} 
                    className="flex-1 py-3 border border-slate-200 rounded-xl font-bold text-slate-500 hover:bg-slate-50 hover:text-slate-700 transition-colors text-sm"
                  >
                    Abbrechen
                  </button>
                  <button 
                    onClick={confirmGenerateDhlLabels} 
                    className="flex-1 py-4 bg-yellow-400 text-gray-900 font-black rounded-2xl hover:bg-yellow-500 shadow-xl shadow-yellow-400/30 transition-all transform active:scale-[0.98]"
                  >
                    Labels generieren ({totalOrders}{totalReturns > 0 ? ` + ${totalReturns} Retoure` : ''})
                  </button>
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {/* DPD Parcel Weights Modal */}
      {showDpdModal && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => setShowDpdModal(false)}></div>
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-xl border border-slate-200 flex flex-col max-h-[85vh]">
            <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-2xl font-black text-slate-900 flex items-center gap-2">
                  <span className="bg-red-600 text-white px-3 py-1 rounded-lg text-sm font-black tracking-wider uppercase">DPD</span>
                  Paketgewicht & Versand
                </h3>
                <p className="text-slate-500 text-sm mt-1">Überprüfe das Paketgewicht (kg) für jede Sendung vor dem Erstellen der DPD-Labels.</p>
              </div>
            </div>
            
            <div className="flex-1 overflow-y-auto pr-2 space-y-4 custom-scrollbar">
              {orders.filter(o => o.id in dpdSelections).map((order) => {
                const orderNum = getOrderDisplayNumber(order) || order.marketplaceOrderId || order.id
                const selection = dpdSelections[order.id] || { weight: dpdConfig?.defaultWeight ?? 1.0 }
                const itemSummary = order.items && order.items.length > 0
                  ? order.items.filter(item => item.sku).map(item => {
                      const q = Math.max(1, Math.round(Number(item.quantity) || 1))
                      return { sku: item.sku, quantity: q, display: q > 1 ? `${q}x ${item.sku}` : item.sku }
                    })
                  : []
                
                return (
                  <div key={order.id} className="p-5 border border-slate-100 rounded-2xl bg-slate-50/50 hover:bg-slate-50 transition-colors">
                    <div className="flex justify-between items-start mb-3">
                      <div>
                        <div className="text-xs font-bold text-red-600 uppercase tracking-wider">Bestellung</div>
                        <div className="font-black text-slate-900">{orderNum}</div>
                      </div>
                      <button
                        onClick={() => {
                          const newSelections = { ...dpdSelections }
                          delete newSelections[order.id]
                          setDpdSelections(newSelections)
                          if (Object.keys(newSelections).length === 0) {
                            setShowDpdModal(false)
                          }
                        }}
                        className="text-[11px] text-red-500 hover:text-red-700 font-bold flex items-center gap-1 transition-colors"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                        Entfernen
                      </button>
                    </div>

                    <div className="mb-4 bg-white p-3 rounded-xl border border-slate-100 shadow-sm">
                      {editingAddressId === order.id ? (
                        <div>
                          <span className="font-medium text-sm">Lieferadresse bearbeiten:</span>
                          <div className="mt-2 space-y-2">
                            <div>
                              <label className="block text-[10px] uppercase font-bold text-slate-400">Name</label>
                              <input 
                                type="text" 
                                value={editName} 
                                onChange={(e) => setEditName(e.target.value)}
                                className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Firma</label>
                                <input 
                                  type="text" 
                                  value={editCompany} 
                                  onChange={(e) => setEditCompany(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Adresszusatz</label>
                                <input 
                                  type="text" 
                                  value={editAddressAddition} 
                                  onChange={(e) => setEditAddressAddition(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                                />
                              </div>
                            </div>
                            <div>
                              <label className="block text-[10px] uppercase font-bold text-slate-400">Straße & Hausnummer</label>
                              <input 
                                type="text" 
                                value={editStreet} 
                                onChange={(e) => setEditStreet(e.target.value)}
                                className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">PLZ</label>
                                <input 
                                  type="text" 
                                  value={editZip} 
                                  onChange={(e) => setEditZip(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Stadt</label>
                                <input 
                                  type="text" 
                                  value={editCity} 
                                  onChange={(e) => setEditCity(e.target.value)}
                                  className="w-full text-sm !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                                />
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">Land (ISO 2)</label>
                                <input 
                                  type="text" 
                                  value={editCountry} 
                                  onChange={(e) => setEditCountry(e.target.value)}
                                  maxLength={3}
                                  className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500" 
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] uppercase font-bold text-slate-400">
                                  {isUsShippingCountry(editCountry) ? 'US-State (Pflicht)' : 'Bundesland / State'}
                                </label>
                                {isUsShippingCountry(editCountry) ? (
                                  <select
                                    value={editState}
                                    onChange={(e) => setEditState(e.target.value)}
                                    className="w-full text-sm bg-white !text-slate-900 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500"
                                  >
                                    <option value="">– State wählen –</option>
                                    {US_STATE_CODES.map(([code, name]) => (
                                      <option key={code} value={code}>
                                        {code} – {name}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    type="text"
                                    value={editState}
                                    onChange={(e) => setEditState(e.target.value)}
                                    placeholder="optional"
                                    maxLength={20}
                                    className="w-full text-sm bg-white !text-slate-900 placeholder:!text-slate-500 p-1.5 border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-red-500"
                                  />
                                )}
                              </div>
                            </div>
                            <div className="flex justify-end gap-2 pt-2">
                              <button 
                                onClick={() => setEditingAddressId(null)}
                                disabled={isUpdatingAddress}
                                className="text-xs px-2.5 py-1.5 border border-slate-300 hover:bg-slate-50 rounded-md transition-colors font-medium text-slate-600"
                              >
                                Abbrechen
                              </button>
                              <button 
                                onClick={() => handleSaveAddress(order.id)}
                                disabled={isUpdatingAddress}
                                className="text-xs px-2.5 py-1.5 bg-red-600 hover:bg-red-700 text-white font-bold rounded-md transition-colors disabled:opacity-50"
                              >
                                {isUpdatingAddress ? 'Speichert...' : 'Speichern'}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Lieferadresse</span>
                            <button 
                              onClick={() => startEditingAddress(order)}
                              className="text-[11px] text-red-600 hover:text-red-700 font-bold flex items-center gap-1 transition-colors"
                            >
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                              </svg>
                              Bearbeiten
                            </button>
                          </div>
                          <div className="font-bold text-sm text-slate-900">{order.shippingName || order.shippingCompany || 'Kein Name'}</div>
                          {order.shippingCompany && order.shippingName && (
                            <div className="text-xs text-slate-600">{order.shippingName}</div>
                          )}
                          <div className="text-xs text-slate-600">{order.shippingStreet}</div>
                          {order.shippingAddressAddition && (
                            <div className="text-xs text-slate-500">{order.shippingAddressAddition}</div>
                          )}
                          <div className="text-xs text-slate-600">{order.shippingZip} {order.shippingCity}{resolveShippingState(order) ? `, ${resolveShippingState(order)}` : ''}, {order.shippingCountry}</div>
                          {itemSummary.length > 0 && (
                            <div className="mt-2 pt-2 border-t border-slate-100 text-[11px] text-slate-500">
                              Artikel: <span className="font-semibold text-slate-700">{itemSummary.map(i => i.display).join(', ')}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="bg-white p-3.5 rounded-xl border border-slate-200/80 shadow-sm">
                      <label className="block text-xs font-bold text-slate-700 uppercase mb-1.5">Paketgewicht (in kg)</label>
                      <div className="flex">
                        <input
                          type="number"
                          min="0.1"
                          step="0.1"
                          value={selection.weight}
                          onChange={(e) => {
                            const val = parseFloat(e.target.value) || 0.1
                            setDpdSelections(prev => ({
                              ...prev,
                              [order.id]: { weight: val }
                            }))
                          }}
                          className="w-full px-3 py-2 text-sm border border-slate-300 rounded-l-xl focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-500 text-slate-900 placeholder:text-slate-500 font-bold bg-white"
                          placeholder="z. B. 1.0"
                        />
                        <span className="px-3 py-2 bg-slate-100 border border-l-0 border-slate-300 rounded-r-xl text-slate-600 font-bold text-sm">
                          kg
                        </span>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="mt-6 flex gap-4 pt-4 border-t border-slate-100">
              <button 
                onClick={() => setShowDpdModal(false)} 
                className="flex-1 py-3 border border-slate-200 rounded-xl font-bold text-slate-500 hover:bg-slate-50 hover:text-slate-700 transition-colors text-sm"
              >
                Abbrechen
              </button>
              <button 
                onClick={confirmGenerateDpdLabels} 
                disabled={isDpdGenerating || Object.keys(dpdSelections).length === 0}
                className="flex-1 py-4 bg-red-600 text-white font-black rounded-2xl hover:bg-red-700 shadow-xl shadow-red-600/30 transition-all transform active:scale-[0.98] disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                {isDpdGenerating ? (
                  <>
                    <svg className="animate-spin h-5 w-5 text-white" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
                    </svg>
                    Labels werden erstellt...
                  </>
                ) : (
                  `DPD Labels generieren (${Object.keys(dpdSelections).length})`
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Shipment Confirmation Modal */}
      {showManualShipModal && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => setShowManualShipModal(null)}></div>
          <form onSubmit={handleManualShipSubmit} className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-lg border border-slate-200 flex flex-col max-h-[85vh] overflow-hidden animate-in fade-in zoom-in-95 duration-200">
            <div className="mb-6">
              <h3 className="text-2xl font-black text-slate-900 flex items-center gap-2">
                <span className="bg-emerald-100 text-emerald-800 px-3 py-1 rounded-lg text-sm font-black tracking-wider uppercase">Manuell</span>
                Versand bestätigen
              </h3>
              <p className="text-slate-500 text-sm mt-1">
                Markiere Bestellung <strong className="text-slate-800 font-bold">{getOrderNumber(showManualShipModal as any)}</strong> manuell als versendet.
              </p>
            </div>
            
            <div className="flex-1 overflow-y-auto pr-2 space-y-4 custom-scrollbar">
              <div className="p-4 border border-slate-100 rounded-2xl bg-slate-50/50 space-y-4">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 tracking-wider mb-1">
                    Sendungsnummer (optional)
                  </label>
                  <input 
                    type="text" 
                    value={manualTrackingNumber} 
                    onChange={(e) => setManualTrackingNumber(e.target.value)}
                    placeholder="z.B. RR123456789CH oder 333844215670"
                    className="w-full text-sm p-3 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-white text-slate-900 font-medium" 
                  />
                </div>

                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 tracking-wider mb-1">
                    Versanddienstleister
                  </label>
                  <select
                    value={manualCarrier}
                    onChange={(e) => setManualCarrier(e.target.value)}
                    className="w-full text-sm p-3 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-white text-slate-900 font-medium"
                  >
                    <option value="DHL">DHL</option>
                    <option value="Deutsche Post">Deutsche Post</option>
                    <option value="Hermes">Hermes</option>
                    <option value="DPD">DPD</option>
                    <option value="GLS">GLS</option>
                    <option value="UPS">UPS</option>
                    <option value="Swiss Post">Swiss Post (Schweizer Post)</option>
                    <option value="Sonstige">Sonstige (Freitext)</option>
                  </select>
                </div>

                {manualCarrier === 'Sonstige' && (
                  <div className="animate-in fade-in duration-200">
                    <label className="block text-[10px] uppercase font-bold text-slate-400 tracking-wider mb-1">
                      Anderer Dienstleister (Name)
                    </label>
                    <input 
                      type="text" 
                      value={customCarrier} 
                      onChange={(e) => setCustomCarrier(e.target.value)}
                      placeholder="Name des Dienstleisters"
                      required
                      className="w-full text-sm p-3 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-white text-slate-900 font-medium" 
                    />
                  </div>
                )}

                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 tracking-wider mb-1">
                    Retourennummer (optional, z.B. für Otto)
                  </label>
                  <input 
                    type="text" 
                    value={manualReturnTrackingNumber} 
                    onChange={(e) => setManualReturnTrackingNumber(e.target.value)}
                    placeholder="z.B. 0034043488... (DHL Retourennummer)"
                    className="w-full text-sm p-3 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-white text-slate-900 placeholder:text-slate-500 font-medium" 
                  />
                  {showManualShipModal.marketplace === 'otto' && (
                    <p className="text-[11px] text-amber-600 mt-1">
                      Hinweis: Otto verlangt bei DHL-Sendungen zwingend eine Retouren-Sendungsnummer für die API-Bestätigung.
                    </p>
                  )}
                </div>

                {showManualShipModal.marketplace && showManualShipModal.marketplace !== 'manual' && (
                  <div className="flex items-center gap-2 pt-2">
                    <input
                      type="checkbox"
                      id="manualConfirmMarketplace"
                      checked={manualConfirmMarketplace}
                      onChange={(e) => setManualConfirmMarketplace(e.target.checked)}
                      className="w-4 h-4 rounded text-emerald-600 border-slate-300 focus:ring-emerald-500"
                    />
                    <label htmlFor="manualConfirmMarketplace" className="text-xs font-semibold text-slate-700 cursor-pointer select-none">
                      Versandbestätigung an Marktplatz ({formatMarketplaceName(showManualShipModal.marketplace)}) übertragen
                    </label>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-8 flex gap-4 pt-4 border-t border-slate-100">
              <button 
                type="button"
                onClick={() => setShowManualShipModal(null)} 
                className="flex-1 py-3 border border-slate-200 rounded-xl font-bold text-slate-500 hover:bg-slate-50 hover:text-slate-700 transition-colors text-sm"
              >
                Abbrechen
              </button>
              <button 
                type="submit"
                disabled={isManualShipping}
                className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-black shadow-lg shadow-emerald-600/20 transition-all text-sm disabled:opacity-50"
              >
                {isManualShipping ? 'Übertrage...' : 'Als versendet markieren'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Schedule Later Shipment Modal */}
      {laterShipmentModalConfig.show && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div 
            className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" 
            onClick={() => !isSavingLaterShipment && setLaterShipmentModalConfig({ show: false, isBulk: false })}
          />
          <div className="relative bg-white rounded-2xl p-6 shadow-2xl w-full max-w-lg border border-slate-200 flex flex-col max-h-[85vh] overflow-hidden animate-in fade-in zoom-in-95 duration-200">
            <div className="mb-5">
              <div className="flex items-center justify-between mb-2">
                <span className="bg-purple-100 text-purple-800 px-3 py-1 rounded-lg text-xs font-black tracking-wider uppercase flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" /> Späterer Versand
                </span>
                <button
                  type="button"
                  onClick={() => !isSavingLaterShipment && setLaterShipmentModalConfig({ show: false, isBulk: false })}
                  disabled={isSavingLaterShipment}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
                  title="Schließen"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <h3 className="text-xl font-black text-slate-900">
                {laterShipmentModalConfig.isBulk ? 'Sammelterminierung: Späterer Versand' : 'Versandtermin planen'}
              </h3>
              <p className="text-slate-500 text-sm mt-1">
                {laterShipmentModalConfig.isBulk ? (
                  <span>Geplantes Versanddatum für <strong>{laterShipmentModalConfig.orderNumber}</strong> festlegen.</span>
                ) : (
                  <span>
                    Bestellung <strong>{laterShipmentModalConfig.orderNumber}</strong>
                    {laterShipmentModalConfig.customerName ? ` • ${laterShipmentModalConfig.customerName}` : ''}
                  </span>
                )}
              </p>
            </div>

            <div className="flex-1 overflow-y-auto pr-1 space-y-4">
              <div className="p-4 border border-slate-100 rounded-2xl bg-slate-50/70 space-y-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
                    Wann soll der Versand erfolgen?
                  </label>
                  <div className="relative">
                    <input 
                      type="date"
                      value={laterShipmentDateInput}
                      onChange={(e) => setLaterShipmentDateInput(e.target.value)}
                      min={new Date().toISOString().split('T')[0]}
                      className="w-full text-sm p-3 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-purple-500 bg-white !text-slate-900 placeholder:!text-slate-500 font-medium shadow-xs"
                    />
                  </div>
                </div>

                {/* Quick Presets */}
                <div>
                  <label className="block text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2">
                    Schnellauswahl
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setDatePreset(1)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200 hover:border-purple-200 text-xs font-semibold transition-all shadow-xs"
                    >
                      Morgen
                    </button>
                    <button
                      type="button"
                      onClick={() => setDatePreset(3)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200 hover:border-purple-200 text-xs font-semibold transition-all shadow-xs"
                    >
                      In 3 Tagen
                    </button>
                    <button
                      type="button"
                      onClick={() => setDatePreset(7)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200 hover:border-purple-200 text-xs font-semibold transition-all shadow-xs"
                    >
                      In 1 Woche
                    </button>
                    <button
                      type="button"
                      onClick={() => setDatePreset(14)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200 hover:border-purple-200 text-xs font-semibold transition-all shadow-xs"
                    >
                      In 2 Wochen
                    </button>
                    <button
                      type="button"
                      onClick={() => setDatePreset(30)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200 hover:border-purple-200 text-xs font-semibold transition-all shadow-xs"
                    >
                      In 1 Monat
                    </button>
                  </div>
                </div>

                <div className="bg-purple-50/70 border border-purple-100 rounded-xl p-3 text-xs text-purple-900 flex items-start gap-2">
                  <Clock className="w-4 h-4 text-purple-600 shrink-0 mt-0.5" />
                  <span>
                    Die Bestellung verbleibt im Status <strong>Späterer Versand</strong>. Das geplante Datum wird in der Übersicht und in den Bestelldetails gut sichtbar hervorgehoben.
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-between gap-3 pt-4 border-t border-slate-100">
              {laterShipmentDateInput && (
                <button
                  type="button"
                  onClick={() => handleSaveLaterShipment(true)}
                  disabled={isSavingLaterShipment}
                  className="py-2.5 px-3 rounded-xl text-xs font-semibold text-slate-500 hover:text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50"
                  title="Versanddatum löschen und nur als späterer Versand belassen"
                >
                  Datum entfernen
                </button>
              )}
              <div className="flex gap-3 ml-auto">
                <button 
                  type="button"
                  onClick={() => setLaterShipmentModalConfig({ show: false, isBulk: false })}
                  disabled={isSavingLaterShipment}
                  className="py-2.5 px-4 border border-slate-200 rounded-xl font-bold text-slate-500 hover:bg-slate-50 hover:text-slate-700 transition-colors text-sm"
                >
                  Abbrechen
                </button>
                <button 
                  type="button"
                  onClick={() => handleSaveLaterShipment(false)}
                  disabled={isSavingLaterShipment}
                  className="py-2.5 px-5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl font-bold shadow-lg shadow-purple-600/20 transition-all text-sm disabled:opacity-50 flex items-center gap-2"
                >
                  {isSavingLaterShipment ? (
                    <>
                      <svg className="animate-spin h-4 w-4 text-white" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                      Speichere...
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      {laterShipmentDateInput ? 'Termin speichern' : 'Später versenden'}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>

      {/* Floating Toast Notification */}
      {toast && (
        <div className={`fixed top-6 right-6 z-[99999] flex items-center gap-3 bg-white/95 backdrop-blur-md border shadow-2xl p-4 rounded-xl max-w-md animate-in slide-in-from-top-5 duration-300 ${
          toast.type === 'error' ? 'border-rose-200 bg-rose-50/30' :
          toast.type === 'success' ? 'border-emerald-100' :
          'border-slate-100'
        }`}>
          <div className={`p-2 rounded-lg ${
            toast.type === 'success' ? 'bg-emerald-50 text-emerald-600' :
            toast.type === 'error' ? 'bg-rose-50 text-rose-600' :
            'bg-blue-50 text-blue-600'
          }`}>
            {toast.type === 'success' && (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            )}
            {toast.type === 'error' && (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            )}
            {toast.type === 'info' && (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-bold text-slate-800 break-words whitespace-pre-wrap">{toast.message}</p>
          </div>
          <button 
            onClick={() => setToast(null)} 
            className="text-slate-400 hover:text-slate-600 transition-colors p-1"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* Otto Refund Modal */}
      {showOttoRefundModal && (
        <OttoRefundModal
          order={showOttoRefundModal}
          onClose={() => setShowOttoRefundModal(null)}
        />
      )}

      {showDecathlonRefundModal && (
        <DecathlonRefundModal
          order={showDecathlonRefundModal}
          onClose={() => setShowDecathlonRefundModal(null)}
        />
      )}

      {/* Split Order Modal (Splittversand) */}
      {splitOrderModal && (
        <SplitOrderModal
          order={splitOrderModal}
          isOpen={!!splitOrderModal}
          onClose={() => setSplitOrderModal(null)}
          onSuccess={(res) => {
            showToast(res.message, 'success')
            router.refresh()
          }}
        />
      )}

      {/* Cancel Order Modal */}
      {cancelOrderModal && (
        <CancelOrderModal
          order={cancelOrderModal}
          isOpen={!!cancelOrderModal}
          onClose={() => setCancelOrderModal(null)}
          onSuccess={(res) => {
            showToast(res.message, 'success')
            router.refresh()
          }}
        />
      )}

      {/* Cancel & Reissue Invoice Modal (Rechnungsstorno ohne Erstattung) */}
      {reissueInvoiceModal && (
        <CancelAndReissueInvoiceModal
          key={`${reissueInvoiceModal.id}-${reissueInvoiceModal.invoiceId || 'none'}-${reissueInvoiceModal.invoice?.status || 'none'}`}
          order={reissueInvoiceModal}
          isOpen={!!reissueInvoiceModal}
          onClose={() => setReissueInvoiceModal(null)}
          onSuccess={(res) => {
            showToast(res.message, 'success')
            router.refresh()
          }}
        />
      )}

      {/* DHL Return Label Weight Modal */}
      {dhlReturnLabelModalOrder && (() => {
        const suggestion = getSuggestedDhlReturnWeight(dhlReturnLabelModalOrder)
        return (
          <DhlReturnLabelModal
            key={dhlReturnLabelModalOrder.id}
            order={dhlReturnLabelModalOrder}
            isOpen={!!dhlReturnLabelModalOrder}
            initialWeight={suggestion.weight}
            weightSourceLabel={suggestion.sourceLabel}
            isSubmitting={isGeneratingReturnLabelId === dhlReturnLabelModalOrder.id}
            onClose={() => setDhlReturnLabelModalOrder(null)}
            onConfirm={(targetOrder, weightKg) =>
              handleGenerateSingleDhlReturnLabel(targetOrder as OrderWithItems, weightKg)
            }
          />
        )
      })()}
    </div>
  )
}
