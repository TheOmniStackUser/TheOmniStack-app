import { db } from '../src/db/client'
import { invoices, invoiceItems, invoiceLogs } from '../src/db/schema/invoices'
import { orders } from '../src/db/schema/orders'
import { companies } from '../src/db/schema/companies'
import { returnsLog } from '../src/db/schema/returns'
import { eq, and } from 'drizzle-orm'
import {
  formatDocumentNumber,
  generateNextStornoNumber,
  getDefaultSettings,
  regenerateInvoicePdf,
} from '../src/lib/invoice-service'
import { buildCreditNoteFromShopifyRefund } from '../src/lib/shopify-refunds'
import { documentExists } from '../src/lib/storage'

async function main() {
  const isDryRun = process.argv.includes('--dry-run')
  console.log(`[CorrectGS20095] Starting (${isDryRun ? 'DRY RUN' : 'LIVE'})...`)

  const gs20095 = await db.query.invoices.findFirst({
    where: eq(invoices.invoiceNumber, 'GS-20095'),
    with: { items: true },
  })

  if (!gs20095) {
    throw new Error('GS-20095 not found in database.')
  }

  // Check idempotency
  const existingStorno = await db.query.invoices.findFirst({
    where: and(
      eq(invoices.companyId, gs20095.companyId),
      eq(invoices.cancelsInvoiceId, gs20095.id)
    ),
  })
  if (existingStorno) {
    console.log(`[CorrectGS20095] Storno for GS-20095 already exists (${existingStorno.id}). Aborting.`)
    process.exit(0)
  }

  if (gs20095.status === 'cancelled') {
    throw new Error('GS-20095 is already cancelled.')
  }
  if (!gs20095.cancelsInvoiceId) {
    throw new Error('GS-20095 has no cancelsInvoiceId pointing to the original invoice.')
  }

  const originalInvoice = await db.query.invoices.findFirst({
    where: eq(invoices.id, gs20095.cancelsInvoiceId),
  })
  if (!originalInvoice) {
    throw new Error(`Original invoice ${gs20095.cancelsInvoiceId} not found.`)
  }

  const order = await db.query.orders.findFirst({
    where: eq(orders.invoiceId, originalInvoice.id),
    with: { items: true },
  })
  if (!order) {
    throw new Error(`Order for invoice ${originalInvoice.invoiceNumber} not found.`)
  }

  const rawOrder = (order.rawPayload as any) || {}
  const fairylandLine = (rawOrder.line_items || []).find(
    (li: any) => li.sku === 'XL-placemat-65x50-FAIRYLAND'
  )
  if (!fairylandLine) {
    throw new Error('Could not find XL-placemat-65x50-FAIRYLAND in rawPayload.line_items')
  }

  // Reconstruct authoritative 17,30 EUR Shopify refund payload for #1091TL:
  // XL-placemat-65x50-FAIRYLAND (20.00 - 2.00 auto - 3.60 BLACKFRIDAY20 = 14.40)
  // + Shipping refund (2.90) = 17.30 EUR
  const authoritativeShopifyRefund = {
    order_id: Number(order.marketplaceOrderId),
    refund_line_items: [
      {
        line_item_id: fairylandLine.id,
        quantity: 1,
        subtotal: 14.40,
        total_tax: 0,
        line_item: fairylandLine,
      },
    ],
    order_adjustments: [
      {
        kind: 'shipping_refund',
        amount: '-2.90',
        tax_amount: '0.00',
        reason: 'Shipping refund',
      },
    ],
    transactions: [
      {
        kind: 'refund',
        status: 'success',
        amount: '17.30',
        currency: 'EUR',
      },
    ],
  }

  const built = buildCreditNoteFromShopifyRefund({
    shopifyRefund: authoritativeShopifyRefund,
    shopifyOrder: rawOrder,
    orderItems: order.items,
    taxContext: {
      defaultVatRate: 0.19,
      isThirdCountry: false,
    },
  })

  console.log('[CorrectGS20095] Calculated new credit note:')
  console.log('  Items:', JSON.stringify(built.items, null, 2))
  console.log('  Totals:', JSON.stringify(built.totals, null, 2))

  if (
    built.totals.totalAmount !== 17.3 ||
    built.totals.subtotalAmount !== 14.54 ||
    built.totals.taxAmount !== 2.76
  ) {
    throw new Error(
      `Unexpected calculated totals: expected 14.54 + 2.76 = 17.30, got ${built.totals.subtotalAmount} + ${built.totals.taxAmount} = ${built.totals.totalAmount}`
    )
  }

  const [companyPreview] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, gs20095.companyId))
    .limit(1)
  if (!companyPreview) throw new Error('Company not found')

  const previewSettings = (companyPreview.documentNumberSettings as any) || {}
  const previewConfig = previewSettings.creditNote || getDefaultSettings('creditNote', companyPreview)
  const previewNextNum = parseInt(previewConfig.next, 10) || 1
  const previewCreditNoteNumber = formatDocumentNumber(
    previewConfig.format,
    previewNextNum,
    previewConfig.padding || 5,
    order.customerNumber || '',
    '',
    new Date()
  )
  console.log(`[CorrectGS20095] Will cancel ${gs20095.invoiceNumber} (Storno ${gs20095.invoiceNumber}) and issue ${previewCreditNoteNumber}`)

  if (isDryRun) {
    console.log('[CorrectGS20095] DRY RUN complete. No DB or S3 changes made.')
    process.exit(0)
  }

  const now = new Date()
  const { stornoId, newCreditNoteId, newCreditNoteNumber } = await db.transaction(async (tx) => {
    const [dbCompany] = await tx
      .select()
      .from(companies)
      .where(eq(companies.id, gs20095.companyId))
      .for('update')
    if (!dbCompany) throw new Error('Company not found in transaction')

    const currentSettings = (dbCompany.documentNumberSettings as any) || {}
    const config = currentSettings.creditNote || getDefaultSettings('creditNote', dbCompany)
    const nextNum = parseInt(config.next, 10) || 1
    const padding = config.padding || 5
    const creditNoteNumber = formatDocumentNumber(
      config.format,
      nextNum,
      padding,
      order.customerNumber || '',
      '',
      now
    )

    // 1. Cancel GS-20095 and create its Storno document with a unique Storno number
    const stornoNumber = await generateNextStornoNumber(tx, gs20095.companyId, gs20095.invoiceNumber)
    const [stornoRow] = await tx
      .insert(invoices)
      .values({
        companyId: gs20095.companyId,
        invoiceNumber: stornoNumber,
        status: 'issued',
        documentType: 'invoice',
        recipientName: gs20095.recipientName,
        recipientCompany: gs20095.recipientCompany,
        recipientAddressAddition: gs20095.recipientAddressAddition,
        recipientPhone: gs20095.recipientPhone,
        recipientStreet: gs20095.recipientStreet,
        recipientZip: gs20095.recipientZip,
        recipientCity: gs20095.recipientCity,
        recipientCountry: gs20095.recipientCountry,
        recipientEmail: gs20095.recipientEmail,
        currency: gs20095.currency,
        subtotalAmount: gs20095.subtotalAmount,
        taxAmount: gs20095.taxAmount,
        totalAmount: gs20095.totalAmount,
        taxRate: gs20095.taxRate,
        isCreditNote: false,
        cancelsInvoiceId: gs20095.id,
        dueAt: now,
        issuedAt: now,
      })
      .returning({ id: invoices.id })

    if (gs20095.items.length > 0) {
      await tx.insert(invoiceItems).values(
        gs20095.items.map((item, idx) => ({
          invoiceId: stornoRow.id,
          companyId: gs20095.companyId,
          position: String(idx + 1),
          sku: item.sku,
          description: item.description,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          taxRate: item.taxRate,
          lineTotal: item.lineTotal,
        }))
      )
    }

    await tx
      .update(invoices)
      .set({ status: 'cancelled' })
      .where(eq(invoices.id, gs20095.id))

    await tx.insert(invoiceLogs).values([
      {
        invoiceId: gs20095.id,
        companyId: gs20095.companyId,
        action: 'edited',
        note: `Gutschrift wurde storniert. Stornobeleg ${gs20095.invoiceNumber} wurde erstellt.`,
      },
      {
        invoiceId: stornoRow.id,
        companyId: gs20095.companyId,
        action: 'edited',
        note: `Stornobeleg für Gutschrift ${gs20095.invoiceNumber} erstellt.`,
      },
    ])

    // 2. Increment creditNote sequence and issue new 17,30 EUR credit note
    if (config && config.auto) {
      const updatedSettings = {
        ...currentSettings,
        creditNote: {
          ...config,
          next: (nextNum + 1).toString(),
        },
      }
      await tx
        .update(companies)
        .set({ documentNumberSettings: updatedSettings, updatedAt: now })
        .where(eq(companies.id, gs20095.companyId))
    }

    const [newCreditNote] = await tx
      .insert(invoices)
      .values({
        companyId: gs20095.companyId,
        invoiceNumber: creditNoteNumber,
        status: 'issued',
        documentType: 'invoice',
        recipientName: originalInvoice.recipientName,
        recipientCompany: originalInvoice.recipientCompany,
        recipientAddressAddition: originalInvoice.recipientAddressAddition,
        recipientPhone: originalInvoice.recipientPhone,
        recipientStreet: originalInvoice.recipientStreet,
        recipientZip: originalInvoice.recipientZip,
        recipientCity: originalInvoice.recipientCity,
        recipientCountry: originalInvoice.recipientCountry,
        recipientEmail: originalInvoice.recipientEmail,
        currency: order.currency || 'EUR',
        subtotalAmount: built.totals.subtotalAmount.toFixed(2),
        taxAmount: built.totals.taxAmount.toFixed(2),
        totalAmount: built.totals.totalAmount.toFixed(2),
        taxRate: built.totals.averageTaxRate.toFixed(4),
        isCreditNote: true,
        cancelsInvoiceId: originalInvoice.id,
        dueAt: now,
        issuedAt: now,
      })
      .returning({ id: invoices.id })

    await tx.insert(invoiceItems).values(
      built.items.map((item, idx) => ({
        invoiceId: newCreditNote.id,
        companyId: gs20095.companyId,
        position: String(idx + 1),
        sku: item.sku,
        description: item.description,
        quantity: item.quantity.toString(),
        unitPrice: item.unitPrice.toFixed(4),
        taxRate: item.taxRate.toFixed(4),
        lineTotal: (item.unitPrice * item.quantity).toFixed(2),
      }))
    )

    // Update returnsLog entry to reference the corrected credit note
    const existingReturns = await tx
      .select()
      .from(returnsLog)
      .where(eq(returnsLog.orderId, order.id))
    for (const ret of existingReturns) {
      const meta = (ret.metadata as Record<string, any>) || {}
      if (meta.creditNoteId === gs20095.id) {
        await tx
          .update(returnsLog)
          .set({
            notes: `Rückerstattung veranlasst: Gutschrift ${gs20095.invoiceNumber} storniert, neue Gutschrift ${creditNoteNumber} erstellt.`,
            metadata: {
              ...meta,
              creditNoteId: newCreditNote.id,
              previousCreditNoteId: gs20095.id,
              shopifyRefundTotal: 17.3,
              refundedAmountEur: 17.3,
            },
          })
          .where(eq(returnsLog.id, ret.id))
      }
    }

    await tx.insert(invoiceLogs).values([
      {
        invoiceId: originalInvoice.id,
        companyId: gs20095.companyId,
        action: 'edited',
        note: `Korrigierte Gutschrift ${creditNoteNumber} (17,30 EUR) für diese Rechnung wurde erzeugt.`,
      },
      {
        invoiceId: newCreditNote.id,
        companyId: gs20095.companyId,
        action: 'edited',
        note: `Korrigierte Gutschrift zu Rechnung ${originalInvoice.invoiceNumber} (Erstattung inkl. Rabattabzug & Versandkosten, Storno von ${gs20095.invoiceNumber}).`,
      },
    ])

    return {
      stornoId: stornoRow.id,
      newCreditNoteId: newCreditNote.id,
      newCreditNoteNumber: creditNoteNumber,
    }
  })

  // 3. Render & upload PDFs for both the Storno document and the new credit note
  const stornoPdf = await regenerateInvoicePdf(stornoId, gs20095.companyId)
  const newCnPdf = await regenerateInvoicePdf(newCreditNoteId, gs20095.companyId)

  const origPdfStillExists = gs20095.pdfStorageKey
    ? await documentExists(gs20095.pdfStorageKey)
    : false

  console.log('[CorrectGS20095] SUCCESS:')
  console.log(`  Original GS-20095 (${gs20095.id}): status=cancelled, pdfExists=${origPdfStillExists}, key=${gs20095.pdfStorageKey}`)
  console.log(`  Storno GS-20095 (${stornoId}): pdfKey=${stornoPdf.storageKey}`)
  console.log(`  New Credit Note ${newCreditNoteNumber} (${newCreditNoteId}): 14.54 net + 2.76 USt (19%) = 17.30 EUR, pdfKey=${newCnPdf.storageKey}`)

  process.exit(0)
}

main().catch((err) => {
  console.error('[CorrectGS20095] Fatal error:', err)
  process.exit(1)
})
