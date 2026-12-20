import { db } from '@/db/client'
import { orders } from '@/db/schema/orders'
import { invoices, invoiceLogs } from '@/db/schema/invoices'
import { companies } from '@/db/schema/companies'
import { invoiceTextTemplates } from '@/db/schema/templates'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { and, eq } from 'drizzle-orm'
import { format } from 'date-fns'
import { de } from 'date-fns/locale'

export interface AutoSendInvoiceEmailOptions {
  orderId: string
  companyId: string
  invoiceId?: string
  pdfBuffer?: Buffer
  invoiceNumber?: string
  integration?: {
    id?: string
    type?: string
    metadata?: any
    autoInvoice?: boolean
    uploadInvoice?: boolean
  } | null
  userId?: string | null
}

/**
 * Automatically sends the PDF invoice via email to the customer after shipping or label creation,
 * if autoEmailInvoice is enabled in the marketplace integration metadata.
 * Standard is OFF by default.
 */
export async function autoSendInvoiceEmailForOrder(options: AutoSendInvoiceEmailOptions): Promise<{
  success: boolean
  skipped?: boolean
  reason?: string
  error?: string
}> {
  const { orderId, companyId, invoiceId, pdfBuffer, invoiceNumber, integration: passedIntegration, userId } = options

  try {
    // 1. Fetch order details if needed
    const order = await db.query.orders.findFirst({
      where: and(eq(orders.id, orderId), eq(orders.companyId, companyId)),
    })

    if (!order) {
      return { success: false, skipped: true, reason: `Order ${orderId} not found.` }
    }

    // 2. Resolve marketplace integration
    let integration = passedIntegration
    if (!integration) {
      const activeIntegrations = await db
        .select()
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.companyId, companyId),
            eq(marketplaceIntegrations.isActive, true)
          )
        )

      integration = activeIntegrations.find(
        (i: any) =>
          i.type === order.marketplace ||
          (i.type === 'mirakl_decathlon' && order.marketplace === 'Decathlon DE') ||
          (i.type === 'mirakl_custom' &&
            ((i.metadata as any)?.customName || '').toLowerCase() === order.marketplace.toLowerCase())
      ) || null
    }

    // 3. Verify autoEmailInvoice is enabled (Standard is OFF)
    const isAutoEmailEnabled = Boolean((integration?.metadata as any)?.autoEmailInvoice)
    if (!isAutoEmailEnabled) {
      return { success: true, skipped: true, reason: 'autoEmailInvoice is not enabled for this marketplace.' }
    }

    // 4. Resolve target invoice
    const targetInvoiceId = invoiceId || order.invoiceId
    if (!targetInvoiceId) {
      return { success: false, skipped: true, reason: `No invoice found for order ${orderId}.` }
    }

    const invoice = await db.query.invoices.findFirst({
      where: and(eq(invoices.id, targetInvoiceId), eq(invoices.companyId, companyId)),
    })

    if (!invoice) {
      return { success: false, skipped: true, reason: `Invoice ${targetInvoiceId} not found.` }
    }

    // 5. Prevent duplicate email sending
    const existingLog = await db.query.invoiceLogs.findFirst({
      where: and(
        eq(invoiceLogs.invoiceId, invoice.id),
        eq(invoiceLogs.action, 'email')
      ),
    })

    if (existingLog) {
      console.log(`[Auto-Invoice-Email] Invoice ${invoice.invoiceNumber || invoice.id} has already been emailed. Skipping duplicate.`)
      return { success: true, skipped: true, reason: 'Invoice already sent via email.' }
    }

    // 6. Resolve recipient email
    const recipientEmail = (order.buyerEmail || invoice.recipientEmail || '').trim()
    if (!recipientEmail || !recipientEmail.includes('@') || /^noreply@galaxus\.(ch|de)$/i.test(recipientEmail)) {
      console.log(`[Auto-Invoice-Email] No valid customer email found for order ${order.marketplaceOrderId || order.id}. Skipping dispatch.`)
      return { success: false, skipped: true, reason: 'No valid recipient email address.' }
    }

    // 7. Resolve PDF buffer
    let currentPdfBuffer = pdfBuffer
    if (!currentPdfBuffer && invoice.pdfStorageKey) {
      const { downloadDocument } = await import('@/lib/storage')
      currentPdfBuffer = await downloadDocument(invoice.pdfStorageKey)
    }

    if (!currentPdfBuffer) {
      return { success: false, skipped: true, reason: 'PDF document not found or could not be loaded.' }
    }

    // 8. Fetch company and template details
    const [company] = await db
      .select({
        name: companies.name,
        email: companies.email,
        smtpSettings: companies.smtpSettings,
      })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1)

    const [templateRow] = await db
      .select({ content: invoiceTextTemplates.content })
      .from(invoiceTextTemplates)
      .where(
        and(
          eq(invoiceTextTemplates.companyId, companyId),
          eq(invoiceTextTemplates.name, 'email_invoice_default')
        )
      )
      .limit(1)

    // Download URL for {Link} placeholder if present
    let downloadUrl = ''
    if (invoice.pdfStorageKey) {
      try {
        const { getDocumentUrl } = await import('@/lib/storage')
        downloadUrl = await getDocumentUrl(invoice.pdfStorageKey)
      } catch (err) {
        console.warn('[Auto-Invoice-Email] Could not generate download url:', err)
      }
    }

    const invNumber = invoice.invoiceNumber || invoiceNumber || ''
    const invDate = format(new Date(invoice.createdAt), 'dd.MM.yyyy', { locale: de })
    const recipientName = order.buyerName || order.shippingName || invoice.recipientName || 'Kunde'

    const DEFAULT_TEMPLATE = `Sehr geehrte(r) {Empfänger},

anbei erhalten Sie Ihre Rechnung Nr. {Nummer} vom {Datum} im PDF-Format.

Mit freundlichen Grüßen
{Firma}`

    const rawTemplate = templateRow?.content || DEFAULT_TEMPLATE
    const resolvedText = rawTemplate
      .split('{Empfänger}').join(recipientName)
      .split('{Nummer}').join(invNumber)
      .split('{Datum}').join(invDate)
      .split('{Firma}').join(company?.name || '')
      .split('{Link}').join(downloadUrl)

    const htmlBody = `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${resolvedText.replace(/\n/g, '<br/>')}</div>`

    const subject = `Rechnung ${invNumber}${order.marketplaceOrderId ? ` (Bestellung ${order.marketplaceOrderId})` : ''}`

    // 9. SMTP & Sender resolution
    const defaultSender = (company?.smtpSettings?.enabled && company.smtpSettings.fromEmail)
      ? company.smtpSettings.fromEmail
      : (company?.email || 'noreply@theomnistack.de')

    let smtpConfig: any = undefined
    if (company?.smtpSettings?.enabled && company.smtpSettings.fromEmail) {
      smtpConfig = company.smtpSettings
    }

    const bccEmail = (company?.smtpSettings?.enabled && company.smtpSettings.bccEmail)
      ? company.smtpSettings.bccEmail.trim() || undefined
      : undefined

    // 10. Send email
    const { sendInvoiceEmail } = await import('@/lib/email')
    const emailResult = await sendInvoiceEmail({
      toEmail: recipientEmail,
      bccEmail,
      replyTo: company?.email || defaultSender,
      subject,
      html: htmlBody,
      pdfBuffer: currentPdfBuffer,
      pdfFilename: `Rechnung-${invNumber}.pdf`,
      smtpConfig,
    })

    if (!emailResult.success) {
      const errMsg = (emailResult.error as any)?.message || 'Fehler beim E-Mail-Versand'
      console.error(`[Auto-Invoice-Email] Error sending invoice email for order ${order.marketplaceOrderId || order.id}:`, errMsg)
      return { success: false, error: errMsg }
    }

    // 11. Create audit log in invoiceLogs
    const logNote = `Rechnung wurde nach Versand/Labeldruck automatisch per E-Mail versendet.
Absender: ${defaultSender}
Empfänger: ${recipientEmail}${bccEmail ? `\nBCC: ${bccEmail}` : ''}
Betreff: ${subject}`

    await db.insert(invoiceLogs).values({
      invoiceId: invoice.id,
      companyId,
      userId: userId || null,
      action: 'email',
      note: logNote,
    })

    console.log(`[Auto-Invoice-Email] Successfully sent invoice ${invNumber} to ${recipientEmail} for order ${order.marketplaceOrderId || order.id}`)
    return { success: true }
  } catch (err: any) {
    const errorMsg = err?.message || String(err)
    console.error(`[Auto-Invoice-Email] Unexpected error for order ${orderId}:`, errorMsg)
    return { success: false, error: errorMsg }
  }
}
