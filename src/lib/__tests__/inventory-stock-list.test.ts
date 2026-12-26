import test from 'node:test'
import assert from 'node:assert/strict'
import Papa from 'papaparse'
import { parseExcelBuffer } from '@/lib/excel'
import {
  parseStockInteger,
  buildStockListExcelBuffer,
  buildStockListCsv,
  parseStockListUploadRows,
  type StockListCatalogProduct,
} from '@/lib/inventory-stock-list'

const SAMPLE_CATALOG: StockListCatalogProduct[] = [
  {
    id: 'prod-1',
    sku: 'JACKET-BLK-M',
    title: 'Outdoor Regenjacke',
    color: 'Schwarz',
    size: 'M',
    ean: '4260000000011',
    storageLocation: 'A-01',
    currentStock: 12,
    mappedSkusList: ['OTTO-JACKET-BLK-M'],
    mappedEansList: ['4260000000011'],
  },
  {
    id: 'prod-2',
    sku: 'SHOE-GRÜN-42',
    title: 'Wanderschuhe',
    color: 'Grün',
    size: '42',
    ean: '4260000000028',
    storageLocation: 'B-04',
    currentStock: 5,
    mappedSkusList: ['AMZ-SHOE-42'],
    mappedEansList: ['4260000000028'],
  },
  {
    id: 'prod-3',
    sku: 'CAP-RED-OS',
    title: 'Baseball Cap',
    color: 'Rot',
    size: 'One Size',
    ean: '4260000000035',
    storageLocation: null,
    currentStock: 0,
    mappedSkusList: [],
    mappedEansList: [],
  },
]

test('parseStockInteger handles valid integers, thousands separators, decimals, and rejects invalid values', () => {
  assert.deepEqual(parseStockInteger(0), { status: 'valid', value: 0 })
  assert.deepEqual(parseStockInteger('0'), { status: 'valid', value: 0 })
  assert.deepEqual(parseStockInteger('42'), { status: 'valid', value: 42 })
  assert.deepEqual(parseStockInteger('1.200'), { status: 'valid', value: 1200 })
  assert.deepEqual(parseStockInteger('12.345'), { status: 'valid', value: 12345 })
  assert.deepEqual(parseStockInteger('1,200'), { status: 'valid', value: 1200 })
  assert.deepEqual(parseStockInteger('1 200'), { status: 'valid', value: 1200 })
  assert.deepEqual(parseStockInteger('12,00'), { status: 'valid', value: 12 })
  assert.deepEqual(parseStockInteger('1.200,00'), { status: 'valid', value: 1200 })
  assert.deepEqual(parseStockInteger('15 Stk.'), { status: 'valid', value: 15 })
  assert.deepEqual(parseStockInteger('7 Stück'), { status: 'valid', value: 7 })

  assert.deepEqual(parseStockInteger(''), { status: 'empty' })
  assert.deepEqual(parseStockInteger('   '), { status: 'empty' })
  assert.deepEqual(parseStockInteger('-'), { status: 'empty' })
  assert.deepEqual(parseStockInteger(null), { status: 'empty' })

  assert.equal(parseStockInteger('-5').status, 'invalid')
  assert.equal(parseStockInteger(-1).status, 'invalid')
  assert.equal(parseStockInteger('12,5').status, 'invalid')
  assert.equal(parseStockInteger('12.5').status, 'invalid')
  assert.equal(parseStockInteger('abc').status, 'invalid')
})

test('Excel stock list export -> edit -> re-upload roundtrip detects exact changes only', () => {
  const xlsxBuf = buildStockListExcelBuffer(SAMPLE_CATALOG)
  const parsedRows = parseExcelBuffer(xlsxBuf)

  assert.equal(parsedRows.length, 3)
  // Lean export should only have stock list columns (no prices)
  assert.deepEqual(Object.keys(parsedRows[0]), [
    'SKU',
    'Titel',
    'Farbe',
    'Größe',
    'EAN',
    'Lagerort',
    'Bestand',
  ])

  // Simulate user editing stock values in Excel
  parsedRows[0].Bestand = '20' // 12 -> 20 (+8)
  parsedRows[1].Bestand = '0' // 5 -> 0 (-5)
  parsedRows[2].Bestand = '0' // unchanged

  const preview = parseStockListUploadRows(parsedRows, SAMPLE_CATALOG)

  assert.equal(preview.matchedCount, 3)
  assert.equal(preview.changedStockCount, 2)
  assert.equal(preview.unchangedCount, 1)
  assert.equal(preview.totalDelta, 3)
  assert.equal(preview.usedColumnName, 'Bestand')
  assert.equal(preview.notFoundSkus.length, 0)
  assert.equal(preview.invalidStockRows.length, 0)

  const changedBySku = new Map(preview.items.map(i => [i.sku, i]))
  assert.equal(changedBySku.get('JACKET-BLK-M')?.newStock, 20)
  assert.equal(changedBySku.get('JACKET-BLK-M')?.delta, 8)
  assert.equal(changedBySku.get('SHOE-GRÜN-42')?.newStock, 0)
  assert.equal(changedBySku.get('SHOE-GRÜN-42')?.delta, -5)
  assert.equal(changedBySku.get('CAP-RED-OS')?.stockChanged, false)
})

