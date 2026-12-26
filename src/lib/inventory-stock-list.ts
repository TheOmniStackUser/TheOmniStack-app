import Papa from 'papaparse'
import { generateExcelBuffer, decodeExcelString, ExcelColumnDef } from '@/lib/excel'

export type StockListExportItem = {
  sku: string
  title: string
  color?: string | null
  size?: string | null
  ean?: string | null
  storageLocation?: string | null
  currentStock: number | string | null | undefined
}

export type StockListCatalogProduct = {
  id: string
  sku: string
  title: string
  color: string | null
  size: string | null
  ean: string | null
  storageLocation: string | null
  currentStock: number | string | null | undefined
  mappedSkusList: string[]
  mappedEansList?: string[]
}

export type StockListPreviewItem = {
  productId: string
  sku: string
  matchedVia: 'main_sku' | 'mapped_sku' | 'ean'
  uploadedIdentifier: string
  title: string
  color: string | null
  size: string | null
  ean: string | null
  storageLocation: string | null
  oldStock: number
  newStock: number | null
  delta: number
  stockChanged: boolean
}

export type StockListInvalidRow = {
  identifier: string
  rawValue: string
}

export type StockListPreviewResult = {
  totalRowsInFile: number
  matchedCount: number
  changedStockCount: number
  unchangedCount: number
  totalDelta: number
  skippedEmptyStockRows: number
  notFoundSkus: string[]
  duplicateSkus: string[]
  invalidStockRows: StockListInvalidRow[]
  usedColumnName: string
  items: StockListPreviewItem[]
}

export type ParsedStockValue =
  | { status: 'empty' }
  | { status: 'valid'; value: number }
  | { status: 'invalid'; raw: string }

const MAX_SAFE_STOCK = 1_000_000_000

/**
 * Parses a stock cell value into a non-negative integer.
 * Properly handles German/English thousands separators ("1.200", "1,200", "1 200"),
 * exact-integer decimals ("12,00", "12.00"), and optional unit suffixes ("12 Stk.", "12 Stück").
 * Rejects negative numbers and non-integer decimals so typos are surfaced instead of silently mangled.
 */
export function parseStockInteger(raw: string | number | null | undefined): ParsedStockValue {
  if (raw === null || raw === undefined) return { status: 'empty' }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_SAFE_STOCK) {
      return { status: 'invalid', raw: String(raw) }
    }
    if (Math.abs(raw - Math.round(raw)) > 1e-6) {
      return { status: 'invalid', raw: String(raw) }
    }
    return { status: 'valid', value: Math.round(raw) }
  }

  const original = String(raw).trim()
  if (!original || original === '-') return { status: 'empty' }

  // Strip optional trailing German/English unit labels like "Stk.", "Stück", "pcs"
  let str = original
    .replace(/\s*(st[üu]ck|stk\.?|pcs\.?)$/i, '')
    .replace(/[\u00A0\u202F\s]/g, '')
    .trim()

  if (!str || str === '-') return { status: 'empty' }

  // Reject negative values explicitly
  if (str.startsWith('-')) {
    return { status: 'invalid', raw: original }
  }

  // Strip optional leading '+'
  if (str.startsWith('+')) {
    str = str.slice(1)
  }

  let normalized: string
  if (/^\d+$/.test(str)) {
    normalized = str
  } else if (/^\d{1,3}(\.\d{3})+$/.test(str)) {
    // German thousands separator without decimals: e.g. "1.200" or "12.345"
    normalized = str.replace(/\./g, '')
  } else if (/^\d{1,3}(,\d{3})+$/.test(str)) {
    // English thousands separator without decimals: e.g. "1,200" or "12,345"
    normalized = str.replace(/,/g, '')
  } else if (/^\d{1,3}(\.\d{3})*,\d+$/.test(str)) {
    // German format with decimals: e.g. "1.200,00" or "12,00"
    normalized = str.replace(/\./g, '').replace(',', '.')
  } else if (/^\d{1,3}(,\d{3})*\.\d+$/.test(str)) {
    // English format with decimals: e.g. "1,200.00" or "12.00"
    normalized = str.replace(/,/g, '')
  } else if (/^\d+[.,]\d+$/.test(str)) {
    normalized = str.replace(',', '.')
  } else {
    return { status: 'invalid', raw: original }
  }

  const num = Number(normalized)
  if (!Number.isFinite(num) || num < 0 || num > MAX_SAFE_STOCK) {
    return { status: 'invalid', raw: original }
  }
  if (Math.abs(num - Math.round(num)) > 1e-6) {
    return { status: 'invalid', raw: original }
  }

  return { status: 'valid', value: Math.round(num) }
}

