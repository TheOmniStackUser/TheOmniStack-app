'use client'

import React, { useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, Loader2, Package, RotateCcw, Scale, X } from 'lucide-react'
import type { Order, OrderItem } from '@/db/schema/orders'
import { getOrderDisplayNumber } from '@/lib/order-number'

type OrderForReturnLabel = Order & {
  items?: OrderItem[]
}

interface DhlReturnLabelModalProps {
  order: OrderForReturnLabel | null
  isOpen: boolean
  initialWeight: number
  weightSourceLabel: string
  isSubmitting: boolean
  onClose: () => void
  onConfirm: (order: OrderForReturnLabel, weightKg: number) => void
}

const DHL_WEIGHT_PRESETS = [1, 2, 3, 5, 10, 20, 31.5]
const MIN_WEIGHT_KG = 0.01
const MAX_WEIGHT_KG = 31.5

function formatWeightDisplay(weight: number): string {
  return Number(weight.toFixed(2)).toString().replace('.', ',')
}

function parseWeightInput(raw: string): number | null {
  const normalized = raw.trim().replace(',', '.')
  if (!normalized) return null
  const num = Number(normalized)
  if (!Number.isFinite(num)) return null
  return num
}

export function DhlReturnLabelModal({
  order,
  isOpen,
  initialWeight,
  weightSourceLabel,
  isSubmitting,
  onClose,
  onConfirm,
}: DhlReturnLabelModalProps) {
  const titleId = useId()
  const weightInputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)

  const getInitialFormattedWeight = () => {
    const safeInitial =
      Number.isFinite(initialWeight) && initialWeight >= MIN_WEIGHT_KG && initialWeight <= MAX_WEIGHT_KG
        ? Number(initialWeight.toFixed(3))
        : 1
    return formatWeightDisplay(safeInitial)
  }

  const [weightInput, setWeightInput] = useState<string>(getInitialFormattedWeight)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    if (isOpen && order) {
      requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
  }, [isOpen, order])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, isSubmitting, onClose])

  if (!isOpen || !order) return null

  const orderNumber = getOrderDisplayNumber(order) || order.marketplaceOrderId || order.id
  const parsedWeight = parseWeightInput(weightInput)
  const isWeightValid =
    parsedWeight !== null && parsedWeight >= MIN_WEIGHT_KG && parsedWeight <= MAX_WEIGHT_KG

  const hasExistingReturn = Boolean(order.returnTrackingNumber || order.returnLabelUrl)
  const countryRaw = (order.shippingCountry || 'DE').trim().toUpperCase()
  const isDomestic = ['DE', 'DEU', 'GERMANY', 'DEUTSCHLAND', ''].includes(countryRaw)

  const itemSummary =
    order.items && order.items.length > 0
      ? order.items
          .filter((item) => item.sku || item.title)
          .map((item) => {
            const qty = Math.max(1, Math.round(Number(item.quantity) || 1))
            const label = item.sku || item.title || 'Artikel'
            return { id: item.id, qty, label }
          })
      : []

  const handleWeightChange = (val: string) => {
    setWeightInput(val)
    if (validationError) setValidationError(null)
  }

  const handlePresetClick = (presetKg: number) => {
    setWeightInput(formatWeightDisplay(presetKg))
    setValidationError(null)
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const num = parseWeightInput(weightInput)
    if (num === null || num < MIN_WEIGHT_KG || num > MAX_WEIGHT_KG) {
      setValidationError(
        `Bitte gib ein gültiges Gewicht zwischen 0,01 kg und 31,5 kg ein.`
      )
      inputRef.current?.focus()
      return
    }
    onConfirm(order, Number(num.toFixed(3)))
  }

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm transition-opacity"
        onClick={() => !isSubmitting && onClose()}
      />

      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden border border-slate-200 flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-6 border-b border-slate-100 bg-gradient-to-r from-amber-50/80 to-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-yellow-400 text-slate-900 flex items-center justify-center shadow-sm font-black text-xs tracking-wider">
              DHL
            </div>
            <div>
              <h3 id={titleId} className="text-lg font-black text-slate-900 flex items-center gap-2">
                {hasExistingReturn ? 'DHL-Retourenlabel erneut erstellen' : 'DHL-Retourenlabel erstellen'}
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Bestellung <span className="font-bold text-slate-700">{orderNumber}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => !isSubmitting && onClose()}
            disabled={isSubmitting}
            aria-label="Schließen"
            className="text-slate-400 hover:text-slate-600 hover:bg-slate-100 p-2 rounded-full transition-colors disabled:opacity-40"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5 overflow-y-auto">
          {/* Sender / Order Summary */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold uppercase tracking-wider text-slate-500">
                Absender (Kunde)
              </span>
              <span className="font-bold text-slate-600 bg-white border border-slate-200 px-2 py-0.5 rounded-md">
                {countryRaw || 'DE'}
              </span>
            </div>
            <div className="text-sm text-slate-800 leading-snug">
              <div className="font-bold text-slate-900">
                {order.shippingCompany || order.shippingName || 'Kunde'}
                {order.shippingCompany && order.shippingName ? ` – ${order.shippingName}` : ''}
              </div>
              <div className="text-slate-600 text-xs mt-0.5">
                {order.shippingStreet}
                {order.shippingAddressAddition ? `, ${order.shippingAddressAddition}` : ''} ·{' '}
                {order.shippingZip} {order.shippingCity}
              </div>
            </div>

            {itemSummary.length > 0 && (
              <div className="pt-2 border-t border-slate-200/80 flex flex-wrap gap-1.5">
                {itemSummary.map((item, idx) => (
                  <span
                    key={item.id || idx}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-slate-200 text-[11px] font-semibold text-slate-700"
                  >
                    <Package className="w-3 h-3 text-slate-400 shrink-0" />
                    {item.qty > 1 ? `${item.qty}× ` : ''}
                    {item.label}
                  </span>
                ))}
              </div>
            )}
          </div>

          {hasExistingReturn && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-amber-900 text-xs">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-600" />
              <div>
                <span className="font-bold">Hinweis:</span> Für diese Bestellung existiert bereits ein Retourenlabel
                {order.returnTrackingNumber ? (
                  <>
                    {' '}
                    (<span className="font-mono font-bold">{order.returnTrackingNumber}</span>)
                  </>
                ) : null}
                . Beim Bestätigen wird ein neues DHL-Retourenlabel erstellt und hinterlegt.
              </div>
            </div>
          )}

          {!isDomestic && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2.5 text-red-800 text-xs">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              <div>
                <span className="font-bold">Auslandsadresse erkannt ({countryRaw}):</span> Die DHL Paket API
                unterstützt Retourenlabels über diesen Vertrag nur mit Absenderadresse in Deutschland (DE).
              </div>
            </div>
          )}

          {/* Weight Field */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor={weightInputId}
                className="flex items-center gap-1.5 text-xs font-bold text-slate-800 uppercase tracking-wider"
              >
                <Scale className="w-3.5 h-3.5 text-amber-600" />
                Paketgewicht für Retoure (in kg)
              </label>
              <span className="text-[11px] text-slate-500 font-medium">
                Vorbefüllt: {weightSourceLabel}
              </span>
            </div>

            <div className="flex">
              <input
                ref={inputRef}
                id={weightInputId}
                type="text"
                inputMode="decimal"
                value={weightInput}
                onChange={(e) => handleWeightChange(e.target.value)}
                disabled={isSubmitting}
                placeholder="z.B. 5 oder 2,5"
                className={`w-full px-3.5 py-2.5 text-base font-bold rounded-l-xl border bg-white text-slate-900 placeholder:text-slate-500 focus:outline-none focus:ring-2 transition-all disabled:opacity-60 ${
                  validationError
                    ? 'border-red-400 focus:ring-red-400/50 focus:border-red-500'
                    : 'border-slate-300 focus:ring-yellow-400 focus:border-yellow-500'
                }`}
              />
              <span className="px-4 py-2.5 bg-slate-100 border border-l-0 border-slate-300 rounded-r-xl text-slate-700 font-bold text-sm flex items-center">
                kg
              </span>
            </div>

            {validationError ? (
              <p className="text-xs font-semibold text-red-600 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validationError}
              </p>
            ) : (
              <p className="text-xs text-slate-500">
                Zulässiger Bereich für DHL Paket: 0,01 kg bis 31,5 kg (Dezimalwerte mit Komma oder Punkt möglich).
              </p>
            )}

            {/* Quick Weight Presets */}
            <div>
              <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1.5">
                Schnellauswahl (DHL Gewichtsstufen)
              </div>
              <div className="flex flex-wrap gap-1.5">
                {DHL_WEIGHT_PRESETS.map((preset) => {
                  const isActive = parsedWeight !== null && Math.abs(parsedWeight - preset) < 0.001
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handlePresetClick(preset)}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all disabled:opacity-50 ${
                        isActive
                          ? 'bg-yellow-400 border-yellow-500 text-slate-900 shadow-sm'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-amber-50 hover:border-amber-300'
                      }`}
                    >
                      {formatWeightDisplay(preset)} kg
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Footer Actions */}
          <div className="flex items-center gap-3 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="flex-1 py-2.5 px-4 border border-slate-200 rounded-xl font-bold text-slate-600 hover:bg-slate-50 hover:text-slate-800 transition-colors text-sm disabled:opacity-50"
            >
              Abbrechen
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !isWeightValid}
              className="flex-1 py-3 px-4 bg-yellow-400 text-slate-900 font-black rounded-xl hover:bg-yellow-500 shadow-lg shadow-yellow-400/25 transition-all active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed text-sm inline-flex items-center justify-center gap-2"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Wird erstellt...
                </>
              ) : (
                <>
                  <RotateCcw className="w-4 h-4" />
                  Label erstellen{isWeightValid && parsedWeight !== null ? ` (${formatWeightDisplay(parsedWeight)} kg)` : ''}
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
