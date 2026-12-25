import { requireAuth } from '@/lib/session'

import { db } from '@/db/client'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { companies } from '@/db/schema/companies'
import { eq } from 'drizzle-orm'
import { OttoIntegrationForm } from './otto-form'
import { HermesIntegrationForm } from './hermes-form'
import { DpdIntegrationForm } from './dpd-form'
import { MiraklIntegrationForm } from './mirakl-form'
import { AmazonIntegrationForm } from './amazon-form'
import { DhlIntegrationForm } from './dhl-form'
import { ShopifyIntegrationForm } from './shopify-form'
import { AboutYouIntegrationForm } from './aboutyou-form'
import { KauflandIntegrationForm } from './kaufland-form'
import { EbayIntegrationForm } from './ebay-form'
import { WooCommerceIntegrationForm } from './woocommerce-form'
import { ShopwareIntegrationForm } from './shopware-form'
import { EtsyIntegrationForm } from './etsy-form'
import { GalaxusIntegrationForm } from './galaxus-form'
import { LoomIntegrationForm, type LoomIntegrationItem } from './loom-form'
import { SyncSettingsForm } from './sync-settings-form'
import { getDefaultGalaxusEdiDirs } from '@/lib/galaxus-config'
import { formatLoomDisplayName, resolveLoomConfigFromIntegration } from '@/lib/loom-config'
import type { DhlConfig } from './dhl-form'
import { CollapsibleSection } from '@/components/collapsible-section'