export const STOCK_LIST_EXCEL_COLUMNS: ExcelColumnDef[] = [
  { header: 'SKU', key: 'sku', width: 24, type: 'string' },
  { header: 'Titel', key: 'title', width: 40, type: 'string' },
  { header: 'Farbe', key: 'color', width: 15, type: 'string' },
  { header: 'Größe', key: 'size', width: 12, type: 'string' },
  { header: 'EAN', key: 'ean', width: 18, type: 'string' },
  { header: 'Lagerort', key: 'storageLocation', width: 16, type: 'string' },
  { header: 'Bestand', key: 'stock', width: 14, type: 'integer' },
]

export function buildStockListExcelBuffer(items: StockListExportItem[]): Buffer {
  const rows = items.map(p => ({
    sku: p.sku,
    title: p.title,
    color: p.color || '',
    size: p.size || '',
    ean: p.ean || '',
    storageLocation: p.storageLocation || '',
    stock: Math.max(0, Math.round(Number(p.currentStock || 0))),
  }))

  return generateExcelBuffer({
    sheetName: 'Bestandsliste',
    columns: STOCK_LIST_EXCEL_COLUMNS,
    rows,
  })
}

export function buildStockListCsv(items: StockListExportItem[]): string {
  const csvRows = items.map(p => ({
    SKU: p.sku,
    Titel: p.title,
    Farbe: p.color || '',
    'Größe': p.size || '',
    EAN: p.ean || '',
    Lagerort: p.storageLocation || '',
    Bestand: String(Math.max(0, Math.round(Number(p.currentStock || 0)))),
  }))

  const csvBody =
    csvRows.length > 0
      ? Papa.unparse(csvRows, { quotes: true, delimiter: ';' })
      : '"SKU";"Titel";"Farbe";"Größe";"EAN";"Lagerort";"Bestand"'

  return '\uFEFF' + csvBody
}

const SKU_HEADER_CANDIDATES = [
  'SKU',
  'Haupt-SKU',
  'Zusammengefasste SKU',
  'Artikelnummer',
  'Art.-Nr.',
  'ArtNr',
  'Product SKU',
]

const EAN_HEADER_CANDIDATES = ['EAN', 'GTIN', 'Barcode', 'EAN / GTIN']

const EXPLICIT_NEW_STOCK_HEADERS = [
  'Neuer Bestand',
  'Ist-Bestand',
  'Zählbestand',
  'Bestand (Neu)',
  'New Stock',
]

const GENERAL_STOCK_HEADERS = [
  'Bestand',
  'Aktueller Bestand',
  'Lagerbestand',
  'Menge',
  'Stock',
  'Qty',
  'Quantity',
]

