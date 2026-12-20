import type { Metadata } from 'next'
import Link from 'next/link'
import { ShieldCheck, Lock, Server, FileDown, CheckCircle2, Trash2, Mail, Globe } from 'lucide-react'

export const metadata: Metadata = {
  title: 'Etsy API Data Handling & Security Compliance — TheOmniStack',
  description:
    'Data handling, privacy, and security compliance policy for managing Etsy seller and buyer shipping information within TheOmniStack (F & L Fashion GmbH).',
}

const SCOPES = [
  { scope: 'transactions_r', access: 'Read', purpose: 'Import paid, unshipped Etsy shop receipts and line items for order fulfillment and GoBD-compliant invoicing.' },
  { scope: 'transactions_w', access: 'Write', purpose: 'Upload carrier tracking numbers and carrier names back to Etsy via createReceiptShipment after label creation.' },
  { scope: 'address_r', access: 'Read', purpose: 'Retrieve buyer shipping addresses strictly for generating carrier shipping labels (DHL, Hermes Germany, DPD Germany) and legally required invoice documents.' },
  { scope: 'listings_r', access: 'Read', purpose: 'Match Etsy listing SKUs to the merchant’s internal product catalog for inventory accuracy and customs declarations (HS codes, weight, origin).' },
  { scope: 'shops_r', access: 'Read', purpose: 'Identify and bind the authenticated merchant’s Etsy Shop ID to their isolated tenant workspace.' },
  { scope: 'profile_r', access: 'Read', purpose: 'Resolve the authenticated Etsy user ID during initial OAuth shop discovery.' },
]