export default async function IntegrationsPage(props: { 
  searchParams: Promise<{ [key: string]: string | string[] | undefined }> 
}) {
  const searchParams = await props.searchParams
  const rawStatus = searchParams?.status
  const status = typeof rawStatus === 'string' ? rawStatus : Array.isArray(rawStatus) ? rawStatus[0] : undefined
  const auth = await requireAuth()

  const [
    [company],
    integrations
  ] = await Promise.all([
    db
      .select({
        fetchOrdersDaily: companies.fetchOrdersDaily,
        fetchOrdersScheduleMode: companies.fetchOrdersScheduleMode,
        fetchOrdersInterval: companies.fetchOrdersInterval,
        fetchOrdersBusinessHoursStart: companies.fetchOrdersBusinessHoursStart,
        fetchOrdersBusinessHoursEnd: companies.fetchOrdersBusinessHoursEnd,
        fetchOrdersTime: companies.fetchOrdersTime,
        fetchOrdersTimes: companies.fetchOrdersTimes,
        fetchOrdersMarketplaces: companies.fetchOrdersMarketplaces,
        syncNotificationEmail: companies.syncNotificationEmail,
      })
      .from(companies)
      .where(eq(companies.id, auth.activeCompanyId))
      .limit(1),
    db
      .select()
      .from(marketplaceIntegrations)
      .where(eq(marketplaceIntegrations.companyId, auth.activeCompanyId))
  ])

  const activeMarketplaces = integrations
    .filter((i) => i.isActive && i.type !== 'dhl' && i.type !== 'hermes' && i.type !== 'dpd')
    .map((i) => {
      let label: string = i.type
      if (i.type === 'otto') label = 'Otto.de'
      else if (i.type === 'etsy') label = 'Etsy'
      else if (i.type === 'amazon') label = 'Amazon EU'
      else if (i.type === 'shopify') {
        const shopName = (i.metadata as any)?.shop?.name || i.environment
        label = shopName ? `Shopify (${shopName})` : 'Shopify'
      }
      else if (i.type === 'aboutyou') label = 'About You'
      else if (i.type === 'kaufland') label = 'Kaufland'
      else if (i.type === 'ebay') label = 'eBay'
      else if (i.type === 'woocommerce') label = 'WooCommerce'
      else if (i.type === 'shopware') label = 'Shopware 6'
      else if (i.type === 'galaxus') label = 'Galaxus (DE)'
      else if (i.type === 'loom') label = formatLoomDisplayName(i)
      else if (i.type === 'mirakl_decathlon') label = 'Decathlon DE (Mirakl)'
      else if (i.type === 'mirakl_custom') {
        label = (i.metadata as any)?.customName || 'Anderer Mirakl Marktplatz'
      }
      return {
        value: i.id,
        label,
      }
    })

  const activeMarketplacesList = integrations
    .filter((i) => i.isActive && i.type !== 'dhl' && i.type !== 'hermes' && i.type !== 'dpd')
    .map((i) => {
      const key = i.type === 'mirakl_custom'
        ? ((i.metadata as any)?.customName || '').toLowerCase()
        : i.type === 'shopify'
        ? `shopify_${i.id}`
        : i.type === 'loom'
        ? `loom_${i.id}`
        : i.type

      let label: string = i.type
      if (i.type === 'otto') label = 'Otto.de'
      else if (i.type === 'etsy') label = 'Etsy'
      else if (i.type === 'amazon') label = 'Amazon EU'
      else if (i.type === 'shopify') {
        const shopName = (i.metadata as any)?.shop?.name || i.environment
        label = shopName ? `Shopify (${shopName})` : 'Shopify'
      }
      else if (i.type === 'aboutyou') label = 'About You'
      else if (i.type === 'kaufland') label = 'Kaufland'
      else if (i.type === 'ebay') label = 'eBay'
      else if (i.type === 'woocommerce') label = 'WooCommerce'
      else if (i.type === 'shopware') label = 'Shopware 6'
      else if (i.type === 'galaxus') label = 'Galaxus (DE)'
      else if (i.type === 'loom') label = formatLoomDisplayName(i)
      else if (i.type === 'mirakl_decathlon') label = 'Decathlon DE (Mirakl)'
      else if (i.type === 'mirakl_custom') {
        label = (i.metadata as any)?.customName || 'Anderer Mirakl Marktplatz'
      }

      return {
        key,
        label,
        type: i.type,
      }
    })

  const ottoIntegration = integrations.find((i: any) => i.type === 'otto' && i.isActive)
  const galaxusIntegration = integrations.find((i: any) => i.type === 'galaxus' && i.isActive)
  const galaxusMeta = ((galaxusIntegration?.metadata as any)?.galaxus || {}) as Record<string, any>
  const galaxusEnv: 'sandbox' | 'production' = galaxusIntegration?.environment === 'production' ? 'production' : 'sandbox'
  const galaxusDefaultDirs = getDefaultGalaxusEdiDirs(galaxusEnv)
  const customMiraklIntegrations = integrations.filter((i: any) => i.type === 'mirakl_custom' && i.isActive)
  const loomIntegrations: LoomIntegrationItem[] = integrations
    .filter((i: any) => i.type === 'loom' && i.isActive)
    .map((i: any) => {
      const cfg = resolveLoomConfigFromIntegration(i)
      return {
        id: i.id,
        sellerId: i.sellerId,
        environment: i.environment,
        hasApiKey: Boolean(i.apiKey),
        isActive: i.isActive,
        shopCode: cfg.shopCode,
        shopLabel: cfg.shopLabel,
        baseUrl: cfg.baseUrl,
        currency: cfg.currency,
        syncStock: cfg.syncStock,
        syncPrice: cfg.syncPrice,
        syncOrders: cfg.syncOrders,
        autoAcceptOrders: cfg.autoAcceptOrders,
        lastOrderPollAt: cfg.lastOrderPollAt,
        lastConnectionTestAt: cfg.lastConnectionTestAt,
        lastConnectionTestOk: cfg.lastConnectionTestOk,
        lastConnectionTestMessage: cfg.lastConnectionTestMessage,
      }
    })

  return (
    <div className="max-w-4xl">
      <header className="mb-8">
        <h2 className="text-3xl font-bold text-gray-900">Verbindungen & Integrationen</h2>
        <p className="text-gray-500 mt-2">Verbinde theomnistack mit deinen Verkaufskanälen und Versanddienstleistern, um Prozesse zu automatisieren.</p>
      </header>


      {status === 'hermes_success' && (
        <div className="mb-8 bg-green-50 border border-green-200 p-4 rounded-lg flex items-center text-green-700 animate-in fade-in slide-in-from-top-4 duration-500">
          <svg className="w-5 h-5 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
          </svg>
          <span className="font-medium">Hermes wurde erfolgreich verbunden!</span>
        </div>
      )}

      {status === 'hermes_error' && (
        <div className="mb-8 bg-red-50 border border-red-200 p-4 rounded-lg flex items-center text-red-700 animate-in fade-in slide-in-from-top-4 duration-500">
          <svg className="w-5 h-5 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
          </svg>
          <span className="font-medium">Fehler bei der Hermes-Anbindung. Bitte versuche es erneut.</span>
        </div>
      )}

      {status === 'otto_success' && (
        <div className="mb-8 bg-green-50 border border-green-200 p-4 rounded-lg flex items-center text-green-700 animate-in fade-in slide-in-from-top-4 duration-500">
          <svg className="w-5 h-5 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
          </svg>
          <span className="font-medium">Otto.de Partner Connect wurde erfolgreich über OAuth2 verbunden!</span>
        </div>
      )}

      {status === 'otto_error' && (
        <div className="mb-8 bg-red-50 border border-red-200 p-4 rounded-lg flex items-center text-red-700 animate-in fade-in slide-in-from-top-4 duration-500">
          <svg className="w-5 h-5 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
          </svg>
          <span className="font-medium">Fehler bei der Otto.de-Anbindung über OAuth2. Bitte versuche es erneut.</span>
        </div>
      )}

      {status === 'etsy_success' && (
        <div className="mb-8 bg-green-50 border border-green-200 p-4 rounded-lg flex items-center text-green-700 animate-in fade-in slide-in-from-top-4 duration-500">
          <svg className="w-5 h-5 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
          </svg>
          <span className="font-medium">Etsy wurde erfolgreich über OAuth2 verbunden!</span>
        </div>
      )}

      {status?.startsWith('etsy_error') && (
        <div className="mb-8 bg-red-50 border border-red-200 p-4 rounded-lg flex items-center text-red-700 animate-in fade-in slide-in-from-top-4 duration-500">
          <svg className="w-5 h-5 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
          </svg>
          <span className="font-medium">Fehler bei der Etsy-Anbindung: {status === 'etsy_error_missing_creds' ? 'Zugangsdaten fehlen.' : 'Autorisierung fehlgeschlagen.'}</span>
        </div>
      )}

      <div className="space-y-12">
        {/* SECTION: AUTOMATION / SCHEDULE */}
        <CollapsibleSection
          title="Automatischer Bestellabruf"
          icon={<svg className="w-5 h-5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>}
          defaultOpen={false}
          badge={company?.fetchOrdersDaily ? (
            <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
              <span className="w-2 h-2 bg-green-500 rounded-full"></span>
              Aktiv
            </span>
          ) : (
            <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
              Inaktiv
            </span>
          )}
        >
          <div className="p-6 bg-gray-50">
            {company ? (
              <SyncSettingsForm company={company} activeMarketplaces={activeMarketplaces} />
            ) : (
              <p className="text-sm text-gray-500">Unternehmensdaten konnten nicht geladen werden.</p>
            )}
          </div>
        </CollapsibleSection>

        {/* SECTION: MARKETPLACES */}
        <div>
          <h3 className="text-xl font-bold text-gray-900 mb-6 flex items-center gap-2">
            <svg className="w-5 h-5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" /></svg>
            Marktplätze & Shopsysteme
          </h3>
          <div className="space-y-8">
            {/* Otto.de Card */}
            <CollapsibleSection
              title="Otto.de Partner Connect"
              subtitle="API Anbindung für Bestellimport & Rechnungs-Upload"
              icon={
                <div className="w-10 h-10 bg-red-50 border border-red-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-red-600 font-black text-xs tracking-tighter">OTTO</span>
                </div>
              }
              badge={ottoIntegration?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <OttoIntegrationForm 
                  companyId={auth.activeCompanyId}
                  initialEnvironment={ottoIntegration?.environment || 'production'}
                  initialReturnAddressCarrierId={(ottoIntegration?.metadata as any)?.returnAddressCarrierId || ''}
                  isConnected={!!ottoIntegration?.clientId}
                />
              </div>
            </CollapsibleSection>

            {/* Etsy Card */}
            <CollapsibleSection
              title="Etsy"
              subtitle="API Anbindung für Bestellimport & Bestandsabgleich"
              icon={
                <div className="w-10 h-10 bg-orange-50 border border-orange-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-[#F16521] font-black text-xs tracking-tighter">Etsy</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'etsy' && i.isActive)?.accessToken ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <EtsyIntegrationForm 
                  companyId={auth.activeCompanyId}
                  initialClientId={integrations.find((i: any) => i.type === 'etsy' && i.isActive)?.clientId || ''}
                  initialClientSecret={integrations.find((i: any) => i.type === 'etsy' && i.isActive)?.clientSecret || ''}
                  isConnected={!!integrations.find((i: any) => i.type === 'etsy' && i.isActive)?.accessToken}
                />
              </div>
            </CollapsibleSection>

            {/* Amazon Card */}
            <CollapsibleSection
              title="Amazon EU"
              subtitle="SP-API Anbindung für Bestellimport & Bestandsabgleich"
              icon={
                <div className="w-10 h-10 bg-slate-900 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-[#FF9900] font-black text-[10px] tracking-tighter">amazon</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'amazon' && i.isActive)?.refreshToken ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <AmazonIntegrationForm 
                  initialSellerId={integrations.find((i: any) => i.type === 'amazon' && i.isActive)?.sellerId || ''}
                  companyId={auth.activeCompanyId}
                  initialImportFba={(integrations.find((i: any) => i.type === 'amazon' && i.isActive)?.metadata as any)?.importFba || false}
                />
              </div>
            </CollapsibleSection>

            {/* Shopify Card */}
            <CollapsibleSection
              title="Shopify"
              subtitle="API Anbindung via Admin API für Bestellimport"
              icon={
                <div className="w-10 h-10 bg-green-100 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-green-800 font-black text-xs tracking-tighter">Shopify</span>
                </div>
              }
              badge={integrations.filter((i: any) => i.type === 'shopify' && i.isActive && i.accessToken).length > 0 ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  {integrations.filter((i: any) => i.type === 'shopify' && i.isActive && i.accessToken).length > 1
                    ? `Verbunden (${integrations.filter((i: any) => i.type === 'shopify' && i.isActive && i.accessToken).length} Shops)`
                    : 'Verbunden'}
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <ShopifyIntegrationForm
                  initialIntegrations={integrations.filter((i: any) => i.type === 'shopify' && i.isActive && i.accessToken)}
                />
              </div>
            </CollapsibleSection>

            {/* About You Card */}
            <CollapsibleSection
              title="About You"
              subtitle="API Anbindung für Bestellimport & Versandbestätigung"
              icon={
                <div className="w-10 h-10 bg-black rounded-lg flex flex-col items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-white font-black text-[9px] uppercase tracking-tighter leading-none">About</span>
                  <span className="text-white font-black text-[9px] uppercase tracking-tighter leading-none mt-0.5">You</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'aboutyou' && i.isActive)?.apiKey ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <AboutYouIntegrationForm 
                  initialApiKey={integrations.find((i: any) => i.type === 'aboutyou' && i.isActive)?.apiKey || ''}
                  initialEnvironment={integrations.find((i: any) => i.type === 'aboutyou' && i.isActive)?.environment || 'production'}
                />
              </div>
            </CollapsibleSection>

            {/* Kaufland Card */}
            <CollapsibleSection
              title="Kaufland"
              subtitle="API Anbindung für Bestellimport & Bestandsabgleich"
              icon={
                <div className="w-10 h-10 bg-red-50 border border-red-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-red-600 font-black text-[9px] tracking-tighter">Kaufland</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'kaufland' && i.isActive)?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <KauflandIntegrationForm 
                  initialClientId={integrations.find((i: any) => i.type === 'kaufland' && i.isActive)?.clientId || ''}
                  initialEnvironment={integrations.find((i: any) => i.type === 'kaufland' && i.isActive)?.environment || 'production'}
                />
              </div>
            </CollapsibleSection>

            {/* eBay Card */}
            <CollapsibleSection
              title="eBay"
              subtitle="API Anbindung für Bestellimport & Bestandsabgleich"
              icon={
                <div className="w-10 h-10 bg-gray-50 border border-gray-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="font-bold text-xs tracking-tight">
                    <span className="text-[#e53238]">e</span>
                    <span className="text-[#0064d2]">b</span>
                    <span className="text-[#f5af02]">a</span>
                    <span className="text-[#86b817]">y</span>
                  </span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'ebay' && i.isActive)?.refreshToken ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <EbayIntegrationForm 
                  companyId={auth.activeCompanyId}
                  isConnected={!!integrations.find((i: any) => i.type === 'ebay' && i.isActive)?.refreshToken}
                />
              </div>
            </CollapsibleSection>

            <CollapsibleSection
              title="Decathlon DE (Mirakl)"
              subtitle="API Anbindung für Decathlon DE Bestellungen"
              icon={
                <div className="w-10 h-10 bg-sky-50 border border-sky-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-[#0082C3] font-black text-[8px] tracking-tighter">DECATHLON</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <MiraklIntegrationForm 
                  key={`mirakl_decathlon_${integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.updatedAt?.getTime() || 'new'}`}
                  type="mirakl_decathlon"
                  initialClientId={integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.clientId || ''}
                  initialClientSecret={integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.clientSecret || ''} 
                  initialEnvironment={integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.environment || ''}
                  initialApiKey={integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.apiKey || ''}
                  initialShopId={(integrations.find((i: any) => i.type === 'mirakl_decathlon' && i.isActive)?.metadata as any)?.shopId || ''}
                />
              </div>
            </CollapsibleSection>

            {/* Existing Custom Mirakl Integrations */}
            {customMiraklIntegrations.map((integration: any) => (
              <CollapsibleSection 
                key={integration.id} 
                className="bg-white rounded-xl shadow-sm border border-blue-200 overflow-hidden"
                headerClassName="p-6 flex items-center justify-between cursor-pointer hover:bg-blue-50/20 bg-blue-50/50 transition-colors select-none"
                title={`${(integration.metadata as any)?.customName || 'Unbenannter Marktplatz'} (Mirakl)`}
                subtitle="Eigene API Anbindung"
                icon={
                  <div className="w-10 h-10 bg-indigo-50 border border-indigo-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                    <span className="text-indigo-700 font-black text-xs tracking-tighter">Mirakl</span>
                  </div>
                }
                badge={
                  <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                    <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                    Verbunden
                  </span>
                }
              >
                <div className="p-6 bg-gray-50">
                  <MiraklIntegrationForm 
                    id={integration.id}
                    type="mirakl_custom"
                    initialCustomName={(integration.metadata as any)?.customName || ''}
                    initialClientId={integration.clientId || ''}
                    initialClientSecret={integration.clientSecret || ''} 
                    initialEnvironment={integration.environment || ''}
                    initialApiKey={integration.apiKey || ''}
                    initialShopId={(integration.metadata as any)?.shopId || ''}
                  />
                </div>
              </CollapsibleSection>
            ))}

            {/* Add New Custom Mirakl Integration */}
            <CollapsibleSection
              className="bg-white rounded-xl shadow-sm border border-dashed border-gray-300 overflow-hidden hover:border-blue-400 transition-colors"
              title="Weiteren Mirakl Marktplatz hinzufügen"
              subtitle="Limango, Worten, B&Q und viele mehr anbinden"
              icon={
                <div className="w-10 h-10 bg-blue-100 text-blue-600 rounded-full flex items-center justify-center font-bold text-xl">
                  +
                </div>
              }
            >
              <div className="p-6 bg-gray-50">
                <MiraklIntegrationForm 
                  type="mirakl_custom"
                  initialClientId=""
                  initialClientSecret="" 
                  initialEnvironment=""
                  initialApiKey=""
                />
              </div>
            </CollapsibleSection>

            {/* WooCommerce Card */}
            <CollapsibleSection
              title="WooCommerce"
              subtitle="REST API v3 Anbindung für Bestellimport & Versandbestätigung"
              icon={
                <div className="w-10 h-10 bg-purple-50 border border-purple-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-[#96588a] font-black text-[8px] tracking-tighter">WooCommerce</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'woocommerce' && i.isActive)?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <WooCommerceIntegrationForm
                  initialEnvironment={integrations.find((i: any) => i.type === 'woocommerce' && i.isActive)?.environment || ''}
                  initialClientId={integrations.find((i: any) => i.type === 'woocommerce' && i.isActive)?.clientId || ''}
                />
              </div>
            </CollapsibleSection>

            {/* Shopware 6 Card */}
            <CollapsibleSection
              title="Shopware 6"
              subtitle="Admin API Anbindung für Bestellimport & Versandbestätigung"
              icon={
                <div className="w-10 h-10 bg-blue-50 border border-blue-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-[#189EFF] font-black text-[8px] tracking-tighter">Shopware</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'shopware' && i.isActive)?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <ShopwareIntegrationForm
                  initialEnvironment={integrations.find((i: any) => i.type === 'shopware' && i.isActive)?.environment || ''}
                  initialClientId={integrations.find((i: any) => i.type === 'shopware' && i.isActive)?.clientId || ''}
                />
              </div>
            </CollapsibleSection>

            {/* Galaxus (DE) Card */}
            <CollapsibleSection
              title="Galaxus (DE)"
              subtitle="SFTP Direktanbindung für Produkt-Feeds (CSV) & EDI-Aufträge (OpenTRANS XML)"
              icon={
                <div className="w-10 h-10 bg-slate-900 border border-slate-700 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-white font-black text-[9px] tracking-tight">galaxus</span>
                </div>
              }
              badge={galaxusIntegration?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden ({galaxusEnv === 'production' ? 'Live' : 'Test'})
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <GalaxusIntegrationForm
                  isConnected={Boolean(galaxusIntegration?.clientId)}
                  hasPassword={Boolean(galaxusIntegration?.clientSecret)}
                  hasSshKey={Boolean(galaxusMeta.encryptedPrivateKey)}
                  initialConfig={{
                    host: galaxusMeta.host || 'ftp.digitecgalaxus.ch',
                    port: Number(galaxusMeta.port) || 22,
                    username: galaxusIntegration?.clientId || '',
                    providerName: galaxusMeta.providerName || '',
                    supplierId: galaxusIntegration?.sellerId || galaxusMeta.supplierId || '',
                    environment: galaxusEnv,
                    productFeedDir: galaxusMeta.productFeedDir || '/ProductData',
                    ediInboundDir: galaxusMeta.ediInboundDir || galaxusDefaultDirs.ediInboundDir,
                    ediOutboundDir: galaxusMeta.ediOutboundDir || galaxusDefaultDirs.ediOutboundDir,
                    currency: galaxusMeta.currency === 'CHF' ? 'CHF' : 'EUR',
                    vatRate: galaxusMeta.vatRate !== undefined ? Number(galaxusMeta.vatRate) : 19,
                    syncStockPrice: galaxusMeta.syncStockPrice !== false,
                    syncProductData: galaxusMeta.syncProductData !== false,
                    syncOrders: galaxusMeta.syncOrders !== false,
                    deleteProcessedEdi: galaxusMeta.deleteProcessedEdi !== false,
                    autoOrderResponse: galaxusMeta.autoOrderResponse !== false,
                    defaultLeadTimeDays: galaxusMeta.defaultLeadTimeDays,
                    defaultRestockTimeDays: galaxusMeta.defaultRestockTimeDays,
                    weeeNumber: galaxusMeta.weeeNumber,
                    lastFeedSync: galaxusMeta.lastFeedSync,
                    lastEdiSync: galaxusMeta.lastEdiSync,
                  }}
                />
              </div>
            </CollapsibleSection>

            {/* Secret Sales (Loom) Card */}
            <CollapsibleSection
              title="Secret Sales (Loom)"
              subtitle="Seller API (DE, NL, SE, TBD, VD) — Produkt-Mapping, Bestand, Preise, Bestellungen & Versand"
              icon={
                <div className="w-10 h-10 bg-teal-900 border border-teal-700 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-white font-black text-[10px] tracking-tight">LOOM</span>
                </div>
              }
              badge={loomIntegrations.length > 0 ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Verbunden ({loomIntegrations.length}/5 Shops)
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht verbunden
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <LoomIntegrationForm initialIntegrations={loomIntegrations} />
              </div>
            </CollapsibleSection>
          </div>
        </div>

        {/* SECTION: SHIPPING PROVIDERS */}
        <div className="pt-8 border-t border-gray-200">
          <h3 className="text-xl font-bold text-gray-900 mb-6 flex items-center gap-2">
            <svg className="w-5 h-5 text-orange-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" /></svg>
            Versanddienstleister
          </h3>
          <div className="space-y-8">
            {/* DHL Card */}
            <CollapsibleSection
              title="DHL Geschäftskunden"
              subtitle="Label-Erstellung & Versandzonen"
              icon={
                <div className="w-10 h-10 bg-yellow-400 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-gray-900 font-black text-sm tracking-tighter">DHL</span>
                </div>
              }
              badge={(integrations.find((i: any) => i.type === 'dhl' && i.isActive)?.metadata as any)?.username ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Konfiguriert
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht konfiguriert
                </span>
              )}
            >
              <div className="p-6 bg-gray-50">
                <DhlIntegrationForm
                  initialConfig={(integrations.find((i: any) => i.type === 'dhl' && i.isActive)?.metadata as DhlConfig) ?? undefined}
                  activeMarketplaces={activeMarketplacesList}
                />
              </div>
            </CollapsibleSection>

            {/* Hermes Card */}
            <CollapsibleSection
              title="Hermes Versand"
              subtitle="Offizielle Anbindung über die Hermes Login-Seite"
              icon={
                <div className="w-10 h-10 bg-blue-50 border border-blue-200 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105">
                  <span className="text-[#005A9C] font-black text-xs tracking-tight">Hermes</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'hermes' && i.isActive)?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Aktiv
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht konfiguriert
                </span>
              )}
            >
              <div className="p-6 bg-gray-50 flex justify-center">
                <HermesIntegrationForm 
                  initialClientId={integrations.find((i: any) => i.type === 'hermes' && i.isActive)?.clientId || ''}
                  initialConfig={(integrations.find((i: any) => i.type === 'hermes' && i.isActive)?.metadata as any) ?? undefined}
                  activeMarketplaces={activeMarketplacesList}
                />
              </div>
            </CollapsibleSection>

            {/* DPD Card */}
            <CollapsibleSection
              title="DPD Versand"
              subtitle="B2B Web Services (LoginService & ShipmentService)"
              icon={
                <div className="w-10 h-10 bg-red-600 rounded-lg flex items-center justify-center flex-shrink-0 transition-transform duration-200 hover:scale-105 shadow-sm">
                  <span className="text-white font-black text-xs tracking-tight">DPD</span>
                </div>
              }
              badge={integrations.find((i: any) => i.type === 'dpd' && i.isActive)?.clientId ? (
                <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full flex items-center gap-1">
                  <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                  Aktiv
                </span>
              ) : (
                <span className="px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
                  Nicht konfiguriert
                </span>
              )}
            >
              <div className="p-6 bg-gray-50 flex justify-center">
                <DpdIntegrationForm
                  initialDelisId={integrations.find((i: any) => i.type === 'dpd' && i.isActive)?.clientId || ''}
                  initialConfig={(integrations.find((i: any) => i.type === 'dpd' && i.isActive)?.metadata as any) ?? undefined}
                  isActive={Boolean(integrations.find((i: any) => i.type === 'dpd' && i.isActive)?.clientId)}
                />
              </div>
            </CollapsibleSection>
          </div>
        </div>
      </div>
    </div>
  )
}
