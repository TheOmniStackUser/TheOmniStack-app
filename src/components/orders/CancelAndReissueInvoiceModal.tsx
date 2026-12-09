'use client'

import React, { useState, useEffect, useMemo } from 'react'
import {
  cancelAndReissueOrderInvoiceAction,
  type CancelAndReissueInvoiceOptions,
} from '@/app/actions/orders'
import { validateVatAction } from '@/app/actions/customers'
import { resolveBillingAddress, type OrderAddressLike } from '@/lib/order-address'
import { EU_COUNTRIES, get2LetterCountryCode } from '@/lib/countries'
import {
  FileX2,
  FilePlus2,
  AlertTriangle,
  X,
  Loader2,
  CheckCircle2,
  ShieldCheck,
  Building2,
  ChevronDown,
  ChevronUp,
  Info,
  ReceiptText,
} from 'lucide-react'

interface ReissueOrderItem {
  id?: string
  quantity?: string | number | null
  unitPrice?: string | number | null
  taxRate?: string | number | null
}

interface ReissueRawPayload {
  manualMetadata?: {
    taxOption?: string
    recipientVatId?: string
    customText?: string
  }
  manualBillingAddress?: {
    vatId?: string
  }
  rawOrder?: {
    BuyerTaxInfo?: {
      TaxClassifications?: Array<{ Value?: string }>
    }
  }
  customer?: {
    vat_number?: string
  }
}

export interface ReissueOrderInput extends OrderAddressLike {
  id: string
  marketplaceOrderId?: string | null
  currency?: string | null
  invoiceId?: string | null
  items?: ReissueOrderItem[]
  invoice?: (NonNullable<OrderAddressLike['invoice']> & {
    status?: string | null
    invoiceNumber?: string | null
  }) | null
}

interface CancelAndReissueInvoiceModalProps {
  order: ReissueOrderInput
  isOpen: boolean
  onClose: () => void
  onSuccess: (result: {
    message: string
    mode?: string
    newInvoiceId?: string
    newInvoiceNumber?: string
    cancellationInvoiceNumber?: string
  }) => void
}

type TaxOptionValue = NonNullable<CancelAndReissueInvoiceOptions['taxOption']>

const TAX_OPTIONS: {
  value: TaxOptionValue
  label: string
  hint: string
  taxExempt: boolean
}[] = [
  {
    value: 'innergemeinschaftlich',
    label: 'Steuerfreie innergemeinschaftliche Lieferung (EU B2B, 0% MwSt.)',
    hint: '§ 4 Nr. 1b i.V.m. § 6a UStG – für EU-Unternehmen mit gültiger USt-IdNr. (z.B. Polen).',
    taxExempt: true,
  },
  {
    value: 'eu_vat_id',
    label: 'Reverse Charge – EU mit USt-IdNr. (0% MwSt.)',
    hint: 'Steuerschuldnerschaft des Leistungsempfängers (Reverse Charge).',
    taxExempt: true,
  },
  {
    value: 'standard',
    label: 'Standardbesteuerung (bisherige MwSt.-Sätze beibehalten)',
    hint: 'Behält die vorhandenen MwSt.-Sätze der Bestellpositionen bei (z.B. bei reiner Adresskorrektur).',
    taxExempt: false,
  },
  {
    value: 'drittland',
    label: 'Nicht steuerbare Lieferung – Drittland (0% MwSt.)',
    hint: 'Für Lieferungen in Nicht-EU-Länder (z.B. Schweiz, UK).',
    taxExempt: true,
  },
  {
    value: 'ausfuhr',
    label: 'Steuerfreie Ausfuhrlieferung § 4 Nr. 1a UStG (0% MwSt.)',
    hint: 'Ausfuhrlieferung in das Drittlandsgebiet.',
    taxExempt: true,
  },
  {
    value: 'reverse_charge',
    label: 'Steuerschuldwechsel § 13b UStG – Inland (0% MwSt.)',
    hint: 'Steuerschuldnerschaft des Leistungsempfängers im Inland.',
    taxExempt: true,
  },
  {
    value: 'kleinunternehmer',
    label: 'Kleinunternehmerregelung § 19 UStG (0% MwSt.)',
    hint: 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.',
    taxExempt: true,
  },
]

