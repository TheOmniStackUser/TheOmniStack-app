'use client'

import { useState, useActionState } from 'react'
import {
  saveGalaxusIntegrationAction,
  testGalaxusConnectionAction,
  previewGalaxusFeedsAction,
  syncGalaxusFeedsNowAction,
} from '@/app/actions/integrations'
import { DisconnectButton } from './disconnect-button'
import {
  CheckCircle2,
  AlertCircle,
  Loader2,
  Plug,
  Eye,
  UploadCloud,
  Download,
  X,
  KeyRound,
  FolderOpen,
  ShieldCheck,
} from 'lucide-react'

export interface GalaxusFormProps {
  isConnected: boolean
  hasPassword: boolean
  hasSshKey: boolean
  initialConfig: {
    host: string
    port: number
    username: string
    providerName: string
    supplierId: string
    environment: 'sandbox' | 'production'
    productFeedDir: string
    ediInboundDir: string
    ediOutboundDir: string
    currency: 'EUR' | 'CHF'
    vatRate: number
    syncStockPrice: boolean
    syncProductData: boolean
    syncOrders: boolean
    deleteProcessedEdi: boolean
    autoOrderResponse: boolean
    defaultLeadTimeDays?: number
    defaultRestockTimeDays?: number
    weeeNumber?: string
    lastFeedSync?: { timestamp?: number; status?: string; stockPricingCount?: number; productDataCount?: number }
    lastEdiSync?: { timestamp?: number; status?: string; processedCancels?: number; processedReturns?: number }
  }
}

