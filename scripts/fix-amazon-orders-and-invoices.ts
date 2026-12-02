import { db } from '../src/db/client'
import { eq, inArray } from 'drizzle-orm'
import { orders, orderItems } from '../src/db/schema/orders'
import { invoices, invoiceItems } from '../src/db/schema/invoices'
import { companies } from '../src/db/schema/companies'
import { vatSettings } from '../src/db/schema/vat-settings'
import { products, productMappings } from '../src/db/schema/products'
import { marketplaceIntegrations } from '../src/db/schema/integrations'
import { regenerateInvoicePdf } from '../src/lib/invoice-service'
import { get2LetterCountryCode } from '../src/lib/countries'
import { computeReconciledAmazonOrderItems } from '../src/lib/amazon-orders'

function normalizeSkuCandidates(rawSku: string): string[] {
  const skus = new Set<string>()
  const trimmed = rawSku.trim()
  if (!trimmed) return []
  skus.add(trimmed)
  const prefixMatch = trimmed.match(/^(?:AZ|AMZ|FBA|EB|OT)[-_](.+)$/i)
  if (prefixMatch?.[1]) skus.add(prefixMatch[1])
  const suffixMatch = trimmed.match(/^(.+)[-_](?:MP|FBA|MV|DE)$/i)
  if (suffixMatch?.[1]) skus.add(suffixMatch[1])
  if (prefixMatch?.[1]) {
    const combined = prefixMatch[1].match(/^(.+)[-_](?:MP|FBA|MV|DE)$/i)
    if (combined?.[1]) skus.add(combined[1])
  }
  return Array.from(skus)
}