export function parseStockListUploadRows(
  rawRows: Record<string, string>[],
  catalogProducts: StockListCatalogProduct[]
): StockListPreviewResult {
  if (rawRows.length === 0) {
    throw new Error('Die hochgeladene Datei enthält keine Datenzeilen.')
  }

  const normalizeKey = (val: string) => decodeExcelString(val).trim().toLowerCase()
  const foldUmlauts = (val: string) =>
    normalizeKey(val)
      .replace(/ä/g, 'ae')
      .replace(/ö/g, 'oe')
      .replace(/ü/g, 'ue')
      .replace(/ß/g, 'ss')

  // Inspect headers across all rows (in case first row has sparse keys)
  const headerKeys = Array.from(new Set(rawRows.flatMap(r => Object.keys(r))))
  const findHeader = (candidates: string[]): string | undefined => {
    for (const cand of candidates) {
      const normCand = normalizeKey(cand)
      const match = headerKeys.find(k => normalizeKey(k) === normCand)
      if (match !== undefined) return match
    }
    return undefined
  }

  const skuHeader = findHeader(SKU_HEADER_CANDIDATES)
  const mappedSkusHeader = findHeader(['Zusammengefasste SKUs'])
  const eanHeader = findHeader(EAN_HEADER_CANDIDATES)
  if (!skuHeader && !mappedSkusHeader && !eanHeader) {
    throw new Error(
      'Keine gültige SKU- oder EAN-Spalte gefunden. Erwartete Spalte: „SKU“ (oder „Artikelnummer“ / „EAN“).'
    )
  }

  const explicitStockHeader = findHeader(EXPLICIT_NEW_STOCK_HEADERS)
  const generalStockHeader = findHeader(GENERAL_STOCK_HEADERS)
  const stockHeader = explicitStockHeader || generalStockHeader

  if (!stockHeader) {
    throw new Error(
      'Keine Bestandsspalte gefunden. Erwartete Spalte: „Bestand“ (oder „Aktueller Bestand“ / „Neuer Bestand“ / „Menge“).'
    )
  }

  // Build lookup indexes
  const mainSkuMap = new Map<string, StockListCatalogProduct>()
  const mappedSkuMap = new Map<string, StockListCatalogProduct>()
  const foldedSkuMap = new Map<string, StockListCatalogProduct | null>()
  const eanMap = new Map<string, StockListCatalogProduct | null>()

  const registerUnique = (
    map: Map<string, StockListCatalogProduct | null>,
    key: string,
    prod: StockListCatalogProduct
  ) => {
    if (!key) return
    const existing = map.get(key)
    if (existing === undefined) {
      map.set(key, prod)
    } else if (existing !== null && existing.id !== prod.id) {
      map.set(key, null) // Ambiguous
    }
  }

  for (const prod of catalogProducts) {
    mainSkuMap.set(normalizeKey(prod.sku), prod)
    registerUnique(foldedSkuMap, foldUmlauts(prod.sku), prod)

    for (const mSku of prod.mappedSkusList) {
      const norm = normalizeKey(mSku)
      if (!mappedSkuMap.has(norm)) {
        mappedSkuMap.set(norm, prod)
      }
      registerUnique(foldedSkuMap, foldUmlauts(mSku), prod)
    }

    if (prod.ean) {
      registerUnique(eanMap, normalizeKey(prod.ean), prod)
    }
    for (const mEan of prod.mappedEansList || []) {
      registerUnique(eanMap, normalizeKey(mEan), prod)
    }
  }

  const previewItemsMap = new Map<string, StockListPreviewItem>()
  const seenProductIds = new Set<string>()
  const duplicateSkus: string[] = []
  const notFoundSkus: string[] = []
  const invalidStockRows: StockListInvalidRow[] = []
  let skippedEmptyStockRows = 0

  for (const row of rawRows) {
    const rawSku = skuHeader && row[skuHeader] ? decodeExcelString(row[skuHeader]).trim() : ''
    const rawEan = eanHeader && row[eanHeader] ? decodeExcelString(row[eanHeader]).trim() : ''

    const lowerSku = rawSku.toLowerCase()
    if (lowerSku === 'gesamt' || lowerSku === 'summe' || lowerSku === 'gesamt / summe') {
      continue
    }
    if (!rawSku && !rawEan) {
      continue
    }

    let matchedProd: StockListCatalogProduct | undefined
    let matchedVia: 'main_sku' | 'mapped_sku' | 'ean' = 'main_sku'
    let uploadedIdentifier = rawSku || rawEan

    if (rawSku) {
      const normSku = normalizeKey(rawSku)
      matchedProd = mainSkuMap.get(normSku)
      matchedVia = 'main_sku'

      if (!matchedProd) {
        matchedProd = mappedSkuMap.get(normSku)
        matchedVia = 'mapped_sku'
      }

      if (!matchedProd && mappedSkusHeader && row[mappedSkusHeader]) {
        const parts = decodeExcelString(row[mappedSkusHeader])
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
        for (const part of parts) {
          const normPart = normalizeKey(part)
          matchedProd = mainSkuMap.get(normPart) || mappedSkuMap.get(normPart)
          if (matchedProd) {
            matchedVia = 'mapped_sku'
            uploadedIdentifier = part
            break
          }
        }
      }

      if (!matchedProd) {
        const foldedMatch = foldedSkuMap.get(foldUmlauts(rawSku))
        if (foldedMatch) {
          matchedProd = foldedMatch
          matchedVia = normalizeKey(foldedMatch.sku) === normSku ? 'main_sku' : 'mapped_sku'
        }
      }
    }

    if (!matchedProd && rawEan) {
      const eanMatch = eanMap.get(normalizeKey(rawEan))
      if (eanMatch) {
        matchedProd = eanMatch
        matchedVia = 'ean'
        uploadedIdentifier = rawEan
      }
    }

    if (!matchedProd) {
      const label = rawSku || `EAN:${rawEan}`
      if (!notFoundSkus.includes(label)) {
        notFoundSkus.push(label)
      }
      continue
    }

    if (seenProductIds.has(matchedProd.id)) {
      if (!duplicateSkus.includes(matchedProd.sku)) {
        duplicateSkus.push(matchedProd.sku)
      }
    } else {
      seenProductIds.add(matchedProd.id)
    }

    const rawStockCell = row[stockHeader]
    const parsedStock = parseStockInteger(rawStockCell)

    if (parsedStock.status === 'invalid') {
      invalidStockRows.push({
        identifier: matchedProd.sku,
        rawValue: parsedStock.raw,
      })
      continue
    }

    const oldStock = Math.max(0, Math.round(Number(matchedProd.currentStock || 0)))

    if (parsedStock.status === 'empty') {
      skippedEmptyStockRows++
      previewItemsMap.set(matchedProd.id, {
        productId: matchedProd.id,
        sku: matchedProd.sku,
        matchedVia,
        uploadedIdentifier,
        title: matchedProd.title,
        color: matchedProd.color,
        size: matchedProd.size,
        ean: matchedProd.ean,
        storageLocation: matchedProd.storageLocation,
        oldStock,
        newStock: null,
        delta: 0,
        stockChanged: false,
      })
      continue
    }

    const newStock = parsedStock.value
    const delta = newStock - oldStock
    const stockChanged = newStock !== oldStock

    previewItemsMap.set(matchedProd.id, {
      productId: matchedProd.id,
      sku: matchedProd.sku,
      matchedVia,
      uploadedIdentifier,
      title: matchedProd.title,
      color: matchedProd.color,
      size: matchedProd.size,
      ean: matchedProd.ean,
      storageLocation: matchedProd.storageLocation,
      oldStock,
      newStock,
      delta,
      stockChanged,
    })
  }

  const items = Array.from(previewItemsMap.values()).sort((a, b) => {
    if (a.stockChanged !== b.stockChanged) return a.stockChanged ? -1 : 1
    return a.sku.localeCompare(b.sku, 'de')
  })

  const changedItems = items.filter(i => i.stockChanged)
  const changedStockCount = changedItems.length
  const unchangedCount = items.length - changedStockCount
  const totalDelta = changedItems.reduce((sum, i) => sum + i.delta, 0)

  return {
    totalRowsInFile: rawRows.length,
    matchedCount: items.length,
    changedStockCount,
    unchangedCount,
    totalDelta,
    skippedEmptyStockRows,
    notFoundSkus,
    duplicateSkus,
    invalidStockRows,
    usedColumnName: stockHeader,
    items,
  }
}
