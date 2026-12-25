import { requireAuth } from '@/lib/session'
import { db } from '@/db/client'
import { invoices } from '@/db/schema/invoices'
import { orders } from '@/db/schema/orders'
import { eq, desc, and, ne, isNotNull } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import Link from 'next/link'
import { DeliveryNoteList } from './delivery-note-list'
import { DraftsDropdown } from '../invoices/drafts-dropdown'
import { getDraftsAction } from '@/app/actions/manual-invoice'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { companies } from '@/db/schema/companies'
import { invoiceTextTemplates } from '@/db/schema/templates'
import { users } from '@/db/schema/auth'

const originalInvoice = alias(invoices, 'original_invoice')

export default async function DeliveryNotesPage() {
  const auth = await requireAuth()
  const drafts = await getDraftsAction('delivery_note')

  const [allDeliveryNotesFromInvoices, orderDeliveryNotesRaw, integrations, company, emailTemplate, currentUser] = await Promise.all([
    db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        recipientName: invoices.recipientName,
        recipientCountry: invoices.recipientCountry,
        totalAmount: invoices.totalAmount,
        currency: invoices.currency,
        createdAt: invoices.createdAt,
        pdfStorageKey: invoices.pdfStorageKey,
        marketplace: orders.marketplace,
        cancelsInvoiceId: invoices.cancelsInvoiceId,
        isCreditNote: invoices.isCreditNote,
        documentType: invoices.documentType,
        originalInvoiceNumber: originalInvoice.invoiceNumber,
        originalInvoiceCreatedAt: originalInvoice.createdAt,
      })
      .from(invoices)
      .leftJoin(orders, eq(invoices.id, orders.invoiceId))
      .leftJoin(originalInvoice, eq(invoices.cancelsInvoiceId, originalInvoice.id))
      .where(and(
        eq(invoices.companyId, auth.activeCompanyId),
        eq(invoices.documentType, 'delivery_note'),
        ne(invoices.status, 'draft')
      ))
      .orderBy(desc(invoices.createdAt)),
    db
      .select({
        id: orders.id,
        deliveryNoteNumber: orders.deliveryNoteNumber,
        shippingName: orders.shippingName,
        buyerName: orders.buyerName,
        shippingCountry: orders.shippingCountry,
        totalAmount: orders.totalAmount,
        currency: orders.currency,
        createdAt: orders.createdAt,
        marketplace: orders.marketplace,
      })
      .from(orders)
      .where(and(
        eq(orders.companyId, auth.activeCompanyId),
        isNotNull(orders.deliveryNoteNumber)
      ))
      .orderBy(desc(orders.createdAt)),
    db.query.marketplaceIntegrations.findMany({
      where: and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.isActive, true)
      )
    }),
    db
      .select({
        email: companies.email,
        smtpSettings: companies.smtpSettings,
      })
      .from(companies)
      .where(eq(companies.id, auth.activeCompanyId))
      .limit(1)
      .then(rows => rows[0] || null),
    db
      .select({
        content: invoiceTextTemplates.content,
      })
      .from(invoiceTextTemplates)
      .where(and(
        eq(invoiceTextTemplates.companyId, auth.activeCompanyId),
        eq(invoiceTextTemplates.name, 'email_delivery_note_default')
      ))
      .limit(1)
      .then(rows => rows[0]?.content || null),
    db
      .select({
        name: users.name,
      })
      .from(users)
      .where(eq(users.id, auth.userId))
      .limit(1)
      .then(rows => rows[0] || null)
  ])

  const orderDeliveryNotes = orderDeliveryNotesRaw.map(o => ({
    id: o.id,
    invoiceNumber: o.deliveryNoteNumber!,
    status: 'issued',
    recipientName: o.shippingName || o.buyerName || '',
    recipientCountry: o.shippingCountry,
    totalAmount: o.totalAmount || '0.00',
    currency: o.currency || 'EUR',
    createdAt: o.createdAt,
    pdfStorageKey: `${auth.activeCompanyId}/delivery-notes/${o.id}.pdf`,
    marketplace: o.marketplace,
    cancelsInvoiceId: null,
    isCreditNote: false,
    documentType: 'delivery_note',
    originalInvoiceNumber: null,
    originalInvoiceCreatedAt: null,
  }))

  const allDeliveryNotes = [
    ...allDeliveryNotesFromInvoices,
    ...orderDeliveryNotes
  ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

  const customMiraklIntegrations = integrations.filter(i => i.type === 'mirakl_custom')
  const loomIntegrations = integrations.filter(i => i.type === 'loom')

  const hasKauflandIntegration = integrations.some(i => i.type === 'kaufland' && i.clientId && i.clientSecret)
  const hasEbayIntegration = integrations.some(i => i.type === 'ebay' && i.refreshToken)
  const hasOttoIntegration = integrations.some(i => i.type === 'otto' && i.clientId)
  const hasAboutYouIntegration = integrations.some(i => i.type === 'aboutyou' && i.apiKey)
  const hasDecathlonIntegration = integrations.some(i => i.type === 'mirakl_decathlon' && i.clientId)
  const hasDecathlonEuIntegration = integrations.some(i => i.type === 'mirakl_decathlon_eu' && i.clientId)
  const hasMediamarktIntegration = integrations.some(i => i.type === 'mirakl_mediamarkt' && i.clientId)
  const hasAmazonIntegration = integrations.some(i => i.type === 'amazon' && i.refreshToken)
  const hasShopifyIntegration = integrations.some(i => i.type === 'shopify' && i.accessToken)
  const hasGalaxusIntegration = integrations.some(i => i.type === 'galaxus' && i.clientId && (i.clientSecret || (i.metadata as any)?.galaxus?.encryptedPrivateKey))

  return (
    <div className="p-8">
      <div className="flex justify-between items-center mb-8">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Lieferscheine</h1>
          <p className="text-slate-500">Übersicht aller generierten Lieferscheine.</p>
        </div>
        <div className="flex gap-3">
          <Link 
            href="/delivery-notes/new"
            className="inline-flex items-center gap-2 bg-white border border-slate-200 px-4 py-2 rounded-xl text-sm font-bold text-slate-700 hover:bg-slate-50 transition-all shadow-sm"
          >
            <svg className="w-4 h-4 text-teal-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4" />
            </svg>
            Neuer Lieferschein
          </Link>
          <DraftsDropdown initialDrafts={drafts} documentType="delivery_note" />
        </div>
      </div>

      <DeliveryNoteList 
        initialDeliveryNotes={allDeliveryNotes} 
        hasKauflandIntegration={hasKauflandIntegration}
        hasEbayIntegration={hasEbayIntegration}
        hasOttoIntegration={hasOttoIntegration}
        hasAboutYouIntegration={hasAboutYouIntegration}
        hasDecathlonIntegration={hasDecathlonIntegration}
        hasDecathlonEuIntegration={hasDecathlonEuIntegration}
        hasMediamarktIntegration={hasMediamarktIntegration}
        hasAmazonIntegration={hasAmazonIntegration}
        hasShopifyIntegration={hasShopifyIntegration}
        hasGalaxusIntegration={hasGalaxusIntegration}
        customMiraklIntegrations={customMiraklIntegrations}
        loomIntegrations={loomIntegrations}
        company={company ? { email: company.email, smtpSettings: company.smtpSettings } : undefined}
        initialEmailTemplate={emailTemplate}
        currentUserName={currentUser?.name || ''}
      />
    </div>
  )
}
