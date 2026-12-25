'use client'

import { useState } from 'react'
import { updateMarketplaceSyncSettings } from '@/app/actions/products'
import type { MarketplaceSyncSettings, MarketplacePriceRule } from '@/app/actions/products'
import { Save, Check, ServerCrash, CheckCircle2, AlertCircle, X, ChevronUp, ChevronDown, Plus, Trash2 } from 'lucide-react'
import { formatMarketplaceName } from '@/lib/marketplaces'

type PriceRuleState = Omit<MarketplacePriceRule, 'priceModifierValue'> & {
  priceModifierValue: number | string
}

type IntegrationSettingsState = Omit<MarketplaceSyncSettings, 'priceModifierValue' | 'additionalPriceRules'> & {
  priceModifierValue: number | string
  additionalPriceRules?: PriceRuleState[]
}

function getPriceRangeHelperText(min?: number, max?: number): string {
  const hasMin = min !== undefined && min !== null && min > 0
  const hasMax = max !== undefined && max !== null && max > 0
  if (hasMin && hasMax) {
    return `Gilt für Produkte ab ${min} € bis unter ${max} €.`
  }
  if (hasMin) {
    return `Gilt ab ${min} € (Preise unter ${min} € sind von dieser Regel ausgenommen).`
  }
  if (hasMax) {
    return `Gilt für Produkte mit einem Preis unter ${max} €.`
  }
  return 'Preise unter „Ab“ werden ausgenommen; mit „Unter“ gilt die Regel nur unterhalb des Betrags.'
}

function getPriceRangeBadgeText(min?: number, max?: number): string | null {
  const hasMin = min !== undefined && min !== null && min > 0
  const hasMax = max !== undefined && max !== null && max > 0
  if (hasMin && hasMax) return `Ab ${min} € bis < ${max} €`
  if (hasMin) return `Ab ${min} €`
  if (hasMax) return `Unter ${max} €`
  return null
}