export function GalaxusIntegrationForm({
  isConnected,
  hasPassword,
  hasSshKey,
  initialConfig,
}: GalaxusFormProps) {
  const [state, action, pending] = useActionState(saveGalaxusIntegrationAction, undefined)

  const [environment, setEnvironment] = useState<'sandbox' | 'production'>(initialConfig.environment)
  const [host, setHost] = useState(initialConfig.host || 'ftp.digitecgalaxus.ch')
  const [port, setPort] = useState(String(initialConfig.port || 22))
  const [username, setUsername] = useState(initialConfig.username || '')
  const [password, setPassword] = useState('')
  const [showSshKey, setShowSshKey] = useState(hasSshKey)
  const [sshPrivateKey, setSshPrivateKey] = useState('')
  const [sshPassphrase, setSshPassphrase] = useState('')
  const [providerName, setProviderName] = useState(initialConfig.providerName || '')
  const [supplierId, setSupplierId] = useState(initialConfig.supplierId || '')
  const [productFeedDir, setProductFeedDir] = useState(initialConfig.productFeedDir || '/ProductData')
  const [ediInboundDir, setEdiInboundDir] = useState(initialConfig.ediInboundDir)
  const [ediOutboundDir, setEdiOutboundDir] = useState(initialConfig.ediOutboundDir)
  const [currency, setCurrency] = useState<'EUR' | 'CHF'>(initialConfig.currency || 'EUR')
  const [vatRate, setVatRate] = useState(String(initialConfig.vatRate ?? 19))

  const [syncStockPrice, setSyncStockPrice] = useState(initialConfig.syncStockPrice)
  const [syncProductData, setSyncProductData] = useState(initialConfig.syncProductData)
  const [syncOrders, setSyncOrders] = useState(initialConfig.syncOrders)
  const [autoOrderResponse, setAutoOrderResponse] = useState(initialConfig.autoOrderResponse)
  const [deleteProcessedEdi, setDeleteProcessedEdi] = useState(initialConfig.deleteProcessedEdi)

  const [testingConn, setTestingConn] = useState(false)
  const [testResult, setTestResult] = useState<{
    success: boolean
    message: string
    directories?: { path: string; label: string; exists: boolean; fileCount?: number }[]
  } | null>(null)

  const [syncingFeeds, setSyncingFeeds] = useState(false)
  const [feedSyncResult, setFeedSyncResult] = useState<{
    success: boolean
    message: string
    warnings?: string[]
  } | null>(null)

  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewModal, setPreviewModal] = useState<{
    open: boolean
    itemsCount: number
    warnings: string[]
    files: { fileName: string; rowCount: number; preview: string; content: string }[]
    activeTab: number
  } | null>(null)

  const handleEnvironmentChange = (nextEnv: 'sandbox' | 'production') => {
    setEnvironment(nextEnv)
    const oldDefaultIn = environment === 'sandbox' ? '/OrderData_EU/Test/dg2partner' : '/OrderData_EU/Live/dg2partner'
    const oldDefaultOut = environment === 'sandbox' ? '/OrderData_EU/Test/partner2dg' : '/OrderData_EU/Live/partner2dg'
    const nextDefaultIn = nextEnv === 'sandbox' ? '/OrderData_EU/Test/dg2partner' : '/OrderData_EU/Live/dg2partner'
    const nextDefaultOut = nextEnv === 'sandbox' ? '/OrderData_EU/Test/partner2dg' : '/OrderData_EU/Live/partner2dg'

    if (ediInboundDir === oldDefaultIn || !ediInboundDir) {
      setEdiInboundDir(nextDefaultIn)
    }
    if (ediOutboundDir === oldDefaultOut || !ediOutboundDir) {
      setEdiOutboundDir(nextDefaultOut)
    }
  }

  const handleTestConnection = async () => {
    setTestingConn(true)
    setTestResult(null)
    try {
      const res = await testGalaxusConnectionAction({
        host,
        port: Number(port) || 22,
        username,
        password: password || undefined,
        sshPrivateKey: sshPrivateKey || undefined,
        sshPassphrase: sshPassphrase || undefined,
        environment,
        productFeedDir,
        ediInboundDir,
        ediOutboundDir,
      })
      setTestResult(res)
    } catch (err: unknown) {
      setTestResult({
        success: false,
        message: `Verbindungstest fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setTestingConn(false)
    }
  }

  const handlePreviewFeeds = async () => {
    setPreviewLoading(true)
    setFeedSyncResult(null)
    try {
      const res = await previewGalaxusFeedsAction()
      if (!res.success || !res.files) {
        setFeedSyncResult({
          success: false,
          message: res.message || 'Vorschau konnte nicht erstellt werden.',
        })
        return
      }
      setPreviewModal({
        open: true,
        itemsCount: res.itemsCount || 0,
        warnings: res.warnings || [],
        files: res.files,
        activeTab: 0,
      })
    } catch (err: unknown) {
      setFeedSyncResult({
        success: false,
        message: `Vorschau fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setPreviewLoading(false)
    }
  }

  const handleSyncFeedsNow = async () => {
    setSyncingFeeds(true)
    setFeedSyncResult(null)
    try {
      const res = await syncGalaxusFeedsNowAction('all')
      setFeedSyncResult(res)
    } catch (err: unknown) {
      setFeedSyncResult({
        success: false,
        message: `Feed-Upload fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setSyncingFeeds(false)
    }
  }

  const handleDownloadCsv = (fileName: string, content: string) => {
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  return (
    <>
      <form action={action} className="space-y-6 max-w-2xl">
        {/* Hidden inputs for controlled toggles */}
        <input type="hidden" name="syncStockPrice" value={syncStockPrice ? 'true' : 'false'} />
        <input type="hidden" name="syncProductData" value={syncProductData ? 'true' : 'false'} />
        <input type="hidden" name="syncOrders" value={syncOrders ? 'true' : 'false'} />
        <input type="hidden" name="autoOrderResponse" value={autoOrderResponse ? 'true' : 'false'} />
        <input type="hidden" name="deleteProcessedEdi" value={deleteProcessedEdi ? 'true' : 'false'} />

        {state?.success && (
          <div className="p-3.5 text-sm text-green-800 bg-green-50 border border-green-200 rounded-xl flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-green-600" />
            <span>{state.message}</span>
          </div>
        )}

        {state?.errors && !state.success && (
          <div className="p-3.5 text-sm text-red-800 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
            <span>Bitte überprüfe deine Eingaben.</span>
          </div>
        )}

        {/* Info Banner */}
        <div className="p-3.5 bg-slate-100 border border-slate-200 rounded-xl text-xs text-slate-700 space-y-1.5">
          <p className="font-semibold text-slate-900 flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            Galaxus SFTP Hinweise (GOP-32383 / Direktanbindung)
          </p>
          <p className="leading-relaxed">
            Host: <code className="font-mono bg-white px-1 py-0.5 rounded border border-slate-200">ftp.digitecgalaxus.ch:22</code> (max. 5 parallele Sessions, moderne SSH-KEX/Cipher).
            Whitelisting-IPs falls nötig: <code className="font-mono">88.198.35.84, 85.10.200.14, 116.203.25.19, 40.68.213.70</code>.
            Falsche Passwörter sperren die IP für 3 Stunden – Zugangsdaten werden AES-256-GCM verschlüsselt gespeichert.
          </p>
        </div>

        {/* Environment & Partner Identifiers */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="space-y-1">
            <label htmlFor="galaxus-env" className="block text-sm font-semibold text-slate-700">
              Umgebung
            </label>
            <select
              id="galaxus-env"
              name="environment"
              value={environment}
              onChange={(e) => handleEnvironmentChange(e.target.value === 'production' ? 'production' : 'sandbox')}
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm"
            >
              <option value="sandbox">Test (PIT / Sandbox)</option>
              <option value="production">Live (Produktion)</option>
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="galaxus-provider-name" className="block text-sm font-semibold text-slate-700">
              ProviderName (Feeds)
            </label>
            <input
              id="galaxus-provider-name"
              name="providerName"
              type="text"
              required
              value={providerName}
              onChange={(e) => setProviderName(e.target.value)}
              placeholder="z.B. GuggenMountain"
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm"
            />
            {state?.errors?.providerName && (
              <p className="mt-1 text-xs text-red-600">{state.errors.providerName[0]}</p>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="galaxus-supplier-id" className="block text-sm font-semibold text-slate-700">
              SupplierId (EDI)
            </label>
            <input
              id="galaxus-supplier-id"
              name="supplierId"
              type="text"
              required
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
              placeholder="z.B. 1928008"
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm font-mono"
            />
            {state?.errors?.supplierId && (
              <p className="mt-1 text-xs text-red-600">{state.errors.supplierId[0]}</p>
            )}
          </div>
        </div>

        {/* SFTP Host / Port / Username / Password */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-2 space-y-1">
            <label htmlFor="galaxus-host" className="block text-sm font-semibold text-slate-700">
              SFTP Host
            </label>
            <input
              id="galaxus-host"
              name="host"
              type="text"
              required
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="ftp.digitecgalaxus.ch"
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm font-mono"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="galaxus-port" className="block text-sm font-semibold text-slate-700">
              Port
            </label>
            <input
              id="galaxus-port"
              name="port"
              type="number"
              required
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(e.target.value)}
              placeholder="22"
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm font-mono"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="galaxus-username" className="block text-sm font-semibold text-slate-700">
              SFTP Benutzername
            </label>
            <input
              id="galaxus-username"
              name="username"
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Galaxus SFTP Benutzername"
              autoComplete="off"
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm"
            />
            {state?.errors?.username && (
              <p className="mt-1 text-xs text-red-600">{state.errors.username[0]}</p>
            )}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label htmlFor="galaxus-password" className="block text-sm font-semibold text-slate-700">
                SFTP Passwort
              </label>
              {hasPassword && (
                <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                  Verschlüsselt gespeichert
                </span>
              )}
            </div>
            <input
              id="galaxus-password"
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={hasPassword ? '•••••••• (leer lassen zum Beibehalten)' : 'Galaxus SFTP Passwort'}
              autoComplete="new-password"
              className="block w-full px-3.5 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 text-sm"
            />
            {state?.errors?.password && (
              <p className="mt-1 text-xs text-red-600">{state.errors.password[0]}</p>
            )}
          </div>
        </div>

        {/* Optional SSH Key */}
        <div className="border border-slate-200 rounded-xl bg-white p-4 space-y-3">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowSshKey((v) => !v)}
              className="flex items-center gap-2 text-sm font-semibold text-slate-700 hover:text-slate-900"
            >
              <KeyRound className="w-4 h-4 text-slate-500" />
              <span>SSH Private Key Authentifizierung (optional)</span>
            </button>
            {hasSshKey && (
              <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                Key verschlüsselt gespeichert
              </span>
            )}
          </div>

          {showSshKey && (
            <div className="space-y-3 pt-1">
              <div className="space-y-1">
                <label htmlFor="galaxus-ssh-key" className="block text-xs font-semibold text-slate-700">
                  Private Key (OpenSSH / PEM)
                </label>
                <textarea
                  id="galaxus-ssh-key"
                  name="sshPrivateKey"
                  rows={3}
                  value={sshPrivateKey}
                  onChange={(e) => setSshPrivateKey(e.target.value)}
                  placeholder={
                    hasSshKey
                      ? 'Leer lassen, um gespeicherten Key beizubehalten'
                      : '-----BEGIN OPENSSH PRIVATE KEY-----'
                  }
                  className="block w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="galaxus-ssh-passphrase" className="block text-xs font-semibold text-slate-700">
                  Key Passphrase (falls geschützt)
                </label>
                <input
                  id="galaxus-ssh-passphrase"
                  name="sshPassphrase"
                  type="password"
                  value={sshPassphrase}
                  onChange={(e) => setSshPassphrase(e.target.value)}
                  placeholder="Optional"
                  className="block w-full px-3 py-2 border border-gray-300 rounded-lg text-xs text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
            </div>
          )}
        </div>

        {/* SFTP Directory Paths */}
        <div className="border border-slate-200 rounded-xl bg-white p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <FolderOpen className="w-4 h-4 text-slate-500" />
            <span>Konfigurierbare SFTP-Verzeichnisse</span>
          </div>
          <div className="grid grid-cols-1 gap-3">
            <div className="space-y-1">
              <label htmlFor="galaxus-feed-dir" className="block text-xs font-semibold text-slate-700">
                Produkt- & Angebots-Feeds Ordner (CSV)
              </label>
              <input
                id="galaxus-feed-dir"
                name="productFeedDir"
                type="text"
                required
                value={productFeedDir}
                onChange={(e) => setProductFeedDir(e.target.value)}
                placeholder="/ProductData"
                className="block w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="galaxus-edi-in" className="block text-xs font-semibold text-slate-700">
                  EDI Eingang (dg2partner)
                </label>
                <input
                  id="galaxus-edi-in"
                  name="ediInboundDir"
                  type="text"
                  required
                  value={ediInboundDir}
                  onChange={(e) => setEdiInboundDir(e.target.value)}
                  placeholder="/OrderData_EU/Test/dg2partner"
                  className="block w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="galaxus-edi-out" className="block text-xs font-semibold text-slate-700">
                  EDI Ausgang (partner2dg)
                </label>
                <input
                  id="galaxus-edi-out"
                  name="ediOutboundDir"
                  type="text"
                  required
                  value={ediOutboundDir}
                  onChange={(e) => setEdiOutboundDir(e.target.value)}
                  placeholder="/OrderData_EU/Test/partner2dg"
                  className="block w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono text-slate-900 placeholder:text-slate-500 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Currency, VAT & Defaults */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <div className="space-y-1">
            <label htmlFor="galaxus-currency" className="block text-sm font-semibold text-slate-700">
              Währung
            </label>
            <select
              id="galaxus-currency"
              name="currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value === 'CHF' ? 'CHF' : 'EUR')}
              className="block w-full px-3 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 bg-white text-sm"
            >
              <option value="EUR">EUR</option>
              <option value="CHF">CHF</option>
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="galaxus-vat" className="block text-sm font-semibold text-slate-700">
              MwSt. (%)
            </label>
            <input
              id="galaxus-vat"
              name="vatRate"
              type="number"
              step="0.1"
              min={0}
              max={50}
              value={vatRate}
              onChange={(e) => setVatRate(e.target.value)}
              placeholder="19"
              className="block w-full px-3 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white text-sm"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="galaxus-restock" className="block text-sm font-semibold text-slate-700">
              Restock (Tage)
            </label>
            <input
              id="galaxus-restock"
              name="defaultRestockTimeDays"
              type="number"
              min={0}
              max={150}
              defaultValue={initialConfig.defaultRestockTimeDays ?? ''}
              placeholder="Optional"
              className="block w-full px-3 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white text-sm"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="galaxus-weee" className="block text-sm font-semibold text-slate-700">
              WEEE-Nr.
            </label>
            <input
              id="galaxus-weee"
              name="weeeNumber"
              type="text"
              defaultValue={initialConfig.weeeNumber ?? ''}
              placeholder="Optional"
              className="block w-full px-3 py-2.5 border border-gray-300 rounded-xl shadow-sm text-slate-900 placeholder:text-slate-500 bg-white text-sm font-mono"
            />
          </div>
        </div>

        {/* Sync Toggles */}
        <div className="border border-slate-200 rounded-xl bg-white p-4 space-y-3">
          <p className="text-sm font-semibold text-slate-800">Aktive Synchronisationen</p>
          <div className="grid grid-cols-1 gap-2.5 text-sm">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-700">
                <strong className="text-slate-900">Bestand &amp; Preise (Stage 1)</strong> – StockPricingData alle 30 Min.
              </span>
              <input
                type="checkbox"
                checked={syncStockPrice}
                onChange={(e) => setSyncStockPrice(e.target.checked)}
                className="w-4 h-4 accent-blue-600 rounded"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-700">
                <strong className="text-slate-900">Produktdaten (Stage 2)</strong> – ProductData, MediaData, SpecificationData (12h)
              </span>
              <input
                type="checkbox"
                checked={syncProductData}
                onChange={(e) => setSyncProductData(e.target.checked)}
                className="w-4 h-4 accent-blue-600 rounded"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-700">
                <strong className="text-slate-900">Bestellungen &amp; EDI</strong> – ORDP, ORDR, DELR, EOLN, CANP/CANR, RETP/SURN
              </span>
              <input
                type="checkbox"
                checked={syncOrders}
                onChange={(e) => setSyncOrders(e.target.checked)}
                className="w-4 h-4 accent-blue-600 rounded"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-700">
                Automatische Auftragsbestätigung (<code className="font-mono text-xs">ORDR</code>) bei Bestellimport senden
              </span>
              <input
                type="checkbox"
                checked={autoOrderResponse}
                onChange={(e) => setAutoOrderResponse(e.target.checked)}
                className="w-4 h-4 accent-blue-600 rounded"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-700">
                Eingehende EDI-Dateien nach erfolgreichem Import vom SFTP löschen
              </span>
              <input
                type="checkbox"
                checked={deleteProcessedEdi}
                onChange={(e) => setDeleteProcessedEdi(e.target.checked)}
                className="w-4 h-4 accent-blue-600 rounded"
              />
            </label>
          </div>
        </div>

        {/* Test & Sync Feedback */}
        {testResult && (
          <div
            className={`p-3.5 text-sm rounded-xl border space-y-2 ${
              testResult.success
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            <div className="flex items-start gap-2">
              {testResult.success ? (
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600" />
              ) : (
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              )}
              <span>{testResult.message}</span>
            </div>
            {testResult.directories && testResult.directories.length > 0 && (
              <div className="grid grid-cols-1 gap-1.5 pt-1 text-xs">
                {testResult.directories.map((d) => (
                  <div
                    key={d.path}
                    className="flex items-center justify-between bg-white/80 px-2.5 py-1.5 rounded-lg border border-slate-200"
                  >
                    <span className="font-mono text-slate-800">{d.path}</span>
                    <span className={d.exists ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                      {d.exists
                        ? `Erreichbar${d.fileCount !== undefined ? ` (${d.fileCount} Dateien)` : ''}`
                        : 'Nicht gefunden'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {feedSyncResult && (
          <div
            className={`p-3.5 text-sm rounded-xl border space-y-1.5 ${
              feedSyncResult.success
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            <div className="flex items-start gap-2">
              {feedSyncResult.success ? (
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600" />
              ) : (
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              )}
              <span>{feedSyncResult.message}</span>
            </div>
            {feedSyncResult.warnings && feedSyncResult.warnings.length > 0 && (
              <ul className="list-disc list-inside text-xs text-amber-800 pl-6">
                {feedSyncResult.warnings.slice(0, 5).map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Action Buttons */}
        <div className="pt-2 flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={pending}
            className="px-5 py-2.5 border border-transparent rounded-xl shadow-md text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 transition-all active:scale-95 disabled:opacity-50"
          >
            {pending ? 'Wird gespeichert...' : 'Zugangsdaten speichern'}
          </button>

          <button
            type="button"
            onClick={handleTestConnection}
            disabled={testingConn}
            className="inline-flex items-center gap-2 px-4 py-2.5 border border-slate-300 rounded-xl shadow-sm text-sm font-semibold text-slate-800 bg-white hover:bg-slate-50 transition-all disabled:opacity-50"
          >
            {testingConn ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plug className="w-4 h-4" />}
            <span>Verbindung testen</span>
          </button>

          {isConnected && (
            <>
              <button
                type="button"
                onClick={handlePreviewFeeds}
                disabled={previewLoading}
                className="inline-flex items-center gap-2 px-4 py-2.5 border border-slate-300 rounded-xl shadow-sm text-sm font-semibold text-slate-800 bg-white hover:bg-slate-50 transition-all disabled:opacity-50"
              >
                {previewLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Eye className="w-4 h-4" />}
                <span>CSV-Feeds Vorschau</span>
              </button>

              <button
                type="button"
                onClick={handleSyncFeedsNow}
                disabled={syncingFeeds}
                className="inline-flex items-center gap-2 px-4 py-2.5 border border-emerald-300 rounded-xl shadow-sm text-sm font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 transition-all disabled:opacity-50"
              >
                {syncingFeeds ? <Loader2 className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />}
                <span>Feeds jetzt hochladen</span>
              </button>

              <DisconnectButton type="galaxus" />
            </>
          )}
        </div>
      </form>

      {/* Custom CSV Preview Modal (no native dialogs) */}
      {previewModal?.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div>
                <h3 className="text-lg font-bold text-slate-900">
                  Galaxus CSV-Feeds Vorschau ({previewModal.itemsCount} aktive Artikel)
                </h3>
                <p className="text-xs text-slate-500">
                  Semikolon-separiert (UTF-8), mit konfigurierten Kanal-Preisregeln und B-Ware-Trennung
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-200 hover:text-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {previewModal.warnings.length > 0 && (
              <div className="px-6 py-3 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 space-y-1 max-h-28 overflow-y-auto">
                <p className="font-bold">Hinweise ({previewModal.warnings.length}):</p>
                {previewModal.warnings.map((w, idx) => (
                  <p key={idx}>• {w}</p>
                ))}
              </div>
            )}

            <div className="px-6 pt-3 border-b border-slate-200 flex flex-wrap gap-2 bg-white">
              {previewModal.files.map((file, idx) => (
                <button
                  key={file.fileName}
                  type="button"
                  onClick={() => setPreviewModal({ ...previewModal, activeTab: idx })}
                  className={`px-3 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors ${
                    previewModal.activeTab === idx
                      ? 'border-blue-600 text-blue-700 bg-blue-50/50'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {file.fileName} ({file.rowCount})
                </button>
              ))}
            </div>

            <div className="p-6 flex-1 overflow-auto bg-slate-950 text-slate-100 font-mono text-xs whitespace-pre">
              {previewModal.files[previewModal.activeTab]?.content || 'Keine Zeilen vorhanden.'}
            </div>

            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex justify-between items-center">
              <button
                type="button"
                onClick={() => {
                  const active = previewModal.files[previewModal.activeTab]
                  if (active) handleDownloadCsv(active.fileName, active.content)
                }}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white text-xs font-bold rounded-xl hover:bg-blue-700 transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>Aktuelle CSV herunterladen</span>
              </button>
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
                className="px-4 py-2 bg-white border border-slate-300 text-slate-700 text-xs font-semibold rounded-xl hover:bg-slate-100 transition-colors"
              >
                Schließen
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