export default function EtsyDataHandlingPage() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-4xl mx-auto space-y-8">
        {/* Header Card */}
        <div className="bg-white border border-slate-200 rounded-2xl shadow-sm p-8">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold">
                <ShieldCheck className="w-3.5 h-3.5" />
                Etsy Open API v3 Compliance &amp; Security Policy
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-950">
                Data Handling &amp; Security Practices for Etsy Buyer Shipping Information
              </h1>
              <p className="text-sm text-slate-600">
                Operator: <strong>F &amp; L Fashion GmbH</strong> (TheOmniStack) · Effective: December 2026 · App ID: <code className="bg-slate-100 px-1.5 py-0.5 rounded text-xs font-mono text-slate-800">1505745677391</code>
              </p>
            </div>
            <a
              href="/legal/TheOmniStack_Etsy_Data_Handling_Security_Compliance.pdf"
              download
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold rounded-xl shadow-sm transition-colors flex-shrink-0"
            >
              <FileDown className="w-4 h-4" />
              Download PDF
            </a>
          </div>

          <div className="mt-6 p-4 rounded-xl bg-orange-50/80 border border-orange-200 text-xs text-slate-700 leading-relaxed">
            <strong>Etsy Trademark Notice:</strong> The term &apos;Etsy&apos; is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.
          </div>
        </div>

        {/* 1. Scope & Purpose Limitation */}
        <section className="bg-white border border-slate-200 rounded-2xl shadow-sm p-8 space-y-4">
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
            <h2 className="text-lg font-bold text-slate-950">1. Purpose Limitation &amp; Permitted Use of Buyer PII</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            <strong>TheOmniStack</strong> (<code>https://app.theomnistack.de</code>) is a multi-tenant B2B order management, carrier shipping label, and GoBD-compliant invoicing SaaS platform operated by <strong>F &amp; L Fashion GmbH</strong> (Germany). Etsy buyer Personally Identifiable Information (PII) — specifically recipient name and shipping address fields (<code>first_line</code>, <code>second_line</code>, <code>city</code>, <code>state</code>, <code>zip</code>, <code>country_iso</code>) — is accessed and processed <strong>exclusively</strong> for the following merchant-authorized post-purchase fulfillment purposes:
          </p>
          <ul className="list-disc pl-5 space-y-1.5 text-sm text-slate-700">
            <li><strong>Carrier Shipping Label Generation:</strong> Transmitting the delivery address solely to the shipping carrier explicitly connected by the merchant (DHL Parcel DE API v2, Hermes Germany, or DPD Germany) to generate the shipment label and customs declaration (CN23 / PDDP where applicable).</li>
            <li><strong>Shipping Confirmation &amp; Tracking Sync:</strong> Submitting the generated carrier tracking number and carrier name back to Etsy via <code>POST /v3/application/shops/{'{shop_id}'}/receipts/{'{receipt_id}'}/tracking</code> (<code>createReceiptShipment</code>).</li>
            <li><strong>Legally Mandated Tax Invoicing (GoBD / § 14 UStG):</strong> Generating tax-compliant PDF invoices and delivery notes required under German and EU commercial/tax law.</li>
          </ul>
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800">
            <strong>Strict Prohibition:</strong> TheOmniStack <strong>never</strong> sells, rents, brokers, profiles, uses for marketing/advertising, or shares Etsy buyer or seller data with any unauthorized third party. Buyer data is never used to contact buyers outside Etsy&apos;s permitted fulfillment notifications.
          </div>
        </section>

        {/* 2. OAuth 2.0 PKCE & Least Privilege */}
        <section className="bg-white border border-slate-200 rounded-2xl shadow-sm p-8 space-y-4">
          <div className="flex items-center gap-2.5">
            <Lock className="w-5 h-5 text-blue-600 flex-shrink-0" />
            <h2 className="text-lg font-bold text-slate-950">2. Authentication, OAuth 2.0 PKCE &amp; Least-Privilege Scopes</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            Merchants authorize their Etsy shop exclusively through Etsy&apos;s official <strong>OAuth 2.0 Authorization Code Flow with PKCE (SHA-256 / S256)</strong>:
          </p>
          <ul className="list-disc pl-5 space-y-1.5 text-sm text-slate-700">
            <li>A cryptographically random 32-byte <code>code_verifier</code> and 16-byte CSRF <code>state</code> token are generated server-side and bound to an <code>HttpOnly</code>, <code>SameSite=Lax</code>, <code>Secure</code> cookie (1-hour TTL), validated and immediately deleted upon callback completion.</li>
            <li>The OAuth callback (<code>https://app.theomnistack.de/api/auth/etsy</code>) exchanges the authorization code strictly server-side. OAuth access tokens, refresh tokens, and the Etsy API shared secret are <strong>never</strong> exposed to client-side browsers or frontend JavaScript bundles.</li>
            <li>Only the minimum OAuth scopes required for fulfillment are requested (write access to listings such as <code>listings_w</code> is intentionally excluded):</li>
          </ul>
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase tracking-wider">
                  <th className="py-2.5 px-3 font-semibold">Scope</th>
                  <th className="py-2.5 px-3 font-semibold">Type</th>
                  <th className="py-2.5 px-3 font-semibold">Operational Justification</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {SCOPES.map((item) => (
                  <tr key={item.scope}>
                    <td className="py-2.5 px-3 font-mono font-semibold text-slate-900">{item.scope}</td>
                    <td className="py-2.5 px-3">{item.access}</td>
                    <td className="py-2.5 px-3 leading-relaxed">{item.purpose}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* 3. Infrastructure & Technical Security Controls */}
        <section className="bg-white border border-slate-200 rounded-2xl shadow-sm p-8 space-y-4">
          <div className="flex items-center gap-2.5">
            <Server className="w-5 h-5 text-indigo-600 flex-shrink-0" />
            <h2 className="text-lg font-bold text-slate-950">3. Infrastructure, Encryption &amp; Access Controls</h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm text-slate-700">
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
              <p className="font-semibold text-slate-900">Encryption in Transit</p>
              <p className="text-xs leading-relaxed">
                All external and internal API communications (browser ↔ Vercel, Vercel ↔ Etsy Open API v3, Vercel ↔ PostgreSQL &amp; carrier APIs) enforce HTTPS / TLS 1.2+ with HSTS enabled (<code>max-age=63072000; includeSubDomains; preload</code>).
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
              <p className="font-semibold text-slate-900">Encryption at Rest &amp; EU Residency</p>
              <p className="text-xs leading-relaxed">
                Order and shipping records are stored in managed PostgreSQL hosted in <strong>EU-Central-1 (Frankfurt, Germany)</strong> with AES-256 disk-level encryption and automated encrypted backups. Generated PDFs (labels, invoices) reside in encrypted private object storage accessed via short-lived signed URLs.
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
              <p className="font-semibold text-slate-900">Strict Multi-Tenant Isolation</p>
              <p className="text-xs leading-relaxed">
                Every database query is strictly scoped to the authenticated user&apos;s verified <code>companyId</code>. Role-based access control (RBAC), verified email login, optional TOTP Two-Factor Authentication (2FA), and server-side audit logging protect every workspace.
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
              <p className="font-semibold text-slate-900">Authorized Carrier Sub-Processors Only</p>
              <p className="text-xs leading-relaxed">
                Buyer shipping addresses are transmitted externally only when the merchant explicitly initiates label creation, and solely to the merchant&apos;s own configured shipping carrier API (DHL, Hermes Germany, or DPD Germany).
              </p>
            </div>
          </div>
        </section>

        {/* 4. Retention, Deletion & Revocation */}
        <section className="bg-white border border-slate-200 rounded-2xl shadow-sm p-8 space-y-4">
          <div className="flex items-center gap-2.5">
            <Trash2 className="w-5 h-5 text-rose-600 flex-shrink-0" />
            <h2 className="text-lg font-bold text-slate-950">4. Data Retention, Minimization &amp; Revocation</h2>
          </div>
          <ul className="list-disc pl-5 space-y-2 text-sm text-slate-700 leading-relaxed">
            <li><strong>Instant Disconnection &amp; Token Revocation:</strong> Merchants can disconnect their Etsy shop at any time with one click under <em>Integrationen → Etsy → Trennen</em> (or directly from their Etsy Account Settings). Upon disconnection, stored OAuth access and refresh tokens are immediately revoked/removed and all background polling stops.</li>
            <li><strong>Operational PII Minimization:</strong> Shipping label data and order shipping details are retained only for the duration necessary to complete delivery, returns handling, and customer support, and are purged or anonymized upon account termination or verified GDPR Art. 17 erasure request.</li>
            <li><strong>Statutory Tax Archiving (German GoBD / § 147 AO):</strong> Issued accounting invoices are retained solely as required by German statutory commercial and tax retention law, logically separated from active operational API tokens.</li>
            <li><strong>Incident Response (GDPR Art. 33):</strong> In the event of any confirmed security incident affecting Etsy member data, F &amp; L Fashion GmbH will investigate immediately, revoke affected tokens, and notify Etsy Developer Security and affected merchants without undue delay (and within 72 hours under GDPR).</li>
          </ul>
        </section>

        {/* 5. Contact & Legal Links */}
        <section className="bg-white border border-slate-200 rounded-2xl shadow-sm p-8 space-y-4">
          <div className="flex items-center gap-2.5">
            <Mail className="w-5 h-5 text-slate-700 flex-shrink-0" />
            <h2 className="text-lg font-bold text-slate-950">5. Data Protection Contact &amp; Legal Information</h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm text-slate-700">
            <div className="space-y-1">
              <p className="font-semibold text-slate-900">F &amp; L Fashion GmbH</p>
              <p>Zöpfstr. 4, 82405 Wessobrunn, Germany</p>
              <p>Managing Directors: Thomas Forster, Alexander Leis</p>
              <p>Commercial Register: Amtsgericht München, HRB 223852 · VAT ID: DE305060414</p>
            </div>
            <div className="space-y-1">
              <p><strong>Privacy &amp; Security Contact:</strong> <a href="mailto:support@theomnistack.de" className="text-blue-700 hover:underline">support@theomnistack.de</a></p>
              <p><strong>Phone:</strong> +49 8809 3879505</p>
              <p className="flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-slate-500" />
                <a href="https://theomnistack.de/datenschutz" target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:underline">Privacy Policy (Datenschutzerklärung)</a>
                <span className="text-slate-400">·</span>
                <a href="https://theomnistack.de/impressum" target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:underline">Legal Notice (Impressum)</a>
              </p>
            </div>
          </div>
          <div className="pt-4 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
            <span>© 2026 F &amp; L Fashion GmbH · TheOmniStack</span>
            <Link href="/login" className="text-slate-700 font-medium hover:underline">
              Back to TheOmniStack App →
            </Link>
          </div>
        </section>
      </div>
    </div>
  )
}