async function main() {
  const isDryRun = process.argv.includes('--dry-run')
  console.log(
    `[FixAmazon] Starting Amazon order & invoice repair (${isDryRun ? 'DRY RUN' : 'LIVE'})...`
  )

  const allCompanies = await db.select().from(companies)
  const companyMap = new Map(allCompanies.map((c) => [c.id, c]))

  const allVat = await db.select().from(vatSettings)
  const vatByCompanyCountry = new Map<string, typeof vatSettings.$inferSelect>()
  for (const v of allVat) {
    vatByCompanyCountry.set(`${v.companyId}::${v.countryCode.toUpperCase()}`, v)
  }

  const allAmazonIntegrations = await db
    .select()
    .from(marketplaceIntegrations)
    .where(eq(marketplaceIntegrations.type, 'amazon'))

  const amazonOrders = await db.query.orders.findMany({
    where: eq(orders.marketplace, 'amazon'),
    with: { items: true },
  })

  const invoiceIds = amazonOrders
    .map((o) => o.invoiceId)
    .filter((id): id is string => Boolean(id))

  const allInvoices =
    invoiceIds.length > 0
      ? await db.query.invoices.findMany({
          where: inArray(invoices.id, invoiceIds),
          with: { items: true },
        })
      : []
  const invoiceMap = new Map(allInvoices.map((inv) => [inv.id, inv]))

  const catalogRatesByCompany = new Map<string, Record<string, number>>()
  async function getCatalogRatesForCompany(companyId: string): Promise<Record<string, number>> {
    const cached = catalogRatesByCompany.get(companyId)
    if (cached) return cached

    const rows = await db
      .select({
        sku: products.sku,
        taxRate: products.taxRate,
        mappingSku: productMappings.marketplaceSku,
        mappingProductId: productMappings.marketplaceProductId,
      })
      .from(products)
      .leftJoin(productMappings, eq(products.id, productMappings.productId))
      .where(eq(products.companyId, companyId))

    const map: Record<string, number> = {}
    for (const p of rows) {
      if (p.taxRate !== null && p.taxRate !== undefined) {
        const parsed = parseFloat(p.taxRate)
        if (Number.isFinite(parsed)) {
          if (p.sku) map[p.sku] = parsed
          if (p.mappingSku) map[p.mappingSku] = parsed
          if (p.mappingProductId) map[p.mappingProductId] = parsed
        }
      }
    }
    catalogRatesByCompany.set(companyId, map)
    return map
  }

  let ordersFixed = 0
  let invoicesFixed = 0
  let pdfErrors = 0
  let skippedCancelled = 0

  for (const order of amazonOrders) {
    const raw = (order.rawPayload as any) || {}
    const rawItems = raw.rawItems
    if (!Array.isArray(rawItems) || rawItems.length === 0) continue

    const rawTotal = parseFloat(raw.rawOrder?.OrderTotal?.Amount ?? order.totalAmount ?? '0')
    if (!Number.isFinite(rawTotal) || rawTotal <= 0) continue

    const invoice = order.invoiceId ? invoiceMap.get(order.invoiceId) : undefined
    const company = companyMap.get(order.companyId)

    let effectiveTaxRateSource: 'platform' | 'product' =
      (company?.taxRateSource as 'platform' | 'product') || 'platform'
    const integ = allAmazonIntegrations.find((i) => i.companyId === order.companyId && i.isActive)
    const metaSource = (integ?.metadata as any)?.taxRateSource
    if (metaSource && metaSource !== 'default') {
      effectiveTaxRateSource = metaSource
    }

    const shippingCountryCode = get2LetterCountryCode(
      order.shippingCountry || raw.rawOrder?.ShippingAddress?.CountryCode || 'DE'
    )
    const countryVat = vatByCompanyCountry.get(
      `${order.companyId}::${shippingCountryCode.toUpperCase()}`
    )

    let defaultVatRate = 0.19
    const isThirdCountry = countryVat?.vatType === 'third_country'
    const isOssCountry = countryVat?.vatType === 'oss'
    if (countryVat) {
      if (countryVat.vatType === 'below_threshold') defaultVatRate = 0.19
      else if (countryVat.vatType === 'third_country') defaultVatRate = 0.0
      else {
        const parsed = parseFloat(countryVat.vatRate)
        if (Number.isFinite(parsed)) defaultVatRate = parsed
      }
    }

    const orderItemsGross = order.items.reduce(
      (s, i) => s + parseFloat(i.unitPrice) * parseFloat(i.quantity) * (1 + parseFloat(i.taxRate)),
      0
    )
    const orderNeedsUpdate = Math.abs(orderItemsGross - rawTotal) > 0.02

    let invoiceNeedsUpdate = false
    if (invoice && invoice.status !== 'cancelled' && !invoice.isCreditNote) {
      const invItemsGross = invoice.items.reduce(
        (s, i) => s + parseFloat(i.unitPrice) * parseFloat(i.quantity) * (1 + parseFloat(i.taxRate)),
        0
      )
      const invTotal = parseFloat(invoice.totalAmount || '0')
      const invSub = parseFloat(invoice.subtotalAmount || '0')
      const invTax = parseFloat(invoice.taxAmount || '0')
      invoiceNeedsUpdate =
        Math.abs(invTotal - rawTotal) > 0.005 ||
        Math.abs(invItemsGross - rawTotal) > 0.02 ||
        Math.abs(invSub + invTax - rawTotal) > 0.005
    } else if (invoice && invoice.status === 'cancelled') {
      if (Math.abs(parseFloat(invoice.totalAmount || '0') - rawTotal) > 0.02) {
        skippedCancelled++
      }
    }

    if (!orderNeedsUpdate && !invoiceNeedsUpdate) continue

    const productTaxRatesBySku = await getCatalogRatesForCompany(order.companyId)
    const reconciled = computeReconciledAmazonOrderItems(order, {
      defaultVatRate,
      isThirdCountry,
      isOssCountry,
      effectiveTaxRateSource,
      productTaxRatesBySku,
      normalizeSku: normalizeSkuCandidates,
      force: true,
    })

    if (!reconciled) {
      console.warn(
        `[FixAmazon] Could not reconcile ${order.marketplaceOrderId} (${company?.name}): rawTotal=${rawTotal}`
      )
      continue
    }

    const lineSummary = reconciled.items
      .map((i) => `${i.sku} x${i.quantity} gross=${(i.grossUnit * i.quantity).toFixed(2)} (${(i.taxRate * 100).toFixed(0)}%)`)
      .join(' | ')

    console.log(
      `[${company?.name || order.companyId}] ${order.marketplaceOrderId}` +
        (invoice ? ` | Inv ${invoice.invoiceNumber} (${invoice.totalAmount} -> ${reconciled.totalAmount.toFixed(2)})` : ' | (no inv)') +
        ` | Net=${reconciled.subtotalAmount.toFixed(2)} Tax=${reconciled.taxAmount.toFixed(2)}` +
        ` | Lines: ${lineSummary}`
    )

    if (isDryRun) {
      if (orderNeedsUpdate) ordersFixed++
      if (invoiceNeedsUpdate) invoicesFixed++
      continue
    }

    if (orderNeedsUpdate) {
      await db.transaction(async (tx) => {
        await tx.delete(orderItems).where(eq(orderItems.orderId, order.id))
        await tx.insert(orderItems).values(
          reconciled.items.map((item, idx) => ({
            orderId: order.id,
            companyId: order.companyId,
            position: String(idx),
            sku: item.sku,
            asin: item.asin || null,
            title: item.title,
            quantity: item.quantity.toFixed(2),
            unitPrice: item.netUnit.toFixed(4),
            taxRate: item.taxRate.toFixed(4),
          }))
        )
        await tx
          .update(orders)
          .set({
            subtotalAmount: reconciled.subtotalAmount.toFixed(2),
            taxAmount: reconciled.taxAmount.toFixed(2),
            totalAmount: reconciled.totalAmount.toFixed(2),
          })
          .where(eq(orders.id, order.id))
      })
      ordersFixed++
    }

    if (invoiceNeedsUpdate && invoice) {
      const avgTaxRate =
        reconciled.subtotalAmount !== 0
          ? reconciled.taxAmount / reconciled.subtotalAmount
          : 0

      await db.transaction(async (tx) => {
        await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, invoice.id))
        await tx.insert(invoiceItems).values(
          reconciled.items.map((item, idx) => ({
            invoiceId: invoice.id,
            companyId: order.companyId,
            position: String(idx + 1),
            sku: item.sku,
            description: item.title || 'Produkt',
            quantity: item.quantity.toFixed(2),
            unitPrice: item.netUnit.toFixed(4),
            taxRate: item.taxRate.toFixed(4),
            lineTotal: (item.netUnit * item.quantity).toFixed(2),
          }))
        )
        await tx
          .update(invoices)
          .set({
            subtotalAmount: reconciled.subtotalAmount.toFixed(2),
            taxAmount: reconciled.taxAmount.toFixed(2),
            totalAmount: reconciled.totalAmount.toFixed(2),
            taxRate: avgTaxRate.toFixed(4),
          })
          .where(eq(invoices.id, invoice.id))
      })

      try {
        await regenerateInvoicePdf(invoice.id, order.companyId)
        invoicesFixed++
      } catch (err) {
        pdfErrors++
        console.error(
          `[FixAmazon] Updated DB for invoice ${invoice.invoiceNumber}, PDF regen failed:`,
          err
        )
      }
    }
  }

  console.log(
    `\n[FixAmazon] Done (${isDryRun ? 'DRY RUN' : 'LIVE'}): ordersFixed=${ordersFixed}, invoicesFixed=${invoicesFixed}, skippedCancelled=${skippedCancelled}, pdfErrors=${pdfErrors}`
  )
  process.exit(0)
}

main().catch((err) => {
  console.error('[FixAmazon] Fatal error:', err)
  process.exit(1)
})
