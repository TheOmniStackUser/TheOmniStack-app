import { db } from '../src/db/client'
import { invoices, invoiceLogs } from '../src/db/schema/invoices'
import { companies } from '../src/db/schema/companies'
import { eq } from 'drizzle-orm'
import { generateNextStornoNumber, getDefaultSettings, formatDocumentNumber, regenerateInvoicePdf } from '../src/lib/invoice-service'
import { deleteDocument, documentExists } from '../src/lib/storage'

const STORNO_ID = 'ae787cf9-4f84-4aaa-836d-14a0bdb35210'
const CANCELLED_GS_ID = 'b5368359-5804-4f15-988f-383cbeb34957'

async function main() {
  const isDryRun = process.argv.includes('--dry-run')
  console.log(`[FixStornoNumber] Starting (${isDryRun ? 'DRY RUN' : 'LIVE'})...`)

  const storno = await db.query.invoices.findFirst({
    where: eq(invoices.id, STORNO_ID),
  })
  if (!storno) {
    throw new Error(`Storno document ${STORNO_ID} not found.`)
  }
  if (storno.cancelsInvoiceId !== CANCELLED_GS_ID) {
    throw new Error(`Expected cancelsInvoiceId=${CANCELLED_GS_ID}, got ${storno.cancelsInvoiceId}`)
  }
  if (storno.invoiceNumber !== 'GS-20095') {
    console.log(`[FixStornoNumber] Storno already has unique number ${storno.invoiceNumber}. Exiting.`)
    process.exit(0)
  }

  const [companyPreview] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, storno.companyId))
    .limit(1)
  if (!companyPreview) throw new Error('Company not found')

  const previewSettings = (companyPreview.documentNumberSettings as any) || {}
  const previewConfig = previewSettings.creditNote || getDefaultSettings('creditNote', companyPreview)
  const previewNumber = formatDocumentNumber(
    previewConfig.format,
    parseInt(previewConfig.next, 10) || 1,
    previewConfig.padding || 5,
    '',
    ''
  )

  console.log(`[FixStornoNumber] Current Storno number: ${storno.invoiceNumber} -> Next free number from creditNote range: ${previewNumber}`)

  if (isDryRun) {
    console.log('[FixStornoNumber] DRY RUN complete. No changes made.')
    process.exit(0)
  }

  const oldStorageKey = storno.pdfStorageKey

  const newStornoNumber = await db.transaction(async (tx) => {
    const generatedNumber = await generateNextStornoNumber(tx, storno.companyId, 'GS-20095')

    await tx
      .update(invoices)
      .set({
        invoiceNumber: generatedNumber,
        pdfStorageKey: null,
        pdfGeneratedAt: null,
      })
      .where(eq(invoices.id, STORNO_ID))

    await tx.insert(invoiceLogs).values([
      {
        invoiceId: CANCELLED_GS_ID,
        companyId: storno.companyId,
        action: 'edited',
        note: `Stornobeleg-Nummer auf ${generatedNumber} korrigiert (GoBD-Eindeutigkeit).`,
      },
      {
        invoiceId: STORNO_ID,
        companyId: storno.companyId,
        action: 'edited',
        note: `Stornonummer von GS-20095 auf eindeutige Belegnummer ${generatedNumber} geändert.`,
      },
    ])

    return generatedNumber
  })

  const { storageKey } = await regenerateInvoicePdf(STORNO_ID, storno.companyId)

  if (oldStorageKey && oldStorageKey !== storageKey) {
    await deleteDocument(oldStorageKey).catch(() => {})
  }

  const origGs = await db.query.invoices.findFirst({
    where: eq(invoices.id, CANCELLED_GS_ID),
  })
  const origPdfExists = origGs?.pdfStorageKey ? await documentExists(origGs.pdfStorageKey) : false
  const newPdfExists = await documentExists(storageKey)

  console.log('[FixStornoNumber] SUCCESS:')
  console.log(`  Storno ID: ${STORNO_ID}`)
  console.log(`  New Storno Number: ${newStornoNumber}`)
  console.log(`  cancelsInvoiceId preserved: ${CANCELLED_GS_ID}`)
  console.log(`  New Storno PDF key: ${storageKey} (exists=${newPdfExists})`)
  console.log(`  Original GS-20095 status=${origGs?.status}, pdfExists=${origPdfExists}`)

  process.exit(0)
}

main().catch((err) => {
  console.error('[FixStornoNumber] Fatal error:', err)
  process.exit(1)
})