function IntegrationCard({ 
  integration, 
  allIntegrations,
  showNotification 
}: { 
  integration: any
  allIntegrations?: any[]
  showNotification: any 
}) {
  const metadata = (integration.metadata as any) || {}
  const customNameLower = (metadata?.customName || '').toLowerCase()
  const isLoomIntegration = integration.type === 'loom'
  const loomCurrency = String(metadata?.loom?.currency || '').toUpperCase()
  const loomShopCode = String(metadata?.loom?.shopCode || '').toUpperCase()
  const isSekMarketplace = isLoomIntegration
    ? (loomShopCode === 'SE' || loomCurrency === 'SEK')
    : (customNameLower.includes('se') || metadata?.shopId === '4362')
  const isPlnMarketplace = !isLoomIntegration && (customNameLower.includes('pl') || metadata?.shopId === '9883')
  const isCzkMarketplace = !isLoomIntegration && (customNameLower.includes('cz') || metadata?.shopId === '11560')
  const isHufMarketplace = !isLoomIntegration && (customNameLower.includes('hu') || metadata?.shopId === '10737')
  const isChfMarketplace = !isLoomIntegration && (customNameLower.includes('ch') || metadata?.shopId === '14276')

  const detectedCurrency = isSekMarketplace ? 'SEK' : isPlnMarketplace ? 'PLN' : isCzkMarketplace ? 'CZK' : isHufMarketplace ? 'HUF' : isChfMarketplace ? 'CHF' : 'EUR'
  const detectedRate = isSekMarketplace ? 11.0 : isPlnMarketplace ? 4.3 : isCzkMarketplace ? 25.0 : isHufMarketplace ? 400.0 : isChfMarketplace ? 0.95 : 1.0
  const detectedRound: 'round' | 'decimals' = (isSekMarketplace || isCzkMarketplace || isHufMarketplace) ? 'round' : 'decimals'
  const isForeignCurrency = detectedCurrency !== 'EUR'
  const savedSync = metadata.productSync || {}
  const isCurrencyActive = savedSync.enableCurrencyConversion !== undefined
    ? !!savedSync.enableCurrencyConversion
    : (savedSync.targetCurrency ? savedSync.targetCurrency !== 'EUR' : isForeignCurrency)

  const initialSettings: IntegrationSettingsState = {
    enabled: true,
    syncStock: true,
    syncPrice: false,
    allowPreorder: false,
    priceModifierType: 'none',
    priceModifierValue: 0,
    priceBase: 'standard',
    minPriceThreshold: undefined,
    maxPriceThreshold: undefined,
    additionalPriceRules: [],
    enableCurrencyConversion: isCurrencyActive,
    targetCurrency: detectedCurrency,
    exchangeRate: detectedRate,
    roundingMode: detectedRound,
    ...savedSync,
  }

  const [settings, setSettings] = useState<IntegrationSettingsState>(initialSettings)
  const [isSaving, setIsSaving] = useState(false)

  const parseModifierNumber = (val: number | string | undefined): number => {
    const raw = typeof val === 'string' ? val.trim().replace(',', '.') : val
    const parsed = typeof raw === 'string' ? parseFloat(raw) : Number(raw)
    return isNaN(parsed) ? 0 : Math.round(parsed * 100) / 100
  }

  const handleSave = async () => {
    const displayName = formatMarketplaceName(integration, allIntegrations)
    setIsSaving(true)
    try {
      const sanitizedAdditionalRules: MarketplacePriceRule[] = (settings.additionalPriceRules || []).map((rule, idx) => ({
        id: rule.id || `rule_${idx + 2}`,
        priceModifierType: rule.priceModifierType || 'none',
        priceModifierValue: parseModifierNumber(rule.priceModifierValue),
        priceBase: rule.priceBase || 'standard',
        minPriceThreshold: rule.minPriceThreshold !== undefined && rule.minPriceThreshold !== null ? Number(rule.minPriceThreshold) : undefined,
        maxPriceThreshold: rule.maxPriceThreshold !== undefined && rule.maxPriceThreshold !== null ? Number(rule.maxPriceThreshold) : undefined,
      }))

      const sanitizedSettings: MarketplaceSyncSettings = {
        ...settings,
        priceModifierValue: parseModifierNumber(settings.priceModifierValue),
        additionalPriceRules: sanitizedAdditionalRules,
      }
      await updateMarketplaceSyncSettings(integration.id, sanitizedSettings)
      showNotification(`${displayName} Einstellungen gespeichert.`, undefined, 'success')
    } catch (err: any) {
      showNotification('Fehler beim Speichern', err.message, 'error')
    } finally {
      setIsSaving(false)
    }
  }

  const displayName = formatMarketplaceName(integration, allIntegrations)

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden flex flex-col">
      <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
        <h2 className="text-xl font-bold text-slate-900">{displayName}</h2>
        
        <label className="flex items-center cursor-pointer gap-3">
          <span className="text-sm font-semibold text-slate-700">Sync Aktiv</span>
          <div className="relative">
            <input 
              type="checkbox" 
              className="sr-only peer" 
              checked={settings.enabled}
              onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
            />
            <div className="w-11 h-6 bg-slate-200 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-cyan-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-cyan-500"></div>
          </div>
        </label>
      </div>

      <div className={`p-6 space-y-6 flex-1 transition-opacity ${!settings.enabled ? 'opacity-50 pointer-events-none' : ''}`}>
        
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 flex items-center justify-between">
            <div>
              <p className="font-bold text-slate-900">Bestandsabgleich</p>
              <p className="text-xs text-slate-500 mt-1">Automatisch Lagerbestände an {displayName} senden.</p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input 
                type="checkbox" 
                className="sr-only peer" 
                checked={settings.syncStock}
                onChange={(e) => setSettings({ ...settings, syncStock: e.target.checked })}
              />
              <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-cyan-500"></div>
            </label>
          </div>

          <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 flex items-center justify-between">
            <div>
              <p className="font-bold text-slate-900">Preisabgleich</p>
              <p className="text-xs text-slate-500 mt-1">Automatisch Preise an {displayName} senden.</p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input 
                type="checkbox" 
                className="sr-only peer" 
                checked={settings.syncPrice}
                onChange={(e) => setSettings({ ...settings, syncPrice: e.target.checked })}
              />
              <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-cyan-500"></div>
            </label>
          </div>

          <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 flex items-center justify-between col-span-full">
            <div>
              <p className="font-bold text-slate-900 flex items-center gap-2">
                Vorbestellungen unterstützen (Pre-Order)
                {settings.allowPreorder && (
                  <span className="text-[10px] font-bold uppercase bg-amber-100 text-amber-800 px-2 py-0.5 rounded border border-amber-200">
                    Aktiv
                  </span>
                )}
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Echten positiven Bestand an {displayName} senden, wenn ein Produkt auf 'Vorbestellung' steht (Lieferzeit manuell im Marktplatz angepasst). Wenn deaktiviert, wird bei Vorbesteller-Artikeln Bestand 0 übertragen.
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer shrink-0 ml-4">
              <input 
                type="checkbox" 
                className="sr-only peer" 
                checked={!!settings.allowPreorder}
                onChange={(e) => setSettings({ ...settings, allowPreorder: e.target.checked })}
              />
              <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-amber-500"></div>
            </label>
          </div>
        </div>

        <div className={`pt-4 border-t border-slate-100 transition-all ${!settings.syncPrice ? 'opacity-50 pointer-events-none' : ''}`}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 mb-4">
            <h3 className="text-sm font-bold text-slate-900">Preisaufschlag / Discount</h3>
            <span className="text-xs text-slate-500">Regeln für Preisübertragung an {displayName}</span>
          </div>

          <div className="space-y-4">
            {/* Regel 1 (Primärregel) */}
            <div className={`${(settings.additionalPriceRules?.length ?? 0) > 0 ? 'p-4 rounded-xl bg-slate-50/60 border border-slate-200/80' : ''}`}>
              {(settings.additionalPriceRules?.length ?? 0) > 0 && (
                <div className="flex items-center justify-between mb-3 pb-2 border-b border-slate-200/70">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-700 bg-white px-2.5 py-0.5 rounded-md border border-slate-200 shadow-2xs">
                      Regel 1
                    </span>
                    {getPriceRangeBadgeText(settings.minPriceThreshold, settings.maxPriceThreshold) && (
                      <span className="text-xs font-semibold text-cyan-800 bg-cyan-50 px-2.5 py-0.5 rounded-md border border-cyan-200/70">
                        {getPriceRangeBadgeText(settings.minPriceThreshold, settings.maxPriceThreshold)}
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Typ */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Typ</label>
                  <select 
                    className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-900 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all shadow-sm"
                    value={settings.priceModifierType}
                    onChange={(e) => setSettings({ ...settings, priceModifierType: e.target.value as any })}
                  >
                    <option value="none" className="text-slate-900 bg-white">Keine Änderung (1:1)</option>
                    <option value="percentage" className="text-slate-900 bg-white">Prozentual (%)</option>
                    <option value="fixed" className="text-slate-900 bg-white">Fixbetrag (€)</option>
                  </select>
                </div>

                {/* Wert */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Wert</label>
                  <div className="relative">
                    <input 
                      type="text"
                      inputMode="decimal"
                      disabled={settings.priceModifierType === 'none'}
                      className="w-full bg-white border border-slate-200 rounded-lg pl-4 pr-16 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                      placeholder="z.B. 10 für +10% oder -15 für 15% Rabatt"
                      value={settings.priceModifierValue ?? ''}
                      onChange={(e) => {
                        const val = e.target.value
                        if (val === '' || val === '-' || /^-?\d*[.,]?\d*$/.test(val)) {
                          setSettings({ ...settings, priceModifierValue: val })
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                          e.preventDefault()
                          const raw = String(settings.priceModifierValue ?? '').replace(',', '.')
                          const currentVal = parseFloat(raw) || 0
                          const step = 1
                          const nextVal = e.key === 'ArrowUp' ? currentVal + step : currentVal - step
                          const rounded = Math.round(nextVal * 100) / 100
                          setSettings({ ...settings, priceModifierValue: rounded })
                        }
                      }}
                      onBlur={() => {
                        const raw = String(settings.priceModifierValue ?? '').trim().replace(',', '.')
                        const parsed = parseFloat(raw)
                        setSettings({
                          ...settings,
                          priceModifierValue: isNaN(parsed) ? 0 : parsed,
                        })
                      }}
                    />
                    <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                      {settings.priceModifierType !== 'none' && (
                        <div className="flex flex-col border border-slate-200 rounded overflow-hidden bg-white shadow-xs">
                          <button
                            type="button"
                            tabIndex={-1}
                            className="px-1 py-0.5 hover:bg-slate-100 text-slate-500 hover:text-slate-800 transition-colors leading-none cursor-pointer"
                            title="Erhöhen"
                            onClick={() => {
                              const raw = String(settings.priceModifierValue ?? '').replace(',', '.')
                              const currentVal = parseFloat(raw) || 0
                              const nextVal = Math.round((currentVal + 1) * 100) / 100
                              setSettings({ ...settings, priceModifierValue: nextVal })
                            }}
                          >
                            <ChevronUp className="w-2.5 h-2.5" />
                          </button>
                          <button
                            type="button"
                            tabIndex={-1}
                            className="px-1 py-0.5 hover:bg-slate-100 text-slate-500 hover:text-slate-800 transition-colors leading-none border-t border-slate-200 cursor-pointer"
                            title="Verringern"
                            onClick={() => {
                              const raw = String(settings.priceModifierValue ?? '').replace(',', '.')
                              const currentVal = parseFloat(raw) || 0
                              const nextVal = Math.round((currentVal - 1) * 100) / 100
                              setSettings({ ...settings, priceModifierValue: nextVal })
                            }}
                          >
                            <ChevronDown className="w-2.5 h-2.5" />
                          </button>
                        </div>
                      )}
                      <span className="text-slate-500 font-bold text-sm pointer-events-none min-w-[14px] text-center">
                        {settings.priceModifierType === 'percentage' ? '%' : settings.priceModifierType === 'fixed' ? '€' : ''}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Berechnungsgrundlage / Basispreis */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Berechnungsgrundlage (Basispreis)</label>
                  <select 
                    disabled={settings.priceModifierType === 'none'}
                    className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-900 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                    value={settings.priceBase || 'standard'}
                    onChange={(e) => setSettings({ ...settings, priceBase: e.target.value as any })}
                  >
                    <option value="standard" className="text-slate-900 bg-white">Standard-Preis (Verkaufspreis)</option>
                    <option value="msrp" className="text-slate-900 bg-white">UVP (Unverbindliche Preisempfehlung)</option>
                    <option value="reduced" className="text-slate-900 bg-white">Reduzierter Preis (Aktionspreis)</option>
                    <option value="all" className="text-slate-900 bg-white">Standard- & Reduzierter Preis</option>
                  </select>
                  <p className="text-xs text-slate-500 mt-1.5">Auf welchen Produktpreis der Aufschlag/Abschlag angewendet wird.</p>
                </div>

                {/* Preisgrenzen (Ab / Unter) */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Rabatt-Ausschlussgrenze / Preisspanne (€)</label>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="relative flex items-center">
                      <span className="absolute left-3 text-xs font-semibold text-slate-500 pointer-events-none select-none">
                        Ab
                      </span>
                      <input 
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={settings.priceModifierType === 'none'}
                        className="w-full bg-white border border-slate-200 rounded-lg pl-9 pr-7 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                        placeholder="z.B. 80"
                        value={settings.minPriceThreshold !== undefined && settings.minPriceThreshold !== null ? settings.minPriceThreshold : ''}
                        onChange={(e) => {
                          const raw = e.target.value
                          setSettings({ 
                            ...settings, 
                            minPriceThreshold: raw === '' ? undefined : (parseFloat(raw) || 0) 
                          })
                        }}
                      />
                      <div className="absolute right-2.5 text-slate-500 font-bold text-xs pointer-events-none">
                        €
                      </div>
                    </div>

                    <div className="relative flex items-center">
                      <span className="absolute left-3 text-xs font-semibold text-slate-500 pointer-events-none select-none">
                        Unter
                      </span>
                      <input 
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={settings.priceModifierType === 'none'}
                        className="w-full bg-white border border-slate-200 rounded-lg pl-13 pr-7 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                        placeholder="optional"
                        value={settings.maxPriceThreshold !== undefined && settings.maxPriceThreshold !== null ? settings.maxPriceThreshold : ''}
                        onChange={(e) => {
                          const raw = e.target.value
                          setSettings({ 
                            ...settings, 
                            maxPriceThreshold: raw === '' ? undefined : (parseFloat(raw) || 0) 
                          })
                        }}
                      />
                      <div className="absolute right-2.5 text-slate-500 font-bold text-xs pointer-events-none">
                        €
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-slate-500 mt-1.5">
                    {getPriceRangeHelperText(settings.minPriceThreshold, settings.maxPriceThreshold)}
                  </p>
                </div>
              </div>
            </div>

            {/* Weitere Preisregeln (Regel 2, Regel 3, ...) */}
            {(settings.additionalPriceRules || []).map((rule, index) => {
              const updateRule = (patch: Partial<PriceRuleState>) => {
                const next = [...(settings.additionalPriceRules || [])]
                next[index] = { ...next[index], ...patch }
                setSettings({ ...settings, additionalPriceRules: next })
              }

              const removeRule = () => {
                const next = (settings.additionalPriceRules || []).filter((_, i) => i !== index)
                setSettings({ ...settings, additionalPriceRules: next })
              }

              const badgeText = getPriceRangeBadgeText(rule.minPriceThreshold, rule.maxPriceThreshold)

              return (
                <div key={rule.id || index} className="p-4 rounded-xl bg-slate-50/60 border border-slate-200/80 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-slate-200/70">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-700 bg-white px-2.5 py-0.5 rounded-md border border-slate-200 shadow-2xs">
                        Regel {index + 2}
                      </span>
                      {badgeText && (
                        <span className="text-xs font-semibold text-cyan-800 bg-cyan-50 px-2.5 py-0.5 rounded-md border border-cyan-200/70">
                          {badgeText}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={removeRule}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-600 hover:text-red-700 hover:bg-red-50 px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
                      title="Regel entfernen"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Entfernen
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {/* Typ */}
                    <div>
                      <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Typ</label>
                      <select
                        className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-900 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all shadow-sm"
                        value={rule.priceModifierType}
                        onChange={(e) => updateRule({ priceModifierType: e.target.value as any })}
                      >
                        <option value="none" className="text-slate-900 bg-white">Keine Änderung (1:1)</option>
                        <option value="percentage" className="text-slate-900 bg-white">Prozentual (%)</option>
                        <option value="fixed" className="text-slate-900 bg-white">Fixbetrag (€)</option>
                      </select>
                    </div>

                    {/* Wert */}
                    <div>
                      <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Wert</label>
                      <div className="relative">
                        <input
                          type="text"
                          inputMode="decimal"
                          disabled={rule.priceModifierType === 'none'}
                          className="w-full bg-white border border-slate-200 rounded-lg pl-4 pr-16 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                          placeholder="z.B. -5 für 5€ bzw. 5% Rabatt"
                          value={rule.priceModifierValue ?? ''}
                          onChange={(e) => {
                            const val = e.target.value
                            if (val === '' || val === '-' || /^-?\d*[.,]?\d*$/.test(val)) {
                              updateRule({ priceModifierValue: val })
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                              e.preventDefault()
                              const raw = String(rule.priceModifierValue ?? '').replace(',', '.')
                              const currentVal = parseFloat(raw) || 0
                              const step = 1
                              const nextVal = e.key === 'ArrowUp' ? currentVal + step : currentVal - step
                              const rounded = Math.round(nextVal * 100) / 100
                              updateRule({ priceModifierValue: rounded })
                            }
                          }}
                          onBlur={() => {
                            const raw = String(rule.priceModifierValue ?? '').trim().replace(',', '.')
                            const parsed = parseFloat(raw)
                            updateRule({
                              priceModifierValue: isNaN(parsed) ? 0 : parsed,
                            })
                          }}
                        />
                        <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                          {rule.priceModifierType !== 'none' && (
                            <div className="flex flex-col border border-slate-200 rounded overflow-hidden bg-white shadow-xs">
                              <button
                                type="button"
                                tabIndex={-1}
                                className="px-1 py-0.5 hover:bg-slate-100 text-slate-500 hover:text-slate-800 transition-colors leading-none cursor-pointer"
                                title="Erhöhen"
                                onClick={() => {
                                  const raw = String(rule.priceModifierValue ?? '').replace(',', '.')
                                  const currentVal = parseFloat(raw) || 0
                                  const nextVal = Math.round((currentVal + 1) * 100) / 100
                                  updateRule({ priceModifierValue: nextVal })
                                }}
                              >
                                <ChevronUp className="w-2.5 h-2.5" />
                              </button>
                              <button
                                type="button"
                                tabIndex={-1}
                                className="px-1 py-0.5 hover:bg-slate-100 text-slate-500 hover:text-slate-800 transition-colors leading-none border-t border-slate-200 cursor-pointer"
                                title="Verringern"
                                onClick={() => {
                                  const raw = String(rule.priceModifierValue ?? '').replace(',', '.')
                                  const currentVal = parseFloat(raw) || 0
                                  const nextVal = Math.round((currentVal - 1) * 100) / 100
                                  updateRule({ priceModifierValue: nextVal })
                                }}
                              >
                                <ChevronDown className="w-2.5 h-2.5" />
                              </button>
                            </div>
                          )}
                          <span className="text-slate-500 font-bold text-sm pointer-events-none min-w-[14px] text-center">
                            {rule.priceModifierType === 'percentage' ? '%' : rule.priceModifierType === 'fixed' ? '€' : ''}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Berechnungsgrundlage / Basispreis */}
                    <div>
                      <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Berechnungsgrundlage (Basispreis)</label>
                      <select
                        disabled={rule.priceModifierType === 'none'}
                        className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-900 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                        value={rule.priceBase || 'standard'}
                        onChange={(e) => updateRule({ priceBase: e.target.value as any })}
                      >
                        <option value="standard" className="text-slate-900 bg-white">Standard-Preis (Verkaufspreis)</option>
                        <option value="msrp" className="text-slate-900 bg-white">UVP (Unverbindliche Preisempfehlung)</option>
                        <option value="reduced" className="text-slate-900 bg-white">Reduzierter Preis (Aktionspreis)</option>
                        <option value="all" className="text-slate-900 bg-white">Standard- & Reduzierter Preis</option>
                      </select>
                      <p className="text-xs text-slate-500 mt-1.5">Auf welchen Produktpreis der Aufschlag/Abschlag angewendet wird.</p>
                    </div>

                    {/* Preisgrenzen (Ab / Unter) */}
                    <div>
                      <label className="block text-xs font-bold text-slate-700 uppercase mb-2">Preisspanne / Grenze (€)</label>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="relative flex items-center">
                          <span className="absolute left-3 text-xs font-semibold text-slate-500 pointer-events-none select-none">
                            Ab
                          </span>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            disabled={rule.priceModifierType === 'none'}
                            className="w-full bg-white border border-slate-200 rounded-lg pl-9 pr-7 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                            placeholder="optional"
                            value={rule.minPriceThreshold !== undefined && rule.minPriceThreshold !== null ? rule.minPriceThreshold : ''}
                            onChange={(e) => {
                              const raw = e.target.value
                              updateRule({
                                minPriceThreshold: raw === '' ? undefined : (parseFloat(raw) || 0),
                              })
                            }}
                          />
                          <div className="absolute right-2.5 text-slate-500 font-bold text-xs pointer-events-none">
                            €
                          </div>
                        </div>

                        <div className="relative flex items-center">
                          <span className="absolute left-3 text-xs font-semibold text-slate-500 pointer-events-none select-none">
                            Unter
                          </span>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            disabled={rule.priceModifierType === 'none'}
                            className="w-full bg-white border border-slate-200 rounded-lg pl-13 pr-7 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all disabled:opacity-50 disabled:bg-slate-50 shadow-sm"
                            placeholder="z.B. 80"
                            value={rule.maxPriceThreshold !== undefined && rule.maxPriceThreshold !== null ? rule.maxPriceThreshold : ''}
                            onChange={(e) => {
                              const raw = e.target.value
                              updateRule({
                                maxPriceThreshold: raw === '' ? undefined : (parseFloat(raw) || 0),
                              })
                            }}
                          />
                          <div className="absolute right-2.5 text-slate-500 font-bold text-xs pointer-events-none">
                            €
                          </div>
                        </div>
                      </div>
                      <p className="text-xs text-slate-500 mt-1.5">
                        {getPriceRangeHelperText(rule.minPriceThreshold, rule.maxPriceThreshold)}
                      </p>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Buttons zum Hinzufügen weiterer Regeln */}
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            {settings.minPriceThreshold !== undefined &&
              settings.minPriceThreshold > 0 &&
              !(settings.additionalPriceRules || []).some(
                (r) => Number(r.maxPriceThreshold) === Number(settings.minPriceThreshold)
              ) && (
                <button
                  type="button"
                  onClick={() => {
                    const nextRules: PriceRuleState[] = [
                      ...(settings.additionalPriceRules || []),
                      {
                        id: `rule_${Date.now()}`,
                        priceModifierType: settings.priceModifierType !== 'none' ? settings.priceModifierType : 'fixed',
                        priceModifierValue: 0,
                        priceBase: settings.priceBase || 'standard',
                        minPriceThreshold: undefined,
                        maxPriceThreshold: settings.minPriceThreshold,
                      },
                    ]
                    setSettings({ ...settings, additionalPriceRules: nextRules })
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-cyan-800 bg-cyan-50 hover:bg-cyan-100/80 border border-cyan-200 rounded-xl transition-colors cursor-pointer shadow-2xs"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Regel für Produkte unter {settings.minPriceThreshold} € anlegen
                </button>
              )}

            <button
              type="button"
              onClick={() => {
                const nextRules: PriceRuleState[] = [
                  ...(settings.additionalPriceRules || []),
                  {
                    id: `rule_${Date.now()}`,
                    priceModifierType: settings.priceModifierType !== 'none' ? settings.priceModifierType : 'fixed',
                    priceModifierValue: 0,
                    priceBase: settings.priceBase || 'standard',
                    minPriceThreshold: undefined,
                    maxPriceThreshold: undefined,
                  },
                ]
                setSettings({ ...settings, additionalPriceRules: nextRules })
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl transition-colors cursor-pointer shadow-2xs"
            >
              <Plus className="w-3.5 h-3.5" />
              Weitere Regel hinzufügen
            </button>
          </div>

          <p className="text-xs text-slate-500 mt-3">
            Nutzen Sie negative Werte (z.B. -5) für einen Discount/Abschlag. Regeln werden von oben nach unten geprüft – die erste passende Regel greift.
          </p>
        </div>

        {/* Währung & Umrechnungsfaktor */}
        <div className={`pt-4 border-t border-slate-100 transition-all ${!settings.syncPrice ? 'opacity-50 pointer-events-none' : ''}`}>
          <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <input 
                type="checkbox" 
                id={`currency_conversion_${integration.id}`}
                className="w-4 h-4 rounded border-slate-300 text-cyan-600 focus:ring-cyan-500 cursor-pointer" 
                checked={!!settings.enableCurrencyConversion}
                onChange={(e) => {
                  const isChecked = e.target.checked
                  const curr = isChecked 
                    ? (settings.targetCurrency && settings.targetCurrency !== 'EUR' ? settings.targetCurrency : (detectedCurrency !== 'EUR' ? detectedCurrency : 'SEK')) 
                    : 'EUR'
                  const rate = settings.exchangeRate && settings.targetCurrency === curr ? settings.exchangeRate : (curr === 'SEK' ? 11.0 : (detectedRate || 1.0))
                  const round = settings.roundingMode || (curr === 'SEK' ? 'round' : (detectedRound || 'decimals'))
                  setSettings({ 
                    ...settings, 
                    enableCurrencyConversion: isChecked,
                    targetCurrency: curr,
                    exchangeRate: rate,
                    roundingMode: round
                  })
                }}
              />
              <label htmlFor={`currency_conversion_${integration.id}`} className="cursor-pointer select-none">
                <p className="font-bold text-slate-900">Währungsumrechnung aktivieren</p>
                <p className="text-xs text-slate-500 mt-0.5">Für Marktplätze mit Fremdwährung aktivieren (z.B. Schweden mit SEK oder Polen mit PLN).</p>
              </label>
            </div>
            {settings.enableCurrencyConversion && (
              <span className="text-xs font-semibold px-2.5 py-1 bg-cyan-50 text-cyan-700 border border-cyan-200/60 rounded-full">
                Aktiv ({settings.targetCurrency || 'EUR'})
              </span>
            )}
          </div>

          {settings.enableCurrencyConversion && (
            <div className="mt-4 p-4 bg-slate-50/50 rounded-xl border border-slate-200/60 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
                {/* Währung */}
                <div className="flex flex-col justify-end">
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2 h-4 leading-4 truncate">
                    Marktplatzwährung
                  </label>
                  <select 
                    className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-900 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all shadow-sm"
                    value={settings.targetCurrency || 'EUR'}
                    onChange={(e) => {
                      const curr = e.target.value
                      let defaultRate = 1.0
                      let defaultRound: 'round' | 'decimals' = 'decimals'
                      if (curr === 'SEK') { defaultRate = 11.0; defaultRound = 'round' }
                      else if (curr === 'PLN') { defaultRate = 4.3; defaultRound = 'decimals' }
                      else if (curr === 'CZK') { defaultRate = 25.0; defaultRound = 'round' }
                      else if (curr === 'HUF') { defaultRate = 400.0; defaultRound = 'round' }
                      else if (curr === 'CHF') { defaultRate = 0.95; defaultRound = 'decimals' }
                      setSettings({ 
                        ...settings, 
                        targetCurrency: curr, 
                        exchangeRate: settings.exchangeRate && settings.targetCurrency === curr ? settings.exchangeRate : defaultRate,
                        roundingMode: settings.roundingMode || defaultRound
                      })
                    }}
                  >
                    <option value="EUR" className="text-slate-900 bg-white">EUR (€) - Euro</option>
                    <option value="SEK" className="text-slate-900 bg-white">SEK (kr) - Schwedische Krone</option>
                    <option value="PLN" className="text-slate-900 bg-white">PLN (zł) - Polnischer Złoty</option>
                    <option value="CZK" className="text-slate-900 bg-white">CZK (Kč) - Tschechische Krone</option>
                    <option value="CHF" className="text-slate-900 bg-white">CHF (Fr.) - Schweizer Franken</option>
                    <option value="HUF" className="text-slate-900 bg-white">HUF (Ft) - Ungarischer Forint</option>
                    <option value="RON" className="text-slate-900 bg-white">RON (lei) - Rumänischer Leu</option>
                    <option value="GBP" className="text-slate-900 bg-white">GBP (£) - Britisches Pfund</option>
                    <option value="USD" className="text-slate-900 bg-white">USD ($) - US-Dollar</option>
                  </select>
                </div>

                {/* Umrechnungsfaktor */}
                <div className="flex flex-col justify-end">
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2 h-4 leading-4 truncate">
                    Umrechnungsfaktor
                  </label>
                  <div className="relative flex items-center">
                    <span className="absolute left-3 text-xs font-semibold text-slate-500 pointer-events-none select-none">
                      1 € =
                    </span>
                    <input 
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      className="w-full bg-white border border-slate-200 rounded-lg pl-12 pr-10 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-500 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all shadow-sm"
                      placeholder="11.0"
                      value={settings.exchangeRate !== undefined && settings.exchangeRate !== null ? settings.exchangeRate : (settings.targetCurrency === 'SEK' ? 11.0 : 1.0)}
                      onChange={(e) => {
                        const raw = e.target.value
                        setSettings({ 
                          ...settings, 
                          exchangeRate: raw === '' ? undefined : (parseFloat(raw) || 1.0) 
                        })
                      }}
                    />
                    <div className="absolute right-3 text-slate-500 font-bold text-xs pointer-events-none select-none">
                      {settings.targetCurrency === 'SEK' ? 'kr' : settings.targetCurrency || 'EUR'}
                    </div>
                  </div>
                </div>

                {/* Rundung */}
                <div className="flex flex-col justify-end">
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-2 h-4 leading-4 truncate">
                    Rundungsmodus
                  </label>
                  <select 
                    className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-900 focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 outline-none transition-all shadow-sm"
                    value={settings.roundingMode || (settings.targetCurrency === 'SEK' ? 'round' : 'decimals')}
                    onChange={(e) => setSettings({ ...settings, roundingMode: e.target.value as any })}
                  >
                    <option value="round" className="text-slate-900 bg-white">Ganze Zahl (z.B. 349 kr)</option>
                    <option value="decimals" className="text-slate-900 bg-white">2 Nachkommastellen (z.B. 349.50)</option>
                  </select>
                </div>
              </div>
              <p className="text-xs text-slate-500">
                Basispreise und Angebotspreise in Euro (€) werden automatisch mit diesem Faktor multipliziert.
              </p>
            </div>
          )}
        </div>

      </div>
      
      <div className="p-4 bg-slate-50/50 border-t border-slate-100 flex justify-end">
        <button
          onClick={handleSave}
          disabled={isSaving}
          className="inline-flex items-center gap-2 px-6 py-2.5 bg-slate-900 text-white rounded-xl font-semibold hover:bg-slate-800 transition-colors disabled:opacity-70"
        >
          {isSaving ? <Check className="w-4 h-4 animate-pulse" /> : <Save className="w-4 h-4" />}
          Speichern
        </button>
      </div>
    </div>
  )
}

export function SyncSettingsClient({ integrations }: { integrations: any[] }) {
  const [notification, setNotification] = useState<{ message: string; description?: string; type: 'success' | 'error' | 'info' } | null>(null)

  const showNotification = (message: string, description?: string, type: 'success' | 'error' | 'info' = 'info') => {
    setNotification({ message, description, type })
    if (type !== 'error') {
      setTimeout(() => setNotification(null), 8000)
    }
  }

  if (integrations.length === 0) {
    return (
      <div className="bg-white p-12 rounded-2xl border border-slate-100 shadow-sm text-center">
        <div className="w-16 h-16 bg-slate-50 rounded-full flex items-center justify-center mx-auto mb-4">
          <ServerCrash className="w-8 h-8 text-slate-300" />
        </div>
        <h3 className="text-xl font-bold text-slate-900">Keine Integrationen gefunden</h3>
        <p className="text-slate-500 mt-2">Bitte binden Sie zuerst unter "Integrationen" Marktplätze an.</p>
      </div>
    )
  }

  return (
    <>
      {notification && (
        <div className="fixed top-6 right-6 z-[9999] animate-in fade-in slide-in-from-top-4 duration-300">
          <div className={`flex items-start gap-3 p-4 rounded-2xl shadow-2xl border max-w-sm ${
            notification.type === 'success' ? 'bg-white border-emerald-100 text-emerald-900' : 
            notification.type === 'error' ? 'bg-white border-red-100 text-red-900' :
            'bg-white border-indigo-100 text-indigo-900'
          }`}>
            <div className={`p-2 rounded-xl mt-0.5 ${
              notification.type === 'success' ? 'bg-emerald-50 text-emerald-600' : 
              notification.type === 'error' ? 'bg-red-50 text-red-600' :
              'bg-indigo-50 text-indigo-600'
            }`}>
              {notification.type === 'success' ? <CheckCircle2 size={20} /> : <AlertCircle size={20} />}
            </div>
            <div className="flex-1 pr-2">
              <p className="text-sm font-bold">{notification.message}</p>
              {notification.description && <p className="text-xs leading-relaxed opacity-80">{notification.description}</p>}
            </div>
            <button 
              onClick={() => setNotification(null)}
              className="p-1 hover:bg-slate-50 rounded-lg transition-colors text-slate-400"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {integrations.map((integration) => (
          <IntegrationCard key={integration.id} integration={integration} allIntegrations={integrations} showNotification={showNotification} />
        ))}
      </div>
    </>
  )
}