test('CSV stock list export -> edit -> re-upload roundtrip works with German semicolons and BOM', () => {
  const csvWithBom = buildStockListCsv(SAMPLE_CATALOG)
  assert.equal(csvWithBom.startsWith('\uFEFF'), true)

  const parsed = Papa.parse<Record<string, string>>(csvWithBom.replace(/^\uFEFF/, ''), {
    header: true,
    skipEmptyLines: true,
  })
  assert.equal(parsed.data.length, 3)

  parsed.data[2].Bestand = '1.200' // 0 -> 1200

  const preview = parseStockListUploadRows(parsed.data, SAMPLE_CATALOG)
  assert.equal(preview.changedStockCount, 1)
  assert.equal(preview.totalDelta, 1200)
  assert.equal(preview.items[0].sku, 'CAP-RED-OS')
  assert.equal(preview.items[0].newStock, 1200)
})

test('parseStockListUploadRows matches mapped SKUs, umlaut-folded SKUs, EANs, skips summary rows, and reports warnings', () => {
  const rows: Record<string, string>[] = [
    // Match via mapped marketplace SKU
    { SKU: 'OTTO-JACKET-BLK-M', Bestand: '15' },
    // Match via umlaut folding (Gruen -> Grün)
    { SKU: 'SHOE-GRUEN-42', Bestand: '8' },
    // Match via EAN when SKU is empty
    { SKU: '', EAN: '4260000000035', Bestand: '3' },
    // Duplicate SKU (last row wins)
    { SKU: 'JACKET-BLK-M', Bestand: '18' },
    // Summary row should be skipped
    { SKU: 'GESAMT / SUMME', Bestand: '999' },
    // Unknown SKU
    { SKU: 'DOES-NOT-EXIST', Bestand: '10' },
  ]

  const preview = parseStockListUploadRows(rows, SAMPLE_CATALOG)

  assert.equal(preview.matchedCount, 3)
  assert.equal(preview.changedStockCount, 3)
  assert.deepEqual(preview.duplicateSkus, ['JACKET-BLK-M'])
  assert.deepEqual(preview.notFoundSkus, ['DOES-NOT-EXIST'])

  const byId = new Map(preview.items.map(i => [i.productId, i]))
  assert.equal(byId.get('prod-1')?.newStock, 18)
  assert.equal(byId.get('prod-2')?.newStock, 8)
  assert.equal(byId.get('prod-3')?.matchedVia, 'ean')
  assert.equal(byId.get('prod-3')?.newStock, 3)
})

test('parseStockListUploadRows prefers explicit Neuer Bestand column and skips blank/invalid rows safely', () => {
  const rows: Record<string, string>[] = [
    { SKU: 'JACKET-BLK-M', Bestand: '12', 'Neuer Bestand': '' }, // blank -> skipped, not set to 0
    { SKU: 'SHOE-GRÜN-42', Bestand: '5', 'Neuer Bestand': '9' }, // updated to 9
    { SKU: 'CAP-RED-OS', Bestand: '0', 'Neuer Bestand': '-4' }, // invalid -> flagged
  ]

  const preview = parseStockListUploadRows(rows, SAMPLE_CATALOG)
  assert.equal(preview.usedColumnName, 'Neuer Bestand')
  assert.equal(preview.changedStockCount, 1)
  assert.equal(preview.skippedEmptyStockRows, 1)
  assert.deepEqual(preview.invalidStockRows, [{ identifier: 'CAP-RED-OS', rawValue: '-4' }])
})

test('parseStockListUploadRows throws descriptive error if stock column is missing', () => {
  assert.throws(
    () => parseStockListUploadRows([{ SKU: 'JACKET-BLK-M', Titel: 'Test' }], SAMPLE_CATALOG),
    /Keine Bestandsspalte gefunden/
  )
})
