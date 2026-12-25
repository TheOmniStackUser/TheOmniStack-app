'use client'

import { useState } from 'react'
import { saveMarketplaceAutomationAction } from '@/app/actions/settings'
import { RefreshCw, CheckCircle2, CloudUpload, Download, AlertCircle, Mail } from 'lucide-react'
import { CollapsibleSection } from '@/components/collapsible-section'
import { formatMarketplaceName } from '@/lib/marketplaces'

type Integration = {
  id: string
  type: string
  environment?: string | null
  autoInvoice: boolean
  uploadInvoice: boolean
  metadata?: unknown
}

type MarketplaceMetadata = {
  customName?: string
  downloadInvoice?: boolean
  autoCreditNote?: boolean
  autoRefund?: boolean
  autoEmailInvoice?: boolean
  [key: string]: unknown
}

const getMarketplaceMetadata = (metadata: unknown): MarketplaceMetadata => {
  if (metadata && typeof metadata === 'object') {
    return metadata as MarketplaceMetadata
  }
  return {}
}

export function MarketplaceAutomation({ integrations }: { integrations: Integration[] }) {
  const [localIntegrations, setLocalIntegrations] = useState<Integration[]>(integrations)
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [prevIntegrations, setPrevIntegrations] = useState<Integration[]>(integrations)

  // Sync state if integrations prop updates from page reload/revalidation
  if (prevIntegrations !== integrations) {
    setPrevIntegrations(integrations)
    setLocalIntegrations(integrations)
  }

  // Filter out shipping providers and sort (Otto & About You at the bottom)
  const marketplaceIntegrations = localIntegrations
    .filter(i => !['dhl', 'hermes', 'dpd'].includes(i.type))
    .sort((a, b) => {
      if (['otto', 'aboutyou'].includes(a.type) && !['otto', 'aboutyou'].includes(b.type)) return 1
      if (!['otto', 'aboutyou'].includes(a.type) && ['otto', 'aboutyou'].includes(b.type)) return -1
      return 0
    })

  const handleToggle = async (id: string, field: 'autoInvoice' | 'uploadInvoice' | 'downloadInvoice' | 'autoCreditNote' | 'autoRefund' | 'autoEmailInvoice', currentVal: boolean) => {
    const newVal = !currentVal

    // Optimistically update local state immediately
    setLocalIntegrations(prev => prev.map(int => {
      if (int.id === id) {
        if (field === 'downloadInvoice' || field === 'autoCreditNote' || field === 'autoRefund' || field === 'autoEmailInvoice') {
          const currentMetadata = getMarketplaceMetadata(int.metadata)
          return {
            ...int,
            metadata: {
              ...currentMetadata,
              [field]: newVal
            }
          }
        } else {
          return {
            ...int,
            [field]: newVal
          }
        }
      }
      return int
    }))

    setLoadingId(`${id}-${field}`)

    // Find in current state for sending accurate payload
    const integration = localIntegrations.find(i => i.id === id)
    if (!integration) {
      setLoadingId(null)
      return
    }

    const currentMeta = getMarketplaceMetadata(integration.metadata)

    const result = await saveMarketplaceAutomationAction(
      id,
      field === 'autoInvoice' ? newVal : integration.autoInvoice,
      field === 'uploadInvoice' ? newVal : integration.uploadInvoice,
      field === 'downloadInvoice' ? newVal : !!currentMeta.downloadInvoice,
      field === 'autoCreditNote' ? newVal : !!currentMeta.autoCreditNote,
      field === 'autoRefund' ? newVal : !!currentMeta.autoRefund,
      (currentMeta.taxRateSource as any) || 'default',
      field === 'autoEmailInvoice' ? newVal : !!currentMeta.autoEmailInvoice
    )

    if (!result.success) {
      // Revert optimistic state on failure
      setLocalIntegrations(prev => prev.map(int => {
        if (int.id === id) {
          if (field === 'downloadInvoice' || field === 'autoCreditNote' || field === 'autoRefund' || field === 'autoEmailInvoice') {
            const currentMetadata = getMarketplaceMetadata(int.metadata)
            return {
              ...int,
              metadata: {
                ...currentMetadata,
                [field]: currentVal
              }
            }
          } else {
            return {
              ...int,
              [field]: currentVal
            }
          }
        }
        return int
      }))
    }
    setLoadingId(null)
  }

  const handleTaxRateSourceChange = async (id: string, newSource: 'platform' | 'product' | 'default') => {
    setLocalIntegrations(prev => prev.map(int => {
      if (int.id === id) {
        const currentMetadata = getMarketplaceMetadata(int.metadata)
        return {
          ...int,
          metadata: {
            ...currentMetadata,
            taxRateSource: newSource
          }
        }
      }
      return int
    }))

    const integration = localIntegrations.find(i => i.id === id)
    if (!integration) return

    const currentMeta = getMarketplaceMetadata(integration.metadata)

    await saveMarketplaceAutomationAction(
      id,
      integration.autoInvoice,
      integration.uploadInvoice,
      !!currentMeta.downloadInvoice,
      !!currentMeta.autoCreditNote,
      !!currentMeta.autoRefund,
      newSource,
      !!currentMeta.autoEmailInvoice
    )
  }

  const getLabel = (int: Integration) => {
    if (int.type === 'shopify') {
      return formatMarketplaceName(int, marketplaceIntegrations)
    }
    if (int.type === 'mirakl_custom') {
      const customName = getMarketplaceMetadata(int.metadata).customName
      return customName ? `${customName} (Mirakl)` : 'Anderer Mirakl Marktplatz'
    }
    if (int.type === 'loom') {
      const meta = int.metadata as any
      return meta?.customName || meta?.loom?.shopName || 'Loom (Secret Sales)'
    }
    const labels: Record<string, string> = {
      'amazon': 'Amazon SP-API',
      'otto': 'Otto Market',
      'mirakl_decathlon': 'Decathlon DE (Mirakl)',
      'mirakl_decathlon_eu': 'Decathlon EU (Mirakl)',
      'mirakl_mediamarkt': 'MediaMarkt (Mirakl)',
      'shopify': 'Shopify',
      'aboutyou': 'About You',
      'kaufland': 'Kaufland',
      'ebay': 'eBay',
      'galaxus': 'Galaxus (DE)',
      'loom': 'Loom (Secret Sales)',
    }
    return labels[int.type] || int.type
  }

  return (
    <CollapsibleSection
      title="Marktplatz-Automatisierung"
      subtitle="Hier kannst du festlegen, ob bei neuen Bestellungen automatisch eine Rechnung erstellt werden soll. Einige Marktplätze (wie Amazon) erlauben den automatischen Upload der PDF-Rechnung, während andere (wie Otto) ausschließlich eigene Rechnungen verwenden."
      icon={
        <div className="w-12 h-12 rounded-2xl bg-blue-50 flex items-center justify-center flex-shrink-0">
          <RefreshCw className="text-blue-600 w-6 h-6" />
        </div>
      }
      headerClassName="p-6 flex items-center justify-between cursor-pointer hover:bg-gray-50/50 bg-gray-50/50 transition-colors select-none"
      defaultOpen={false}
    >
      <div className="p-6">
        <div className="mb-6 p-4 rounded-xl bg-blue-50/50 border border-blue-100 text-blue-900 text-xs space-y-2">
          <h5 className="font-bold text-blue-950 flex items-center gap-1.5">
            <AlertCircle size={14} className="text-blue-600" />
            Funktionsweise der Rechnungs-Automatisierung:
          </h5>
          <ul className="list-disc list-inside space-y-1.5 text-blue-800 leading-relaxed pl-1">
            <li>
              <strong>Auto-Rechnung / Auto-Download:</strong> Rechnungen werden automatisch erzeugt bzw. vom Marktplatz abgerufen, sobald Sie ein Versandlabel (DHL oder Hermes) drucken, oder im Hintergrund, wenn die Bestellung als versendet synchronisiert wird. <strong>Wichtig:</strong> "Auto-Download" bedeutet auch, dass neben Rechnungen automatisch Gutschriften vom Marktplatz heruntergeladen werden. Beim Import einer neuen Bestellung (Status: <em>Pending</em>) wird noch <strong>keine</strong> Rechnungsaktion durchgeführt.
            </li>
            <li>
              <strong>Auto-Upload:</strong> Sobald die Rechnung erstellt bzw. heruntergeladen wurde, wird sie automatisch an den Marktplatz (z. B. Decathlon, Kaufland, eBay, Amazon) hochgeladen.
            </li>
            <li>
              <strong>Auto-Mail:</strong> Sendet die fertige PDF-Rechnung nach dem Versand bzw. Labeldruck automatisch per E-Mail direkt an die hinterlegte Kunden-E-Mail-Adresse. <em>(Standard: Deaktiviert)</em>
            </li>
            <li>
              <strong>Auto-Erstattung:</strong> Wenn eine Retoure zu einer Bestellung eingeht, wird automatisch eine Erstattung veranlasst. Dabei wird bei Bedarf zuerst die Rechnung erstellt, anschließend eine Gutschrift erzeugt und die Erstattung beim Marktplatz ausgelöst, sofern die Integration dies unterstützt.
            </li>
          </ul>
        </div>

        {marketplaceIntegrations.length === 0 ? (
          <div className="text-center py-12 px-4">
            <p className="text-gray-400 text-sm">Keine Marktplatz-Integrationen gefunden.</p>
            <p className="text-xs text-gray-400 mt-1">Verknüpfe erst einen Marktplatz unter &quot;Integrationen&quot;.</p>
          </div>
        ) : (
          <div className="space-y-4">
            {marketplaceIntegrations.map((int) => {
              const cannotCreateInvoice = int.type === 'otto' || int.type === 'aboutyou'
              const metadata = getMarketplaceMetadata(int.metadata)
              const downloadInvoice = !!metadata.downloadInvoice
              const isMirakl = int.type.startsWith('mirakl_')
              const showDownload = cannotCreateInvoice || isMirakl
              const isDownloadActive = downloadInvoice
              const isAutoInvoiceActive = int.autoInvoice
              const autoEmailInvoice = !!metadata.autoEmailInvoice

              return (
                <div
                  key={int.id}
                  className="p-4 sm:p-5 rounded-2xl border border-gray-200/80 bg-gray-50/40 flex flex-col gap-3.5 transition-all hover:bg-gray-50/80"
                >
                  {/* Top Row: Marketplace Identity + Tax Source Selector */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-xl bg-white border border-gray-200 flex items-center justify-center shadow-sm shrink-0">
                        {int.type === 'amazon' ? (
                          <span className="font-bold text-orange-500 text-xs">AMZ</span>
                        ) : int.type === 'otto' ? (
                          <span className="font-bold text-red-500 text-xs">OTTO</span>
                        ) : int.type === 'aboutyou' ? (
                          <span className="font-bold text-black text-xs">AY</span>
                        ) : int.type === 'kaufland' ? (
                          <span className="font-bold text-rose-600 text-xs">KLD</span>
                        ) : int.type === 'ebay' ? (
                          <span className="font-bold text-blue-600 text-xs">EBAY</span>
                        ) : int.type === 'galaxus' ? (
                          <span className="font-bold text-slate-900 text-xs">GLX</span>
                        ) : int.type === 'loom' ? (
                          <span className="font-bold text-pink-700 text-xs">LOOM</span>
                        ) : (
                          <RefreshCw className="text-blue-500 w-5 h-5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <h4 className="font-bold text-gray-900 leading-tight truncate">{getLabel(int)}</h4>
                        <p className="text-[10px] text-gray-400 font-mono mt-0.5 uppercase tracking-wider">ID: {int.id.slice(0, 8)}</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      {cannotCreateInvoice && (
                        <div className="px-2.5 py-1 bg-amber-50 text-amber-700 text-[10px] font-bold rounded-lg border border-amber-200 uppercase tracking-tight whitespace-nowrap">
                          {getLabel(int)} erstellt eigene Rechnungen
                        </div>
                      )}

                      <select
                        value={(metadata.taxRateSource as string) || 'default'}
                        onChange={(e) => handleTaxRateSourceChange(int.id, e.target.value as any)}
                        aria-label={`Steuersatz-Quelle für ${getLabel(int)}`}
                        className="px-3 py-2 bg-white border border-gray-200 rounded-xl text-xs font-semibold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer shrink-0"
                        title="Steuersatz-Quelle für diesen Marktplatz"
                      >
                        <option value="default">Steuer: Standard</option>
                        <option value="platform">Steuer: Plattform</option>
                        <option value="product">Steuer: TheOmniStack</option>
                      </select>
                    </div>
                  </div>

                  {/* Bottom Row: Wrapping Automation Toggle Buttons */}
                  <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-gray-200/60">
                    {showDownload && (
                      <button
                        type="button"
                        onClick={() => handleToggle(int.id, 'downloadInvoice', downloadInvoice)}
                        disabled={loadingId === `${int.id}-downloadInvoice` || isAutoInvoiceActive}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all border cursor-pointer ${
                          downloadInvoice
                            ? 'bg-green-600 border-green-600 text-white shadow-sm shadow-green-200'
                            : 'bg-white border-gray-200 text-slate-700 hover:border-gray-300 hover:bg-gray-50'
                        } ${isAutoInvoiceActive ? 'opacity-40 cursor-not-allowed grayscale' : ''}`}
                      >
                        <Download size={14} className="shrink-0" />
                        {loadingId === `${int.id}-downloadInvoice` ? '...' : 'Auto-Download'}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleToggle(int.id, 'autoInvoice', int.autoInvoice)}
                      disabled={loadingId === `${int.id}-autoInvoice` || cannotCreateInvoice || isDownloadActive}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all border cursor-pointer ${
                        int.autoInvoice
                          ? 'bg-green-600 border-green-600 text-white shadow-sm shadow-green-200'
                          : 'bg-white border-gray-200 text-slate-700 hover:border-gray-300 hover:bg-gray-50'
                      } ${(cannotCreateInvoice || isDownloadActive) ? 'opacity-40 cursor-not-allowed grayscale' : ''}`}
                    >
                      <CheckCircle2 size={14} className="shrink-0" />
                      {loadingId === `${int.id}-autoInvoice` ? '...' : 'Auto-Rechnung'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggle(int.id, 'uploadInvoice', int.uploadInvoice)}
                      disabled={loadingId === `${int.id}-uploadInvoice` || cannotCreateInvoice || isDownloadActive}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all border cursor-pointer ${
                        int.uploadInvoice
                          ? 'bg-green-600 border-green-600 text-white shadow-sm shadow-green-200'
                          : 'bg-white border-gray-200 text-slate-700 hover:border-gray-300 hover:bg-gray-50'
                      } ${(cannotCreateInvoice || isDownloadActive) ? 'opacity-40 cursor-not-allowed grayscale' : ''}`}
                    >
                      <CloudUpload size={14} className="shrink-0" />
                      {loadingId === `${int.id}-uploadInvoice` ? '...' : 'Auto-Upload'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggle(int.id, 'autoEmailInvoice', autoEmailInvoice)}
                      disabled={loadingId === `${int.id}-autoEmailInvoice` || (cannotCreateInvoice && !isDownloadActive)}
                      title="Rechnung nach Versand bzw. Labeldruck automatisch per E-Mail an den Kunden senden"
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all border cursor-pointer ${
                        autoEmailInvoice
                          ? 'bg-green-600 border-green-600 text-white shadow-sm shadow-green-200'
                          : 'bg-white border-gray-200 text-slate-700 hover:border-gray-300 hover:bg-gray-50'
                      } ${(cannotCreateInvoice && !isDownloadActive) ? 'opacity-40 cursor-not-allowed grayscale' : ''}`}
                    >
                      <Mail size={14} className="shrink-0" />
                      {loadingId === `${int.id}-autoEmailInvoice` ? '...' : 'Auto-Mail'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggle(int.id, 'autoCreditNote', !!metadata.autoCreditNote)}
                      disabled={loadingId === `${int.id}-autoCreditNote`}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all border cursor-pointer ${
                        metadata.autoCreditNote
                          ? 'bg-green-600 border-green-600 text-white shadow-sm shadow-green-200'
                          : 'bg-white border-gray-200 text-slate-700 hover:border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      <RefreshCw size={14} className="shrink-0" />
                      {loadingId === `${int.id}-autoCreditNote` ? '...' : 'Auto-Gutschrift'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggle(int.id, 'autoRefund', !!metadata.autoRefund)}
                      disabled={loadingId === `${int.id}-autoRefund`}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all border cursor-pointer ${
                        metadata.autoRefund
                          ? 'bg-green-600 border-green-600 text-white shadow-sm shadow-green-200'
                          : 'bg-white border-gray-200 text-slate-700 hover:border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      <RefreshCw size={14} className="shrink-0" />
                      {loadingId === `${int.id}-autoRefund` ? '...' : 'Auto-Erstattung'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </CollapsibleSection>
  )
}
