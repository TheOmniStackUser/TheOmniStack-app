'use client'

import { useActionState, useState, useTransition } from 'react'
import {
  CheckCircle2,
  AlertCircle,
  Loader2,
  Plus,
  Edit3,
  Wifi,
  ShieldCheck,
  X,
  Store,
  Info,
} from 'lucide-react'
import { saveLoomIntegrationAction, testLoomConnectionAction } from '@/app/actions/integrations'
import { LOOM_PRODUCTION_BASE_URL, LOOM_SHOP_CODES, LOOM_SHOP_PRESETS, type LoomKnownShopCode } from '@/lib/loom-config'
import { DisconnectButton } from './disconnect-button'

export interface LoomIntegrationItem {
  id: string
  sellerId?: string | null
  environment?: string | null
  hasApiKey: boolean
  isActive: boolean
  shopCode: string
  shopLabel: string
  baseUrl: string
  currency: string
  syncStock: boolean
  syncPrice: boolean
  syncOrders: boolean
  autoAcceptOrders: boolean
  lastOrderPollAt?: string | null
  lastConnectionTestAt?: number
  lastConnectionTestOk?: boolean
  lastConnectionTestMessage?: string
}

interface FormDraft {
  id?: string
  shopCode: string
  shopLabel: string
  baseUrl: string
  apiKey: string
  currency: string
  syncStock: boolean
  syncPrice: boolean
  syncOrders: boolean
  autoAcceptOrders: boolean
  hasExistingKey: boolean
}

function createDraftFromPreset(shopCode: LoomKnownShopCode | ''): FormDraft {
  const preset = shopCode ? LOOM_SHOP_PRESETS[shopCode] : undefined
  return {
    shopCode: preset?.shopCode || '',
    shopLabel: preset?.label || '',
    baseUrl: LOOM_PRODUCTION_BASE_URL,
    apiKey: '',
    currency: preset?.currency || 'EUR',
    syncStock: false,
    syncPrice: false,
    syncOrders: false,
    autoAcceptOrders: true,
    hasExistingKey: false,
  }
}

function createDraftFromExisting(item: LoomIntegrationItem): FormDraft {
  return {
    id: item.id,
    shopCode: item.shopCode,
    shopLabel: item.shopLabel,
    baseUrl: item.baseUrl || '',
    apiKey: '',
    currency: item.currency || 'EUR',
    syncStock: item.syncStock,
    syncPrice: item.syncPrice,
    syncOrders: item.syncOrders,
    autoAcceptOrders: item.autoAcceptOrders,
    hasExistingKey: item.hasApiKey,
  }
}

