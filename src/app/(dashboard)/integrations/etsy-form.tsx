import Link from 'next/link'
import { ExternalLink, ShieldCheck } from 'lucide-react'
import { DisconnectButton } from './disconnect-button'

export function EtsyIntegrationForm({
  companyId,
  isConnected = false,
}: {
  companyId: string
  initialClientId?: string
  initialClientSecret?: string
  isConnected?: boolean
}) {
  return (
    <div className="space-y-6 max-w-xl">
      <div className="pt-6 border-t border-gray-200">
        <div className="p-5 bg-orange-50 border border-orange-200 rounded-xl space-y-4">
          <div>
            <p className="font-semibold text-orange-950 mb-1">Etsy Shop verknüpfen</p>
            <p className="text-sm text-orange-900 leading-relaxed">
              Klicke auf den Button unten, um dich per OAuth 2.0 (PKCE) bei Etsy einzuloggen und TheOmniStack für den Bestellimport, Versandetiketten (DHL, Hermes, DPD) sowie die automatische Sendungsverfolgung zu autorisieren.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <a
              href={`/api/auth/etsy?action=connect&companyId=${companyId}`}
              className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-[#F16521] hover:bg-[#D55315] text-white font-semibold rounded-xl transition-colors shadow-sm"
            >
              <ExternalLink className="w-4 h-4" />
              {isConnected ? 'Verbindung erneuern' : 'Jetzt mit Etsy verbinden'}
            </a>
            {isConnected && <DisconnectButton type="etsy" />}
          </div>

          <div className="pt-3 border-t border-orange-200/80 space-y-2">
            <p className="text-xs text-slate-700 bg-white/80 border border-orange-200/70 rounded-lg px-3 py-2 leading-relaxed">
              The term &apos;Etsy&apos; is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.
            </p>
            <div className="flex items-center justify-between text-xs text-orange-900/80">
              <Link
                href="/etsy-data-handling"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-medium text-orange-900 hover:underline"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Etsy API Data Handling &amp; Security Policy
              </Link>
              <span>OAuth 2.0 PKCE (S256)</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
