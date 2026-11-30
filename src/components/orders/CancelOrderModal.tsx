'use client'

import React, { useState, useEffect } from 'react'
import { cancelOrderAction } from '@/app/actions/orders'
import { XCircle, AlertTriangle, X, Loader2, Store, User, Package } from 'lucide-react'

interface CancelOrderModalProps {
  order: any
  isOpen: boolean
  onClose: () => void
  onSuccess: (result: { message: string }) => void
}

const CANCELLATION_REASONS = [
  { value: 'CUSTOMER_REQUEST', label: 'Kundenwunsch / Vom Kunden storniert' },
  { value: 'OUT_OF_STOCK', label: 'Artikel nicht lieferbar / Kein Bestand' },
  { value: 'ADDRESS_INVALID', label: 'Lieferadresse ungültig / Nicht zustellbar' },
  { value: 'DUPLICATE_ORDER', label: 'Doppelbestellung' },
  { value: 'OTHER', label: 'Sonstiger Grund' },
]

export function CancelOrderModal({ order, isOpen, onClose, onSuccess }: CancelOrderModalProps) {
  const [selectedReason, setSelectedReason] = useState<string>('CUSTOMER_REQUEST')
  const [customNote, setCustomNote] = useState<string>('')
  const [syncToMarketplace, setSyncToMarketplace] = useState<boolean>(true)
  const [cancelInvoice, setCancelInvoice] = useState<boolean>(true)
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (order && isOpen) {
      setSelectedReason('CUSTOMER_REQUEST')
      setCustomNote('')
      setSyncToMarketplace(true)
      setCancelInvoice(true)
      setError(null)
    }
  }, [order, isOpen])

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

  if (!isOpen || !order) return null

  const items = order.items || []
  const hasInvoice = !!order.invoiceId
  const isOtto = order.marketplace?.toLowerCase() === 'otto'

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setIsSubmitting(true)
    setError(null)

    try {
      const reasonLabel = CANCELLATION_REASONS.find(r => r.value === selectedReason)?.label || selectedReason
      const fullReason = customNote.trim() ? `${reasonLabel} (${customNote.trim()})` : reasonLabel

      const result = await cancelOrderAction(order.id, {
        reason: fullReason,
        syncToMarketplace,
        cancelInvoice: hasInvoice && cancelInvoice
      })

      if (result.error) {
        setError(result.error)
      } else {
        onSuccess({ message: result.message || 'Bestellung wurde erfolgreich storniert.' })
        onClose()
      }
    } catch (err: any) {
      setError(err?.message || 'Fehler beim Stornieren der Bestellung.')
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
      <div 
        className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm transition-opacity"
        onClick={() => !isSubmitting && onClose()}
      />

      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden animate-in fade-in zoom-in-95 duration-200 border border-slate-100 flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-6 border-b border-slate-100 bg-gradient-to-r from-red-50/50 to-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-red-100 border border-red-200 flex items-center justify-center text-red-600 shadow-sm">
              <XCircle className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-lg font-bold text-slate-900">Bestellung stornieren</h3>
              <p className="text-xs text-slate-500 font-medium">Auftrags-ID: {order.marketplaceOrderId || order.id}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => !isSubmitting && onClose()}
            className="text-slate-400 hover:text-slate-600 hover:bg-slate-100 p-2 rounded-full transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5 overflow-y-auto">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2.5 text-red-700 text-sm">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              <span>{error}</span>
            </div>
          )}

          {/* Order Summary Info */}
          <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-4 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-600 font-medium">
                <Store className="w-3.5 h-3.5 text-slate-400" />
                <span>Marktplatz:</span>
              </div>
              <span className="font-semibold text-slate-900 uppercase">{order.marketplace}</span>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-600 font-medium">
                <User className="w-3.5 h-3.5 text-slate-400" />
                <span>Kunde:</span>
              </div>
              <span className="font-semibold text-slate-900">{order.buyerName || 'Unbekannt'}</span>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-600 font-medium">
                <Package className="w-3.5 h-3.5 text-slate-400" />
                <span>Artikel im Auftrag:</span>
              </div>
              <span className="font-semibold text-slate-900">{items.length} Position(en)</span>
            </div>
          </div>

          {/* Cancellation Reason Dropdown */}
          <div className="space-y-1.5">
            <label htmlFor="cancel-reason" className="block text-xs font-bold text-slate-700 uppercase tracking-wider">
              Stornierungsgrund *
            </label>
            <select
              id="cancel-reason"
              value={selectedReason}
              onChange={(e) => setSelectedReason(e.target.value)}
              className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 shadow-sm focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500"
            >
              {CANCELLATION_REASONS.map((r) => (
                <option key={r.value} value={r.value} className="text-slate-900">
                  {r.label}
                </option>
              ))}
            </select>
          </div>

          {/* Optional Note Textarea */}
          <div className="space-y-1.5">
            <label htmlFor="cancel-note" className="block text-xs font-bold text-slate-700 uppercase tracking-wider">
              Interne Notiz / Begründung (optional)
            </label>
            <textarea
              id="cancel-note"
              rows={2}
              value={customNote}
              onChange={(e) => setCustomNote(e.target.value)}
              placeholder="z.B. Kunde hat per OTTO-Nachricht um Stornierung gebeten"
              className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-500 shadow-sm focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500 resize-none"
            />
          </div>

          {/* Checkboxes */}
          <div className="space-y-3 pt-1">
            {isOtto && (
              <label className="flex items-start gap-3 cursor-pointer group">
                <input
                  type="checkbox"
                  checked={syncToMarketplace}
                  onChange={(e) => setSyncToMarketplace(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-red-600 focus:ring-red-500 h-4 w-4"
                />
                <div className="text-xs">
                  <span className="font-semibold text-slate-900 block group-hover:text-slate-800">
                    Stornierung an OTTO übermitteln
                  </span>
                  <span className="text-slate-500 block">
                    Meldet den Abbruch an die OTTO API (falls Position noch nicht storniert ist).
                  </span>
                </div>
              </label>
            )}

            {hasInvoice && (
              <label className="flex items-start gap-3 cursor-pointer group">
                <input
                  type="checkbox"
                  checked={cancelInvoice}
                  onChange={(e) => setCancelInvoice(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-red-600 focus:ring-red-500 h-4 w-4"
                />
                <div className="text-xs">
                  <span className="font-semibold text-slate-900 block group-hover:text-slate-800">
                    Zugehörige Rechnung stornieren
                  </span>
                  <span className="text-slate-500 block">
                    Erstellt automatisch einen GoBD-konformen Stornobeleg für die Rechnung.
                  </span>
                </div>
              </label>
            )}
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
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
              className="px-4 py-2 bg-red-600 hover:bg-red-700 active:bg-red-800 text-white rounded-xl text-sm font-semibold shadow-sm transition-colors flex items-center gap-2 disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Wird storniert...
                </>
              ) : (
                <>
                  <XCircle className="w-4 h-4" />
                  Bestellung jetzt stornieren
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
