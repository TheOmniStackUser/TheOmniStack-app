import { db } from '../src/db/client'
import { eq, and, inArray, gte, isNull, sql } from 'drizzle-orm'
import { orders } from '../src/db/schema/orders'
import { invoices, invoiceItems } from '../src/db/schema/invoices'
import { marketplaceIntegrations } from '../src/db/schema/integrations'
import { createInvoiceForOrder, regenerateInvoicePdf } from '../src/lib/invoice-service'
import { calculateGrossAnchoredTotals } from '../src/lib/invoice-totals'

const DOWNLOADED_PDF_MARKETPLACES = new Set(['otto', 'aboutyou'])
const LEIS_COMPANY_ID = '3c8718d2-8738-4239-9481-56b6b16b85fb'
const LEIS_LIMANGO_INTEGRATION_ID = '6f52e80b-684c-4bcd-b20c-dfdbfdbdd7e7'

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
) {
  let cursor = 0
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++
      await worker(items[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()))
}

async function main() {
  const isDryRun = process.argv.includes('--dry-run')
  const skipPdf = process.argv.includes('--skip-pdf')
  console.log(
    `[FixRoundingAndLimango] Starting (${isDryRun ? 'DRY RUN' : 'LIVE'}, skipPdf=${skipPdf})...`
  )

  // ─── PART 1: Fix cent rounding (0.005 - 0.05) across ALL marketplaces & accounts ───
  const driftedRows = await db.execute(sql`
    SELECT
      i.id AS invoice_id,
      i.company_id,
      i.invoice_number,
      i.total_amount AS inv_total,
      i.subtotal_amount AS inv_sub,
      i.tax_amount AS inv_tax,
      o.id AS order_id,
      o.marketplace,
      o.total_amount AS ord_total,
      o.subtotal_amount AS ord_sub,
      o.tax_amount AS ord_tax
    FROM invoices i
    JOIN orders o ON o.invoice_id = i.id
    WHERE i.status != 'cancelled'
      AND i.is_credit_note = false
      AND o.marketplace != 'manual'
      AND COALESCE(o.total_amount::numeric, 0) > 0
      AND (
        ABS(COALESCE(o.total_amount::numeric, 0) - COALESCE(i.total_amount::numeric, 0)) BETWEEN 0.005 AND 0.05
        OR (
          ABS(COALESCE(o.total_amount::numeric, 0) - COALESCE(i.total_amount::numeric, 0)) <= 0.05
          AND ABS((COALESCE(i.subtotal_amount::numeric, 0) + COALESCE(i.tax_amount::numeric, 0)) - COALESCE(o.total_amount::numeric, 0)) > 0.005
        )
      )
    ORDER BY o.marketplace, i.created_at DESC
  `)

  console.log(`[Part 1] Found ${driftedRows.length} invoices with cent-rounding drift across all accounts.`)

  const invIds = driftedRows.map((r: any) => r.invoice_id as string)
  const itemsByInvoiceId = new Map<string, Array<typeof invoiceItems.$inferSelect>>()

  // Fetch invoice_items in chunks of 500
  for (let i = 0; i < invIds.length; i += 500) {
    const chunk = invIds.slice(i, i + 500)
    const rows = await db
      .select()
      .from(invoiceItems)
      .where(inArray(invoiceItems.invoiceId, chunk))
    for (const row of rows) {
      const list = itemsByInvoiceId.get(row.invoiceId) || []
      list.push(row)
      itemsByInvoiceId.set(row.invoiceId, list)
    }
  }

  let dbUpdatedCount = 0
  const pdfsToRegenerate: Array<{ invoiceId: string; companyId: string; invoiceNumber: string; marketplace: string }> = []
  const byMarketplace: Record<string, { db: number; pdf: number }> = {}

  await runWithConcurrency(Array.from(driftedRows), 15, async (row: any) => {
    const invoiceId = row.invoice_id as string
    const companyId = row.company_id as string
    const orderId = row.order_id as string
    const marketplace = String(row.marketplace || '').toLowerCase()
    const targetGross = parseFloat(row.ord_total)
    const items = itemsByInvoiceId.get(invoiceId) || []

    if (!Number.isFinite(targetGross) || targetGross <= 0 || items.length === 0) return

    const anchored = calculateGrossAnchoredTotals(items, { targetGrossTotal: targetGross })
    if (Math.abs(anchored.totalAmount - targetGross) > 0.005) {
      // Fallback: derive from weighted average rate if item-level gross differed slightly > 0.05
      const rawSub = items.reduce((s, it) => s + parseFloat(it.unitPrice) * parseFloat(it.quantity), 0)
      const rawTax = items.reduce((s, it) => s + parseFloat(it.unitPrice) * parseFloat(it.quantity) * parseFloat(it.taxRate), 0)
      const effRate = rawSub > 0 ? rawTax / rawSub : 0.19
      const net = Math.round((targetGross / (1 + effRate)) * 100) / 100
      const tax = Math.round((targetGross - net) * 100) / 100
      anchored.subtotalAmount = net
      anchored.taxAmount = tax
      anchored.totalAmount = Math.round(targetGross * 100) / 100
      anchored.averageTaxRate = net > 0 ? tax / net : 0
    }

    if (!byMarketplace[marketplace]) byMarketplace[marketplace] = { db: 0, pdf: 0 }
    byMarketplace[marketplace].db++

    const isDownloadedPdf = DOWNLOADED_PDF_MARKETPLACES.has(marketplace)
    if (!isDownloadedPdf) {
      byMarketplace[marketplace].pdf++
      pdfsToRegenerate.push({
        invoiceId,
        companyId,
        invoiceNumber: row.invoice_number,
        marketplace,
      })
    }

    if (!isDryRun) {
      await db
        .update(invoices)
        .set({
          subtotalAmount: anchored.subtotalAmount.toFixed(2),
          taxAmount: anchored.taxAmount.toFixed(2),
          totalAmount: anchored.totalAmount.toFixed(2),
          taxRate: anchored.averageTaxRate.toFixed(4),
        })
        .where(eq(invoices.id, invoiceId))

      await db
        .update(orders)
        .set({
          subtotalAmount: anchored.subtotalAmount.toFixed(2),
          taxAmount: anchored.taxAmount.toFixed(2),
          totalAmount: anchored.totalAmount.toFixed(2),
        })
        .where(eq(orders.id, orderId))
    }

    dbUpdatedCount++
  })

  console.log(`[Part 1] DB updates (${isDryRun ? 'DRY RUN' : 'LIVE'}): ${dbUpdatedCount}`)
  console.log(`[Part 1] Breakdown by marketplace:`, JSON.stringify(byMarketplace, null, 2))

  let pdfRegenerated = 0
  let pdfErrors = 0
  if (!isDryRun && !skipPdf && pdfsToRegenerate.length > 0) {
    console.log(`[Part 1] Regenerating ${pdfsToRegenerate.length} locally-generated PDFs (concurrency=6)...`)
    await runWithConcurrency(pdfsToRegenerate, 6, async (item, idx) => {
      try {
        await regenerateInvoicePdf(item.invoiceId, item.companyId)
        pdfRegenerated++
        if (pdfRegenerated % 50 === 0 || pdfRegenerated === pdfsToRegenerate.length) {
          console.log(`[Part 1] PDF progress: ${pdfRegenerated}/${pdfsToRegenerate.length}`)
        }
      } catch (err) {
        pdfErrors++
        console.error(`[Part 1] PDF regen failed for ${item.invoiceNumber} (${item.marketplace}):`, err)
      }
    })
  }

  // ─── PART 2: Fix Leis & Leis GbR Limango integration & generate Sep-Dec missing invoices ───
  const [limangoInteg] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(eq(marketplaceIntegrations.id, LEIS_LIMANGO_INTEGRATION_ID))
    .limit(1)

  if (limangoInteg) {
    const meta = ((limangoInteg.metadata as any) || {})
    console.log(
      `[Part 2] Leis & Leis Limango integration current: autoInvoice=${limangoInteg.autoInvoice}, downloadInvoice=${meta.downloadInvoice}, uploadInvoice=${limangoInteg.uploadInvoice}`
    )
    if (!isDryRun && (!limangoInteg.autoInvoice || meta.downloadInvoice)) {
      await db
        .update(marketplaceIntegrations)
        .set({
          autoInvoice: true,
          metadata: {
            ...meta,
            downloadInvoice: false,
            autoInvoiceEnabledAt: meta.autoInvoiceEnabledAt || new Date().toISOString(),
          },
          updatedAt: new Date(),
        })
        .where(eq(marketplaceIntegrations.id, LEIS_LIMANGO_INTEGRATION_ID))
      console.log(`[Part 2] Updated Leis & Leis Limango integration -> autoInvoice=true, downloadInvoice=false`)
    }
  }

  // Generate missing invoices for Leis & Leis shipped Limango orders from Sep 1, 2026 onwards
  const missingLimangoOrders = await db.query.orders.findMany({
    where: and(
      eq(orders.companyId, LEIS_COMPANY_ID),
      eq(orders.marketplace, 'limango'),
      eq(orders.status, 'shipped'),
      isNull(orders.invoiceId),
      eq(orders.isArchived, false),
      gte(orders.marketplacePurchaseDate, new Date('2026-09-01T00:00:00Z'))
    ),
    orderBy: (o, { asc }) => [asc(o.marketplacePurchaseDate)],
  })

  console.log(`[Part 2] Found ${missingLimangoOrders.length} uninvoiced shipped Limango orders (Sep 2026+) for Leis & Leis GbR:`)
  let limangoInvoicesCreated = 0
  for (const ord of missingLimangoOrders) {
    console.log(
      `  - ${ord.marketplaceOrderId} | ${ord.marketplacePurchaseDate?.toISOString().slice(0, 10)} | ${ord.buyerName} | ${ord.totalAmount} EUR`
    )
    if (!isDryRun) {
      const res = await createInvoiceForOrder(ord.id, LEIS_COMPANY_ID)
      if (res && 'invoiceNumber' in res) {
        console.log(`    -> Created invoice ${res.invoiceNumber}`)
        limangoInvoicesCreated++
      } else {
        console.log(`    -> Skipped:`, res)
      }
    }
  }

  console.log(
    `\n[FixRoundingAndLimango] Complete (${isDryRun ? 'DRY RUN' : 'LIVE'}): dbUpdated=${dbUpdatedCount}, pdfRegenerated=${pdfRegenerated}, pdfErrors=${pdfErrors}, limangoInvoicesCreated=${limangoInvoicesCreated}`
  )
  process.exit(0)
}

main().catch((err) => {
  console.error('[FixRoundingAndLimango] Fatal error:', err)
  process.exit(1)
})