export function LoomIntegrationForm({
  initialIntegrations,
}: {
  initialIntegrations: LoomIntegrationItem[]
}) {
  const [state, formAction, isSaving] = useActionState(saveLoomIntegrationAction, undefined)
  const [draft, setDraft] = useState<FormDraft | null>(
    initialIntegrations.length === 0 ? createDraftFromPreset('DE') : null
  )
  const [testResultById, setTestResultById] = useState<
    Record<string, { ok: boolean; message: string }>
  >({})
  const [testingKey, setTestingKey] = useState<string | null>(null)
  const [, startTransition] = useTransition()

  const configuredCodes = new Set(
    initialIntegrations.map((i) => i.shopCode.toUpperCase()).filter(Boolean)
  )
  const unconfiguredPresets = LOOM_SHOP_CODES.filter((code) => !configuredCodes.has(code))

  const handleTestSavedShop = (item: LoomIntegrationItem) => {
    setTestingKey(item.id)
    startTransition(async () => {
      const res = await testLoomConnectionAction({
        integrationId: item.id,
        baseUrl: item.baseUrl,
      })
      setTestResultById((prev) => ({
        ...prev,
        [item.id]: { ok: res.success, message: res.message },
      }))
      setTestingKey(null)
    })
  }

  const handleTestDraft = () => {
    if (!draft) return
    const key = draft.id || 'draft'
    setTestingKey(key)
    startTransition(async () => {
      const res = await testLoomConnectionAction({
        integrationId: draft.id,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey || undefined,
      })
      setTestResultById((prev) => ({
        ...prev,
        [key]: { ok: res.success, message: res.message },
      }))
      setTestingKey(null)
    })
  }

  const activePreset =
    draft?.shopCode && draft.shopCode.toUpperCase() in LOOM_SHOP_PRESETS
      ? LOOM_SHOP_PRESETS[draft.shopCode.toUpperCase() as LoomKnownShopCode]
      : null

  return (
    <div className="space-y-6">
      <div className="p-4 rounded-xl bg-teal-50/70 border border-teal-200/80 text-xs text-teal-950 space-y-1.5">
        <div className="font-bold flex items-center gap-1.5">
          <Info className="w-4 h-4 text-teal-700 shrink-0" />
          <span>Parallelbetrieb zu Mirakl (Migration bis 31.12.2026)</span>
        </div>
        <p className="leading-relaxed text-teal-900">
          Jeder der 5 Secret Sales Shops (<strong>DE</strong>, <strong>NL</strong>, <strong>SE</strong>, <strong>TBD</strong>, <strong>VD</strong>) erhält seinen eigenen Loom API-Key (<code>X-Api-Key</code>). Alle Sync-Schalter starten standardmäßig <strong>AUS</strong>, damit bestehende Mirakl-Anbindungen ohne Doppel-Importe weiterlaufen, bis Bestand/Preise übertragen sind und Secret Sales auf Loom umschaltet.
        </p>
      </div>

      {/* Connected Loom Shops */}
      {initialIntegrations.length > 0 && (
        <div className="space-y-3">
          <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider">
            Konfigurierte Loom Shops ({initialIntegrations.length})
          </h4>
          <div className="grid gap-3">
            {initialIntegrations.map((item) => {
              const testRes = testResultById[item.id]
              return (
                <div
                  key={item.id}
                  className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm space-y-3"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <div className="w-10 h-10 rounded-lg bg-teal-50 border border-teal-200 flex items-center justify-center shrink-0">
                        <span className="text-teal-800 font-black text-xs">{item.shopCode || 'LOOM'}</span>
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-900 text-sm">{item.shopLabel}</span>
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                            {item.currency}
                          </span>
                          {item.hasApiKey && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                              <ShieldCheck className="w-3 h-3" />
                              API-Key verschlüsselt
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 font-mono mt-0.5 break-all">
                          {item.baseUrl || 'Base URL noch nicht eingetragen'}
                        </p>
                        <div className="flex flex-wrap gap-1.5 mt-2">
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${
                              item.syncStock
                                ? 'bg-green-50 text-green-700 border-green-200'
                                : 'bg-slate-50 text-slate-500 border-slate-200'
                            }`}
                          >
                            Bestand: {item.syncStock ? 'AN' : 'AUS'}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${
                              item.syncPrice
                                ? 'bg-green-50 text-green-700 border-green-200'
                                : 'bg-slate-50 text-slate-500 border-slate-200'
                            }`}
                          >
                            Preise: {item.syncPrice ? 'AN' : 'AUS'}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${
                              item.syncOrders
                                ? 'bg-green-50 text-green-700 border-green-200'
                                : 'bg-slate-50 text-slate-500 border-slate-200'
                            }`}
                          >
                            Bestellungen: {item.syncOrders ? 'AN' : 'AUS'}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={testingKey === item.id}
                        onClick={() => handleTestSavedShop(item)}
                        className="px-3 py-1.5 bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 rounded-lg text-xs font-semibold transition-all inline-flex items-center gap-1.5 disabled:opacity-50"
                      >
                        {testingKey === item.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Wifi className="w-3.5 h-3.5" />
                        )}
                        Testen
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraft(createDraftFromExisting(item))}
                        className="px-3 py-1.5 bg-slate-50 hover:bg-slate-100 text-slate-700 border border-slate-200 rounded-lg text-xs font-semibold transition-all inline-flex items-center gap-1.5"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Bearbeiten
                      </button>
                      <DisconnectButton type="loom" id={item.id} />
                    </div>
                  </div>

                  {testRes && (
                    <div
                      className={`p-2.5 rounded-lg text-xs flex items-center gap-2 border ${
                        testRes.ok
                          ? 'bg-green-50 text-green-800 border-green-200'
                          : 'bg-red-50 text-red-800 border-red-200'
                      }`}
                    >
                      {testRes.ok ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0 text-green-600" />
                      ) : (
                        <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
                      )}
                      <span>{testRes.message}</span>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Quick-add buttons for unconfigured shops */}
      {!draft && (
        <div className="space-y-2">
          {unconfiguredPresets.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {unconfiguredPresets.map((code) => {
                const preset = LOOM_SHOP_PRESETS[code]
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setDraft(createDraftFromPreset(code))}
                    className="inline-flex items-center gap-1.5 px-3 py-2 border border-dashed border-teal-300 hover:border-teal-500 bg-white hover:bg-teal-50/50 text-slate-800 rounded-xl text-xs font-semibold transition-all"
                  >
                    <Plus className="w-3.5 h-3.5 text-teal-600" />
                    {preset.shopCode} · {preset.brandSite} ({preset.currency})
                  </button>
                )
              })}
            </div>
          )}

          <button
            type="button"
            onClick={() => setDraft(createDraftFromPreset(''))}
            className="inline-flex items-center gap-2 px-4 py-2 border border-slate-300 hover:border-slate-400 bg-white text-slate-700 rounded-xl text-xs font-semibold transition-all"
          >
            <Store className="w-4 h-4 text-teal-600" />
            Weiteren Loom Shop hinzufügen
          </button>
        </div>
      )}

      {/* Add / Edit Shop Form */}
      {draft && (
        <form
          action={formAction}
          className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm space-y-5 max-w-2xl"
        >
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h4 className="text-sm font-bold text-slate-900">
              {draft.id ? `Shop bearbeiten: ${draft.shopLabel}` : 'Neuen Loom Shop konfigurieren'}
            </h4>
            {initialIntegrations.length > 0 && (
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-md"
                title="Abbrechen"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {draft.id && <input type="hidden" name="id" value={draft.id} />}
          <input type="hidden" name="syncStock" value={draft.syncStock ? 'true' : 'false'} />
          <input type="hidden" name="syncPrice" value={draft.syncPrice ? 'true' : 'false'} />
          <input type="hidden" name="syncOrders" value={draft.syncOrders ? 'true' : 'false'} />
          <input type="hidden" name="autoAcceptOrders" value={draft.autoAcceptOrders ? 'true' : 'false'} />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label htmlFor="loom-shopCode" className="block text-sm font-semibold text-slate-800">
                Shop-Code
              </label>
              <input
                id="loom-shopCode"
                name="shopCode"
                type="text"
                required
                value={draft.shopCode}
                onChange={(e) => {
                  const nextCode = e.target.value.toUpperCase()
                  const preset = LOOM_SHOP_PRESETS[nextCode as LoomKnownShopCode]
                  setDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          shopCode: nextCode,
                          shopLabel: !prev.id && preset ? preset.label : prev.shopLabel,
                          currency: !prev.id && preset ? preset.currency : prev.currency,
                        }
                      : prev
                  )
                }}
                placeholder="DE, NL, SE, TBD oder VD"
                className="block w-full px-3.5 py-2 border border-slate-300 rounded-xl bg-white text-slate-900 placeholder:text-slate-500 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500"
              />
              {state?.errors?.shopCode && (
                <p className="text-xs text-red-600">{state.errors.shopCode[0]}</p>
              )}
            </div>

            <div className="space-y-1">
              <label htmlFor="loom-shopLabel" className="block text-sm font-semibold text-slate-800">
                Anzeigename
              </label>
              <input
                id="loom-shopLabel"
                name="shopLabel"
                type="text"
                value={draft.shopLabel}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, shopLabel: e.target.value } : prev))
                }
                placeholder="z.B. Loom DE (Dress For Less)"
                className="block w-full px-3.5 py-2 border border-slate-300 rounded-xl bg-white text-slate-900 placeholder:text-slate-500 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="loom-baseUrl" className="block text-sm font-semibold text-slate-800">
              Loom API Base URL (erforderlich)
            </label>
            <input
              id="loom-baseUrl"
              name="baseUrl"
              type="url"
              required
              value={draft.baseUrl}
              onChange={(e) =>
                setDraft((prev) => (prev ? { ...prev, baseUrl: e.target.value } : prev))
              }
              placeholder={LOOM_PRODUCTION_BASE_URL}
              className="block w-full px-3.5 py-2 border border-slate-300 rounded-xl bg-white text-slate-900 placeholder:text-slate-500 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500"
            />
            <p className="text-[11px] text-slate-500">
              Pro Shop konfigurierbar (Produktiv-URL laut Secret Sales: <code>{LOOM_PRODUCTION_BASE_URL}</code>).
            </p>
            {state?.errors?.baseUrl && (
              <p className="text-xs text-red-600">{state.errors.baseUrl[0]}</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2 space-y-1">
              <label htmlFor="loom-apiKey" className="block text-sm font-semibold text-slate-800">
                Shop API-Key (X-Api-Key)
              </label>
              <input
                id="loom-apiKey"
                name="apiKey"
                type="password"
                value={draft.apiKey}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, apiKey: e.target.value } : prev))
                }
                placeholder={
                  draft.hasExistingKey
                    ? 'Gespeichert (leer lassen zum Behalten)'
                    : 'Loom API-Key für diesen Shop einfügen'
                }
                className="block w-full px-3.5 py-2 border border-slate-300 rounded-xl bg-white text-slate-900 placeholder:text-slate-500 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500"
              />
              {state?.errors?.apiKey && (
                <p className="text-xs text-red-600">{state.errors.apiKey[0]}</p>
              )}
            </div>

            <div className="space-y-1">
              <label htmlFor="loom-currency" className="block text-sm font-semibold text-slate-800">
                Währung
              </label>
              <select
                id="loom-currency"
                name="currency"
                value={draft.currency}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, currency: e.target.value } : prev))
                }
                className="block w-full px-3.5 py-2 border border-slate-300 rounded-xl bg-white text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500"
              >
                <option value="EUR" className="text-slate-900 bg-white">EUR</option>
                <option value="SEK" className="text-slate-900 bg-white">SEK</option>
                <option value="GBP" className="text-slate-900 bg-white">GBP</option>
                <option value="PLN" className="text-slate-900 bg-white">PLN</option>
                <option value="CHF" className="text-slate-900 bg-white">CHF</option>
              </select>
            </div>
          </div>

          {activePreset && (
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700">
              <span className="font-semibold text-slate-900">Voreingestellte Kanal-Preisregel ({activePreset.shopCode}): </span>
              <span>{activePreset.priceRuleNote}. Anpassbar unter Produkte → Einstellungen.</span>
            </div>
          )}

          {/* Sync Toggles */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <label className="flex items-center justify-between p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
              <div>
                <div className="text-xs font-bold text-slate-900">Bestandsabgleich</div>
                <div className="text-[11px] text-slate-500">Bestand an Loom übertragen</div>
              </div>
              <input
                type="checkbox"
                checked={draft.syncStock}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, syncStock: e.target.checked } : prev))
                }
                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
            </label>

            <label className="flex items-center justify-between p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
              <div>
                <div className="text-xs font-bold text-slate-900">Preisabgleich</div>
                <div className="text-[11px] text-slate-500">Preise gemäß Kanalregel senden</div>
              </div>
              <input
                type="checkbox"
                checked={draft.syncPrice}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, syncPrice: e.target.checked } : prev))
                }
                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
            </label>

            <label className="flex items-center justify-between p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
              <div>
                <div className="text-xs font-bold text-slate-900">Bestellabruf</div>
                <div className="text-[11px] text-slate-500">Automatisch per GET /v1/orders abrufen</div>
              </div>
              <input
                type="checkbox"
                checked={draft.syncOrders}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, syncOrders: e.target.checked } : prev))
                }
                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
            </label>

            <label className="flex items-center justify-between p-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
              <div>
                <div className="text-xs font-bold text-slate-900">Bestellungen auto-annehmen</div>
                <div className="text-[11px] text-slate-500">POST /v2/orders/&#123;id&#125; beim Import</div>
              </div>
              <input
                type="checkbox"
                checked={draft.autoAcceptOrders}
                onChange={(e) =>
                  setDraft((prev) =>
                    prev ? { ...prev, autoAcceptOrders: e.target.checked } : prev
                  )
                }
                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
            </label>
          </div>

          {testResultById[draft.id || 'draft'] && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
                testResultById[draft.id || 'draft'].ok
                  ? 'bg-green-50 text-green-800 border-green-200'
                  : 'bg-red-50 text-red-800 border-red-200'
              }`}
            >
              {testResultById[draft.id || 'draft'].ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-green-600" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
              )}
              <span>{testResultById[draft.id || 'draft'].message}</span>
            </div>
          )}

          {state?.message && (
            <div
              className={`p-3 rounded-xl text-xs border ${
                state.success
                  ? 'bg-green-50 text-green-800 border-green-200'
                  : 'bg-red-50 text-red-800 border-red-200'
              }`}
            >
              {state.message}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              disabled={testingKey === (draft.id || 'draft')}
              onClick={handleTestDraft}
              className="px-4 py-2.5 border border-teal-300 rounded-xl text-sm font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 transition-all inline-flex items-center gap-2 disabled:opacity-50"
            >
              {testingKey === (draft.id || 'draft') ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Wifi className="w-4 h-4" />
              )}
              Verbindung testen
            </button>

            <button
              type="submit"
              disabled={isSaving}
              className="px-6 py-2.5 border border-transparent rounded-xl shadow-sm text-sm font-bold text-white bg-teal-700 hover:bg-teal-800 transition-all disabled:opacity-50"
            >
              {isSaving ? 'Wird gespeichert...' : 'Shop speichern'}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