const EU_NON_DE_CODES = new Set(
  EU_COUNTRIES.map((c) => c.code.toUpperCase()).filter((code) => code !== 'DE')
)

function getRawPayload(order: ReissueOrderInput): ReissueRawPayload {
  if (order.rawPayload && typeof order.rawPayload === 'object') {
    return order.rawPayload as ReissueRawPayload
  }
  return {}
}

function extractInitialVatId(order: ReissueOrderInput): string {
  const raw = getRawPayload(order)
  return (
    raw.manualMetadata?.recipientVatId ||
    raw.manualBillingAddress?.vatId ||
    raw.rawOrder?.BuyerTaxInfo?.TaxClassifications?.[0]?.Value ||
    raw.customer?.vat_number ||
    ''
  )
}

function resolveInitialTaxOption(order: ReissueOrderInput, country2: string): TaxOptionValue {
  const existingTaxOpt = getRawPayload(order).manualMetadata?.taxOption
  const matched = TAX_OPTIONS.find((t) => t.value === existingTaxOpt)
  if (matched) return matched.value
  if (EU_NON_DE_CODES.has(country2)) return 'innergemeinschaftlich'
  return 'standard'
}

export function CancelAndReissueInvoiceModal({
  order,
  isOpen,
  onClose,
  onSuccess,
}: CancelAndReissueInvoiceModalProps) {
  const isAlreadyCancelled = Boolean(
    order.invoiceId && order.invoice?.status === 'cancelled'
  )

  const initialResolved = useMemo(() => resolveBillingAddress(order), [order])
  const initialCountry2 = get2LetterCountryCode(
    initialResolved?.country || order.shippingCountry || 'DE'
  )

  const [mode, setMode] = useState<'cancel_and_reissue' | 'cancel_only' | 'reissue_only'>(
    isAlreadyCancelled ? 'reissue_only' : 'cancel_and_reissue'
  )
  const [taxOption, setTaxOption] = useState<TaxOptionValue>(() =>
    resolveInitialTaxOption(order, initialCountry2)
  )
  const [recipientVatId, setRecipientVatId] = useState<string>(() =>
    extractInitialVatId(order)
  )
  const [priceMode, setPriceMode] = useState<'keep_net' | 'keep_gross_as_net'>('keep_net')
  const [reason, setReason] = useState<string>('')
  const [customText, setCustomText] = useState<string>(
    () => getRawPayload(order).manualMetadata?.customText || ''
  )

  // Editable billing address
  const [showBillingEditor, setShowBillingEditor] = useState<boolean>(false)
  const [billingName, setBillingName] = useState<string>(
    () => initialResolved?.name || order.buyerName || order.shippingName || ''
  )
  const [billingCompany, setBillingCompany] = useState<string>(
    () => initialResolved?.company || order.buyerCompany || order.shippingCompany || ''
  )
  const [billingAddressAddition, setBillingAddressAddition] = useState<string>(
    () => initialResolved?.addressAddition || ''
  )
  const [billingStreet, setBillingStreet] = useState<string>(
    () => initialResolved?.street || order.shippingStreet || ''
  )
  const [billingZip, setBillingZip] = useState<string>(
    () => initialResolved?.zip || order.shippingZip || ''
  )
  const [billingCity, setBillingCity] = useState<string>(
    () => initialResolved?.city || order.shippingCity || ''
  )
  const [billingCountry, setBillingCountry] = useState<string>(() => initialCountry2)
  const [billingEmail, setBillingEmail] = useState<string>(
    () => initialResolved?.email || order.buyerEmail || ''
  )
  const [billingPhone, setBillingPhone] = useState<string>(
    () => initialResolved?.phone || order.buyerPhone || ''
  )

  // VIES VAT validation state
  const [isCheckingVat, setIsCheckingVat] = useState<boolean>(false)
  const [vatCheckResult, setVatCheckResult] = useState<{
    isValid: boolean
    vatId: string
    name?: string
    address?: string
    warning?: string
  } | null>(null)

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose()
      }
    }
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown)
    }
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, isSubmitting, onClose])

  const selectedTaxMeta = useMemo(
    () => TAX_OPTIONS.find((t) => t.value === taxOption) || TAX_OPTIONS[0],
    [taxOption]
  )

  const currentItems = useMemo(() => order.items || [], [order.items])

  const hasCurrentTax = useMemo(
    () => currentItems.some((item) => parseFloat(String(item.taxRate || '0')) > 0),
    [currentItems]
  )

  const pricePreview = useMemo(() => {
    let oldNet = 0
    let oldGross = 0
    let newNet = 0

    for (const item of currentItems) {
      const qty = parseFloat(String(item.quantity || '1'))
      const unitNet = parseFloat(String(item.unitPrice || '0'))
      const rate = parseFloat(String(item.taxRate || '0'))
      if (!Number.isFinite(qty) || !Number.isFinite(unitNet)) continue

      const lineNet = unitNet * qty
      const lineGross = unitNet * (1 + rate) * qty
      oldNet += lineNet
      oldGross += lineGross

      if (selectedTaxMeta.taxExempt) {
        newNet += priceMode === 'keep_gross_as_net' ? lineGross : lineNet
      } else {
        newNet += lineNet
      }
    }

    const oldTax = Math.max(0, oldGross - oldNet)
    const newTax = selectedTaxMeta.taxExempt ? 0 : oldTax
    const newGross = selectedTaxMeta.taxExempt ? newNet : oldGross

    return {
      oldNet,
      oldTax,
      oldGross,
      newNet,
      newTax,
      newGross,
    }
  }, [currentItems, selectedTaxMeta.taxExempt, priceMode])

  if (!isOpen || !order) return null

  const currency = order.currency || 'EUR'
  const formatMoney = (val: number) =>
    new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency,
    }).format(val)

  const handleValidateVat = async () => {
    const clean = recipientVatId.trim().replace(/\s+/g, '').toUpperCase()
    if (!clean || clean.length < 5) {
      setVatCheckResult({
        isValid: false,
        vatId: clean,
        warning: 'Bitte eine vollständige USt-IdNr. eingeben (z.B. PL1234567890).',
      })
      return
    }

    setIsCheckingVat(true)
    setVatCheckResult(null)
    try {
      const res = await validateVatAction(clean, undefined, 'VIES')
      const resWarning =
        'warning' in res && typeof res.warning === 'string' ? res.warning : undefined
      setVatCheckResult({
        isValid: Boolean(res.isValid),
        vatId: res.vatId || clean,
        name: res.name && res.name !== '---' ? res.name : undefined,
        address: res.address && res.address !== '---' ? res.address : undefined,
        warning: resWarning,
      })
      if (res.vatId) {
        setRecipientVatId(res.vatId)
      }
    } catch (err: unknown) {
      setVatCheckResult({
        isValid: false,
        vatId: clean,
        warning:
          err instanceof Error ? err.message : 'USt-IdNr. konnte nicht geprüft werden.',
      })
    } finally {
      setIsCheckingVat(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setIsSubmitting(true)
    setError(null)

    try {
      const effectiveMode = isAlreadyCancelled ? 'reissue_only' : mode
      const result = await cancelAndReissueOrderInvoiceAction(order.id, {
        mode: effectiveMode,
        reason: reason.trim() || undefined,
        taxOption: effectiveMode === 'cancel_only' ? undefined : taxOption,
        recipientVatId:
          effectiveMode === 'cancel_only' ? undefined : recipientVatId.trim() || undefined,
        priceMode:
          effectiveMode === 'cancel_only' || !selectedTaxMeta.taxExempt
            ? undefined
            : priceMode,
        billingAddress:
          effectiveMode === 'cancel_only'
            ? undefined
            : {
                name: billingName.trim(),
                company: billingCompany.trim(),
                addressAddition: billingAddressAddition.trim(),
                street: billingStreet.trim(),
                zip: billingZip.trim(),
                city: billingCity.trim(),
                country: billingCountry.trim().toUpperCase() || 'DE',
                email: billingEmail.trim(),
                phone: billingPhone.trim(),
              },
        customText: effectiveMode === 'cancel_only' ? undefined : customText,
      })

      if (result.error) {
        setError(result.error)
      } else {
        onSuccess({
          message:
            result.message ||
            (effectiveMode === 'cancel_only'
              ? 'Rechnung wurde erfolgreich storniert.'
              : 'Neue Rechnung wurde erfolgreich erstellt.'),
          mode: result.mode,
          newInvoiceId: 'newInvoiceId' in result ? result.newInvoiceId : undefined,
          newInvoiceNumber: 'newInvoiceNumber' in result ? result.newInvoiceNumber : undefined,
          cancellationInvoiceNumber: result.cancellationInvoiceNumber,
        })
        onClose()
      }
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Fehler beim Verarbeiten der Rechnung.'
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  const showReissueFields = isAlreadyCancelled || mode === 'cancel_and_reissue'

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm transition-opacity"
        onClick={() => !isSubmitting && onClose()}
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="cancel-reissue-invoice-title"
        className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200 border border-slate-100 flex flex-col max-h-[92vh]"
      >
        {/* Header */}
        <div className="p-5 sm:p-6 border-b border-slate-100 bg-gradient-to-r from-amber-50/70 to-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-xl border flex items-center justify-center shadow-sm ${
                isAlreadyCancelled
                  ? 'bg-emerald-100 border-emerald-200 text-emerald-700'
                  : 'bg-amber-100 border-amber-200 text-amber-700'
              }`}
            >
              {isAlreadyCancelled ? (
                <FilePlus2 className="w-5 h-5" />
              ) : (
                <FileX2 className="w-5 h-5" />
              )}
            </div>
            <div>
              <h3
                id="cancel-reissue-invoice-title"
                className="text-lg font-bold text-slate-900"
              >
                {isAlreadyCancelled
                  ? 'Neue Rechnung erstellen'
                  : 'Rechnung stornieren & neu erstellen'}
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Bestellung: {order.marketplaceOrderId || order.id}
                {order.invoice?.invoiceNumber && (
                  <>
                    {' '}
                    · Aktuelle RG:{' '}
                    <span className="font-mono font-semibold text-slate-700">
                      {order.invoice.invoiceNumber}
                    </span>
                    {isAlreadyCancelled && (
                      <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-bold">
                        Storniert
                      </span>
                    )}
                  </>
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => !isSubmitting && onClose()}
            className="text-slate-400 hover:text-slate-600 hover:bg-slate-100 p-2 rounded-full transition-colors"
            aria-label="Dialog schließen"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-5 overflow-y-auto">
          {error && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2.5 text-red-700 text-sm">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              <span>{error}</span>
            </div>
          )}

          {/* Reassurance Banner */}
          <div className="p-3.5 bg-blue-50/70 border border-blue-200/80 rounded-xl flex items-start gap-2.5 text-xs text-blue-900">
            <Info className="w-4 h-4 mt-0.5 shrink-0 text-blue-600" />
            <div className="space-y-0.5">
              <p className="font-bold">Rechnungsstorno ohne Erstattung & ohne Auftragsabbruch</p>
              <p className="text-blue-800">
                {isAlreadyCancelled
                  ? 'Die bisherige Rechnung wurde bereits GoBD-konform storniert. Es wird keine Erstattung ausgelöst und der Bestellstatus bleibt unverändert.'
                  : 'Die Bestellung bleibt aktiv und es wird keine Rückerstattung am Marktplatz ausgelöst. Für die alte Rechnung wird automatisch ein GoBD-konformer Stornobeleg erstellt.'}
              </p>
            </div>
          </div>

          {/* Mode Selector (only when invoice is not yet cancelled) */}
          {!isAlreadyCancelled && (
            <div className="space-y-2">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider">
                Gewünschter Ablauf
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setMode('cancel_and_reissue')}
                  className={`text-left p-3.5 rounded-xl border-2 transition-all ${
                    mode === 'cancel_and_reissue'
                      ? 'border-blue-600 bg-blue-50/50 shadow-xs'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <ReceiptText
                      className={`w-4 h-4 ${
                        mode === 'cancel_and_reissue' ? 'text-blue-600' : 'text-slate-400'
                      }`}
                    />
                    <span className="text-sm font-bold text-slate-900">
                      Stornieren & neu erstellen
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 mt-1">
                    Storniert die alte Rechnung und erstellt direkt eine korrigierte neue Rechnung (z.B. B2B 0% MwSt.).
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setMode('cancel_only')}
                  className={`text-left p-3.5 rounded-xl border-2 transition-all ${
                    mode === 'cancel_only'
                      ? 'border-amber-600 bg-amber-50/50 shadow-xs'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <FileX2
                      className={`w-4 h-4 ${
                        mode === 'cancel_only' ? 'text-amber-600' : 'text-slate-400'
                      }`}
                    />
                    <span className="text-sm font-bold text-slate-900">
                      Nur Rechnung stornieren
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 mt-1">
                    Erstellt nur den Stornobeleg ohne Erstattung. Eine neue Rechnung kann danach separat erstellt werden.
                  </p>
                </button>
              </div>
            </div>
          )}

          {/* New Invoice Settings */}
          {showReissueFields && (
            <div className="space-y-4 pt-1 border-t border-slate-100">
              <div className="text-xs font-bold text-slate-700 uppercase tracking-wider pt-2">
                Einstellungen für die neue Rechnung
              </div>

              {/* Tax Option */}
              <div className="space-y-1.5">
                <label
                  htmlFor="reissue-tax-option"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Steuerliche Behandlung / MwSt.-Regel
                </label>
                <select
                  id="reissue-tax-option"
                  value={taxOption}
                  onChange={(e) => setTaxOption(e.target.value as TaxOptionValue)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 shadow-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                >
                  {TAX_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value} className="text-slate-900">
                      {opt.label}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-slate-500">{selectedTaxMeta.hint}</p>
              </div>

              {/* Recipient VAT ID + VIES Verification */}
              <div className="space-y-1.5">
                <label
                  htmlFor="reissue-vat-id"
                  className="block text-xs font-semibold text-slate-700"
                >
                  USt-IdNr. des Kunden (VAT ID)
                  {(taxOption === 'innergemeinschaftlich' || taxOption === 'eu_vat_id') && (
                    <span className="ml-1.5 text-blue-600 font-normal">
                      (wird auf der neuen Rechnung ausgewiesen)
                    </span>
                  )}
                </label>
                <div className="flex gap-2">
                  <input
                    id="reissue-vat-id"
                    type="text"
                    value={recipientVatId}
                    onChange={(e) => {
                      setRecipientVatId(e.target.value.toUpperCase())
                      setVatCheckResult(null)
                    }}
                    placeholder="z.B. PL1234567890"
                    className="flex-1 rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-mono font-semibold text-slate-900 placeholder:text-slate-500 shadow-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                  <button
                    type="button"
                    onClick={handleValidateVat}
                    disabled={isCheckingVat || !recipientVatId.trim()}
                    className="px-3.5 py-2.5 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 text-xs font-bold text-slate-800 transition-colors flex items-center gap-1.5 disabled:opacity-50 shrink-0"
                  >
                    {isCheckingVat ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-3.5 h-3.5 text-blue-600" />
                    )}
                    VIES prüfen
                  </button>
                </div>

                {vatCheckResult && (
                  <div
                    className={`p-2.5 rounded-xl border text-xs flex items-start justify-between gap-2 ${
                      vatCheckResult.isValid
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-red-50 border-red-200 text-red-800'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      {vatCheckResult.isValid ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                      )}
                      <div>
                        <p className="font-bold">
                          {vatCheckResult.isValid
                            ? `USt-IdNr. ${vatCheckResult.vatId} ist gültig`
                            : `USt-IdNr. ${vatCheckResult.vatId} konnte nicht als gültig bestätigt werden`}
                        </p>
                        {vatCheckResult.name && (
                          <p className="text-[11px] mt-0.5">Firma: {vatCheckResult.name}</p>
                        )}
                        {vatCheckResult.address && (
                          <p className="text-[11px]">Adresse: {vatCheckResult.address}</p>
                        )}
                        {vatCheckResult.warning && (
                          <p className="text-[11px] mt-0.5">{vatCheckResult.warning}</p>
                        )}
                      </div>
                    </div>
                    {vatCheckResult.isValid && vatCheckResult.name && !billingCompany && (
                      <button
                        type="button"
                        onClick={() => {
                          setBillingCompany(vatCheckResult.name || '')
                          setShowBillingEditor(true)
                        }}
                        className="px-2 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-semibold hover:bg-emerald-700 shrink-0"
                      >
                        Firma übernehmen
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Price Calculation Mode when switching to 0% VAT */}
              {selectedTaxMeta.taxExempt && hasCurrentTax && (
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-slate-700">
                    Preisberechnung bei Umstellung auf 0% MwSt.
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <label
                      className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition-all ${
                        priceMode === 'keep_net'
                          ? 'border-blue-500 bg-blue-50/40'
                          : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
                    >
                      <input
                        type="radio"
                        name="priceMode"
                        value="keep_net"
                        checked={priceMode === 'keep_net'}
                        onChange={() => setPriceMode('keep_net')}
                        className="mt-0.5 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="text-xs">
                        <span className="font-bold text-slate-900 block">
                          Nettopreise beibehalten (MwSt. entfernen)
                        </span>
                        <span className="text-slate-600 block mt-0.5">
                          Die bisherige MwSt. wird herausgerechnet. Neuer Gesamtbetrag = Nettobetrag.
                        </span>
                      </div>
                    </label>

                    <label
                      className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition-all ${
                        priceMode === 'keep_gross_as_net'
                          ? 'border-blue-500 bg-blue-50/40'
                          : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
                    >
                      <input
                        type="radio"
                        name="priceMode"
                        value="keep_gross_as_net"
                        checked={priceMode === 'keep_gross_as_net'}
                        onChange={() => setPriceMode('keep_gross_as_net')}
                        className="mt-0.5 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="text-xs">
                        <span className="font-bold text-slate-900 block">
                          Gesamtbetrag unverändert (Brutto = Netto)
                        </span>
                        <span className="text-slate-600 block mt-0.5">
                          Falls der Kunde bereits netto bezahlt hat und die MwSt. fälschlich herausgerechnet wurde.
                        </span>
                      </div>
                    </label>
                  </div>
                </div>
              )}

              {/* Live Calculation Preview */}
              <div className="grid grid-cols-2 gap-3 bg-slate-50 border border-slate-200/80 rounded-xl p-3.5 text-xs">
                <div className="space-y-1">
                  <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                    Aktuelle Werte
                  </div>
                  <div className="flex justify-between text-slate-600">
                    <span>Netto:</span>
                    <span className="font-mono">{formatMoney(pricePreview.oldNet)}</span>
                  </div>
                  <div className="flex justify-between text-slate-600">
                    <span>MwSt.:</span>
                    <span className="font-mono">{formatMoney(pricePreview.oldTax)}</span>
                  </div>
                  <div className="flex justify-between font-bold text-slate-900 pt-1 border-t border-slate-200">
                    <span>Gesamt:</span>
                    <span className="font-mono">{formatMoney(pricePreview.oldGross)}</span>
                  </div>
                </div>

                <div className="space-y-1 pl-3 border-l border-slate-200">
                  <div className="text-[11px] font-bold text-blue-700 uppercase tracking-wider">
                    Neue Rechnung (Vorschau)
                  </div>
                  <div className="flex justify-between text-slate-700">
                    <span>Netto:</span>
                    <span className="font-mono">{formatMoney(pricePreview.newNet)}</span>
                  </div>
                  <div className="flex justify-between text-slate-700">
                    <span>MwSt.:</span>
                    <span className="font-mono">{formatMoney(pricePreview.newTax)}</span>
                  </div>
                  <div className="flex justify-between font-bold text-blue-900 pt-1 border-t border-slate-200">
                    <span>Gesamt:</span>
                    <span className="font-mono">{formatMoney(pricePreview.newGross)}</span>
                  </div>
                </div>
              </div>

              {/* Collapsible Billing Address Editor */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowBillingEditor((v) => !v)}
                  className="w-full px-3.5 py-2.5 bg-slate-50 hover:bg-slate-100/80 flex items-center justify-between text-xs font-bold text-slate-700 transition-colors"
                >
                  <span className="flex items-center gap-2">
                    <Building2 className="w-3.5 h-3.5 text-slate-500" />
                    Rechnungsadresse prüfen / anpassen ({billingCompany || billingName || 'Empfänger'},{' '}
                    {billingCountry})
                  </span>
                  {showBillingEditor ? (
                    <ChevronUp className="w-4 h-4 text-slate-400" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-slate-400" />
                  )}
                </button>

                {showBillingEditor && (
                  <div className="p-3.5 bg-white space-y-2.5 border-t border-slate-200">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Firma (B2B)
                        </label>
                        <input
                          type="text"
                          value={billingCompany}
                          onChange={(e) => setBillingCompany(e.target.value)}
                          placeholder="Firmenname"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Ansprechpartner / Name
                        </label>
                        <input
                          type="text"
                          value={billingName}
                          onChange={(e) => setBillingName(e.target.value)}
                          placeholder="Vor- und Nachname"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Straße & Hausnummer
                        </label>
                        <input
                          type="text"
                          value={billingStreet}
                          onChange={(e) => setBillingStreet(e.target.value)}
                          placeholder="Straße und Hausnummer"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Adresszusatz
                        </label>
                        <input
                          type="text"
                          value={billingAddressAddition}
                          onChange={(e) => setBillingAddressAddition(e.target.value)}
                          placeholder="Optional"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          PLZ
                        </label>
                        <input
                          type="text"
                          value={billingZip}
                          onChange={(e) => setBillingZip(e.target.value)}
                          placeholder="PLZ"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Stadt
                        </label>
                        <input
                          type="text"
                          value={billingCity}
                          onChange={(e) => setBillingCity(e.target.value)}
                          placeholder="Stadt"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Land (ISO-2)
                        </label>
                        <input
                          type="text"
                          value={billingCountry}
                          onChange={(e) => setBillingCountry(e.target.value.toUpperCase())}
                          maxLength={3}
                          placeholder="PL"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-mono uppercase text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          E-Mail
                        </label>
                        <input
                          type="email"
                          value={billingEmail}
                          onChange={(e) => setBillingEmail(e.target.value)}
                          placeholder="kunde@firma.pl"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Telefon
                        </label>
                        <input
                          type="text"
                          value={billingPhone}
                          onChange={(e) => setBillingPhone(e.target.value)}
                          placeholder="Optional"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Optional custom text on invoice */}
              <div className="space-y-1.5">
                <label
                  htmlFor="reissue-custom-text"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Zusätzlicher Hinweistext auf der neuen Rechnung (optional)
                </label>
                <textarea
                  id="reissue-custom-text"
                  rows={2}
                  value={customText}
                  onChange={(e) => setCustomText(e.target.value)}
                  placeholder="Optionaler Text im Rechnungsdokument (leer lassen für Standardtext)"
                  className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-500 shadow-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 resize-none"
                />
              </div>
            </div>
          )}

          {/* Internal Reason / Note */}
          <div className="space-y-1.5">
            <label
              htmlFor="reissue-reason"
              className="block text-xs font-bold text-slate-700 uppercase tracking-wider"
            >
              Interne Begründung / Protokollnotiz (optional)
            </label>
            <input
              id="reissue-reason"
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="z.B. B2B-Bestellung Polen mit polnischer USt-IdNr., Korrektur ohne Erstattung"
              className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-500 shadow-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-100">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 rounded-xl text-sm font-semibold text-slate-700 bg-white hover:bg-slate-50 transition-colors disabled:opacity-50"
            >
              Abbrechen
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className={`px-4 py-2 text-white rounded-xl text-sm font-semibold shadow-sm transition-colors flex items-center gap-2 disabled:opacity-50 ${
                !isAlreadyCancelled && mode === 'cancel_only'
                  ? 'bg-amber-600 hover:bg-amber-700 active:bg-amber-800'
                  : 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800'
              }`}
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Wird verarbeitet...
                </>
              ) : isAlreadyCancelled ? (
                <>
                  <FilePlus2 className="w-4 h-4" />
                  Neue Rechnung erstellen
                </>
              ) : mode === 'cancel_only' ? (
                <>
                  <FileX2 className="w-4 h-4" />
                  Nur Rechnung stornieren
                </>
              ) : (
                <>
                  <ReceiptText className="w-4 h-4" />
                  Stornieren & neue RG erstellen
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
