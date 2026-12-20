import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { XMLParser } from 'fast-xml-parser'
import { encryptSecret, decryptSecret, isEncryptedSecret } from '@/lib/secret-crypto'
import {
  GALAXUS_DEFAULT_HOST,
  GALAXUS_DEFAULT_PORT,
  buildGalaxusEdiFilename,
  buildGalaxusExportInvoiceFilename,
  buildGalaxusFeedFilename,
  formatGalaxusFileTimestamp,
  formatGtin14,
  getDefaultGalaxusEdiDirs,
  isBWareCrossMapping,
  isBWareIdentifier,
  isValidGalaxusProviderKey,
  normalizeGtin,
  resolveGalaxusConfigFromIntegration,
  sanitizeGalaxusFilenameSegment,
  type GalaxusIntegrationConfig,
} from '@/lib/galaxus-config'
import {
  GALAXUS_SSH_ALGORITHMS,
  GalaxusSftpTransport,
  clearGalaxusAuthCooldown,
  type GalaxusSftpClientLike,
  type GalaxusSftpRemoteEntry,
} from '@/lib/galaxus-sftp'
import {
  buildGalaxusCanrXml,
  buildGalaxusDelrXml,
  buildGalaxusEolnXml,
  buildGalaxusOrdrXml,
  buildGalaxusSurnXml,
  getGalaxusLocalizedRejectionComment,
  normalizeGalaxusCarrier,
  parseGalaxusCanpXml,
  parseGalaxusOrdpXml,
  parseGalaxusRetpXml,
} from '@/lib/galaxus-xml'
import {
  buildAccessoryDataCsv,
  buildMediaDataCsv,
  buildProductDataCsv,
  buildSpecificationDataCsv,
  buildStockPricingCsv,
  formatGalaxusDecimal,
  parseCategoryHierarchy,
  sanitizeGalaxusDescription,
  type GalaxusFeedSourceItem,
} from '@/lib/galaxus-feeds'
import { calculateChannelPrice } from '@/lib/pricing-rules'

const FIXTURES_DIR = path.join(process.cwd(), 'src/lib/__tests__/fixtures/galaxus')

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')
}

test('Secret encryption: AES-256-GCM roundtrip & tamper detection', () => {
  const plain = 'Sftp-Passwort#2026!'
  const encrypted = encryptSecret(plain)
  assert.ok(encrypted)
  assert.ok(isEncryptedSecret(encrypted))
  assert.notEqual(encrypted, plain)
  assert.equal(decryptSecret(encrypted), plain)

  // Already-encrypted value is not double-encrypted
  assert.equal(encryptSecret(encrypted), encrypted)

  // Legacy plaintext passthrough
  assert.equal(decryptSecret('legacy-plain'), 'legacy-plain')
  assert.equal(encryptSecret(''), null)
  assert.equal(decryptSecret(null), null)

  // Tampering fails authentication tag check
  const parts = encrypted.split(':')
  parts[parts.length - 1] = Buffer.from('tampered').toString('base64')
  assert.throws(() => decryptSecret(parts.join(':')))
})

test('Galaxus config: defaults, filename rules, GTIN & ProviderKey validation', () => {
  const dirsSandbox = getDefaultGalaxusEdiDirs('sandbox')
  assert.equal(dirsSandbox.ediInboundDir, '/OrderData_EU/Test/dg2partner')
  assert.equal(dirsSandbox.ediOutboundDir, '/OrderData_EU/Test/partner2dg')

  const dirsLive = getDefaultGalaxusEdiDirs('production')
  assert.equal(dirsLive.ediInboundDir, '/OrderData_EU/Live/dg2partner')
  assert.equal(dirsLive.ediOutboundDir, '/OrderData_EU/Live/partner2dg')

  const encPwd = encryptSecret('secret123')
  const config = resolveGalaxusConfigFromIntegration({
    clientId: 'guggen_sftp',
    clientSecret: encPwd,
    sellerId: '501234',
    environment: 'sandbox',
    metadata: {
      galaxus: {
        providerName: 'GuggenMountain',
        currency: 'EUR',
        vatRate: 19,
        syncStockPrice: true,
        syncProductData: true,
        syncOrders: true,
      },
    },
  })

  assert.equal(config.host, GALAXUS_DEFAULT_HOST)
  assert.equal(config.port, GALAXUS_DEFAULT_PORT)
  assert.equal(config.username, 'guggen_sftp')
  assert.equal(config.password, 'secret123')
  assert.equal(config.providerName, 'GuggenMountain')
  assert.equal(config.supplierId, '501234')
  assert.equal(config.ediInboundDir, '/OrderData_EU/Test/dg2partner')
  assert.equal(config.ediOutboundDir, '/OrderData_EU/Test/partner2dg')
  assert.equal(config.currency, 'EUR')
  assert.equal(config.vatRate, 19)

  // Filename builders & disallowed character stripping
  const ts = new Date(Date.UTC(2026, 11, 19, 14, 5, 9, 42))
  assert.equal(formatGalaxusFileTimestamp(ts), '20261219140509042')
  const ediName = buildGalaxusEdiFilename({
    type: 'DELR',
    supplierId: '501234',
    orderId: '100456 78/9',
    documentNo: 'LS;2026*01',
    timestamp: ts,
  })
  assert.equal(ediName, 'GDELR_501234_100456-789_LS202601_20261219140509042.xml')
  assert.ok(!/[ *?!|\\/'"{}<>;,^()$~]/.test(ediName))

  assert.equal(buildGalaxusFeedFilename('StockPricingData', 'Guggen Mountain!'), 'StockPricingData_Guggen-Mountain.csv')
  assert.equal(buildGalaxusExportInvoiceFilename('100456', 'RE 2026/001'), '100456_RE-2026001.pdf')
  assert.equal(sanitizeGalaxusFilenameSegment('   ', 'FALLBACK'), 'FALLBACK')

  // ProviderKey: ASCII 32-126, 1-50 chars
  assert.equal(isValidGalaxusProviderKey('GM-BOOT-42-BLK'), true)
  assert.equal(isValidGalaxusProviderKey(''), false)
  assert.equal(isValidGalaxusProviderKey('GM-SCHUH-Ü'), false)
  assert.equal(isValidGalaxusProviderKey('A'.repeat(51)), false)

  // GTIN validation & 14-digit padding
  assert.equal(normalizeGtin('4065123456789'), '4065123456789')
  assert.equal(normalizeGtin('12345'), null)
  assert.equal(formatGtin14('4065123456789'), '04065123456789')
  assert.equal(formatGtin14('76123456789012'), '76123456789012')
})

test('F&L Rule: B-Ware SKU isolation blocks cross-mapping with normal A-Ware SKUs', () => {
  assert.equal(isBWareIdentifier('GM-HPC45-BW', 'Wanderschuhe Damen'), true)
  assert.equal(isBWareIdentifier('BWARE-1001', 'Jacke'), true)
  assert.equal(isBWareIdentifier('GM-HPC45-40', 'Wanderschuhe Damen 2. Wahl'), true)
  assert.equal(isBWareIdentifier('GM-HPC45-40', 'Wanderschuhe Damen'), false)

  assert.equal(
    isBWareCrossMapping({ sku: 'GM-HPC45-40', title: 'Wanderschuhe Damen' }, { sku: 'GM-HPC45-BW', title: 'Wanderschuhe Damen B-Ware' }),
    true
  )
  assert.equal(
    isBWareCrossMapping({ sku: 'GM-HPC45-BW', title: 'Wanderschuhe Damen B-Ware' }, { sku: 'GM-HPC45-BW', title: 'Wanderschuhe Damen B-Ware' }),
    false
  )
  assert.equal(
    isBWareCrossMapping({ sku: 'GM-HPC45-40', title: 'Wanderschuhe Damen' }, { sku: 'GM-HPC45-40', title: 'Wanderschuhe Damen' }),
    false
  )
})

test('OpenTRANS XML: Parse all official Galaxus ORDP examples (1..6)', () => {
  for (let i = 1; i <= 6; i++) {
    const xml = readFixture(`ordp_examples_${i}.xml`)
    const parsed = parseGalaxusOrdpXml(xml)
    assert.ok(parsed.orderId, `ordp_examples_${i}.xml should have orderId`)
    assert.ok(parsed.items.length > 0, `ordp_examples_${i}.xml should have items`)
    assert.ok(parsed.currency, `ordp_examples_${i}.xml should have currency`)
    for (const item of parsed.items) {
      assert.ok(item.quantity > 0)
      assert.ok(
        item.productId.supplierPid || item.productId.internationalPid || item.productId.buyerPid,
        `ordp_examples_${i}.xml line ${item.lineItemId} must carry a product identifier`
      )
    }
  }

  // Deep check on official Direct delivery example 4
  const ordp4 = parseGalaxusOrdpXml(readFixture('ordp_examples_4.xml'))
  assert.equal(ordp4.orderId, '69999999')
  assert.equal(ordp4.currency, 'EUR')
  assert.equal(ordp4.headerUdx.deliveryType, 'direct_delivery')
  assert.equal(ordp4.headerUdx.physicalDeliveryNoteRequired, false)
  assert.equal(ordp4.items.length, 2)
  assert.equal(ordp4.items[0].unitPriceExclVat, 99.14)
  assert.equal(ordp4.items[0].taxAmountPerUnit, 0)
})

test('OpenTRANS XML: Parse official CANP & RETP examples and build ORDR/DELR/EOLN/CANR/SURN', () => {
  const canp = parseGalaxusCanpXml(readFixture('canp_1.xml'))
  assert.ok(canp.orderId)
  assert.ok(canp.items.length > 0)

  const retp = parseGalaxusRetpXml(readFixture('retp_1.xml'))
  assert.ok(retp.orderId)
  assert.ok(retp.items.length > 0)

  const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false })

  // ORDR with empty item list (no confirmed/delayed dates)
  const ordrEmpty = buildGalaxusOrdrXml({ orderId: '158439128', supplierOrderId: 'RE-2026-01' })
  assert.ok(ordrEmpty.includes('<ORDERRESPONSE_ITEM_LIST/>'))
  const ordrEmptyParsed = parser.parse(ordrEmpty)
  assert.equal(String(ordrEmptyParsed.ORDERRESPONSE.ORDERRESPONSE_HEADER.ORDERRESPONSE_INFO.ORDER_ID), '158439128')

  // ORDR with confirmed delivery date
  const ordrWithItems = buildGalaxusOrdrXml({
    orderId: '158439128',
    items: [
      {
        productId: { supplierPid: 'GM-HPC45-40', internationalPid: '4065123456789' },
        quantity: 2,
        deliveryStartDate: '2026-12-22',
        deliveryEndDate: '2026-12-24',
      },
    ],
  })
  const ordrParsed = parser.parse(ordrWithItems)
  assert.equal(String(ordrParsed.ORDERRESPONSE.ORDERRESPONSE_ITEM_LIST.ORDERRESPONSE_ITEM.QUANTITY), '2')
  assert.equal(
    String(ordrParsed.ORDERRESPONSE.ORDERRESPONSE_ITEM_LIST.ORDERRESPONSE_ITEM.PRODUCT_ID.INTERNATIONAL_PID),
    '04065123456789'
  )

  // DELR
  assert.equal(normalizeGalaxusCarrier('DHL Paket'), 'dhl')
  assert.equal(normalizeGalaxusCarrier('Österreichische Post'), 'austria-post')
  assert.equal(normalizeGalaxusCarrier('Swiss Post'), 'swisspost')
  const delrXml = buildGalaxusDelrXml({
    dispatchNotificationId: 'LS-2026-99',
    orderId: '158439128',
    trackingNumber: '00340434161094015902',
    carrier: 'DHL Paket',
    deliveryParty: {
      role: 'delivery',
      name: 'Max Mustermann',
      contactName: 'Max Mustermann',
      street: 'Musterweg 1',
      zip: '80331',
      city: 'München',
      countryCoded: 'DE',
    },
    items: [{ productId: { supplierPid: 'GM-HPC45-40', internationalPid: '4065123456789' }, quantity: 1 }],
  })
  const delrParsed = parser.parse(delrXml)
  assert.equal(delrParsed.DISPATCHNOTIFICATION.DISPATCHNOTIFICATION_HEADER.DISPATCHNOTIFICATION_INFO.SHIPMENT_CARRIER, 'dhl')
  assert.equal(
    String(delrParsed.DISPATCHNOTIFICATION.DISPATCHNOTIFICATION_HEADER.DISPATCHNOTIFICATION_INFO.SHIPMENT_ID),
    '00340434161094015902'
  )

  // EOLN, CANR, SURN
  const eolnParsed = parser.parse(
    buildGalaxusEolnXml({ orderId: '158439128', items: [{ productId: { supplierPid: 'GM-1' }, quantity: 1 }] })
  )
  assert.equal(
    String(eolnParsed.SUPPLIERCANCELNOTIFICATION.SUPPLIERCANCELNOTIFICATION_HEADER.SUPPLIERCANCELNOTIFICATION_INFO.ORDER_ID),
    '158439128'
  )

  const canrXml = buildGalaxusCanrXml({
    orderId: '158439128',
    items: [
      {
        productId: { supplierPid: 'GM-1' },
        quantity: 1,
        accepted: false,
        responseComment: getGalaxusLocalizedRejectionComment('ger', 'cancel'),
      },
    ],
  })
  const canrParsed = parser.parse(canrXml)
  assert.equal(String(canrParsed.CANCELCONFIRMATION.CANCELCONFIRMATION_ITEM_LIST.CANCELCONFIRMATION_ITEM.REQUESTACCEPTED), 'false')
  assert.equal(
    canrParsed.CANCELCONFIRMATION.CANCELCONFIRMATION_ITEM_LIST.CANCELCONFIRMATION_ITEM.RESPONSECOMMENT,
    'Bereits versendet'
  )

  const surnXml = buildGalaxusSurnXml({
    orderId: '158439128',
    items: [{ productId: { supplierPid: 'GM-1' }, quantity: 1, accepted: true }],
  })
  const surnParsed = parser.parse(surnXml)
  assert.equal(
    String(surnParsed.SUPPLIERRETURNNOTIFICATION.SUPPLIERRETURNNOTIFICATION_ITEM_LIST.SUPPLIERRETURNNOTIFICATION_ITEM.REQUESTACCEPTED),
    'true'
  )
})

test('CSV Product & Offer Feeds: headers match Galaxus EU spec & honor LeadTime / sanitization / pricing', () => {
  // Check official StockPricingData fixture headers share required core columns
  const officialStockHeader = readFixture('ProducStockPricingData.csv').split(/\r?\n/)[0]
  assert.ok(officialStockHeader.includes('ProviderKey'))
  assert.ok(officialStockHeader.includes('Gtin'))
  assert.ok(officialStockHeader.includes('VatRatePercentage'))

  const items: GalaxusFeedSourceItem[] = [
    {
      providerKey: 'GM-HPC45-40',
      productId: 'prod-1',
      centralSku: 'GM-HPC45-40',
      title: 'Guggen Mountain Bergstiefel HPC45 Größe 40',
      description: '<p>Wasserdichter Lederstiefel.</p> https://guggen-mountain.com/buy',
      brand: 'Guggen Mountain',
      category: 'Schuhe > Wanderschuhe > Bergstiefel',
      gtins: ['4065123456789', '4065123456796'],
      manufacturerKey: 'HPC45-40',
      priceExclVat: 109.2437,
      suggestedRetailPriceInclVat: 149.95,
      vatRatePercentage: 19,
      quantityOnStock: 12,
      leadTimeDays: 5,
      restockTimeDays: 14,
      warehouseCountry: 'DE',
      weightKg: 1.45,
      lengthCm: 35,
      widthCm: 25,
      heightCm: 14,
      countryOfOrigin: 'DE',
      variantName: 'Schwarz / 40',
      categoryGroup1: 'Schuhe',
      categoryGroup2: 'Wanderschuhe',
      categoryGroup3: 'Bergstiefel',
      productCategory: 'Bergstiefel',
      gpsrNameAddress: 'F&L Fashion GmbH, Musterstr. 1, 80331 München, DE',
      gpsrEmailUrl: 'support@guggen-mountain.com',
      mainImageUrl: 'https://cdn.example.com/hpc45-main.jpg',
      imageUrls: ['https://cdn.example.com/hpc45-2.jpg'],
      specifications: [
        { key: 'Farbe', value: 'Schwarz' },
        { key: 'Schuhgröße (EU)', value: '40' },
      ],
      accessoryKeys: ['GM-IMPRAEGNIER-01'],
    },
    {
      providerKey: 'GM-HPC45-41',
      productId: 'prod-2',
      centralSku: 'GM-HPC45-41',
      title: 'Guggen Mountain Bergstiefel HPC45 Größe 41',
      description: 'Nachbestellbar.',
      brand: 'Guggen Mountain',
      gtins: ['4065123456802'],
      priceExclVat: 109.24,
      vatRatePercentage: 19,
      quantityOnStock: 0,
      leadTimeDays: 4,
      restockTimeDays: 10,
      warehouseCountry: 'DE',
      countryOfOrigin: 'DE',
      mainImageUrl: 'https://cdn.example.com/hpc45-41.jpg',
      imageUrls: [],
      specifications: [{ key: 'Schuhgröße (EU)', value: '41' }],
      accessoryKeys: [],
    },
  ]

  const stockCsv = buildStockPricingCsv(items, 'GuggenMountain', 'EUR')
  assert.equal(stockCsv.fileName, 'StockPricingData_GuggenMountain.csv')
  assert.equal(stockCsv.rowCount, 2)
  const stockLines = stockCsv.content.trim().split('\r\n')
  assert.equal(
    stockLines[0],
    'ProviderKey;MainGtin;Gtin_1;ManufacturerKey;PriceExclVat_EUR;SuggestedRetailPriceInclVat_EUR;VatRatePercentage;QuantityOnStock;LeadTime;RestockTime;WarehouseCountry;DirectDeliverySupported'
  )
  // Row 1 has stock 12 -> LeadTime & RestockTime MUST be empty per Galaxus spec
  assert.equal(
    stockLines[1],
    'GM-HPC45-40;4065123456789;4065123456796;HPC45-40;109.2437;149.95;19.0;12;;;DE;1'
  )
  // Row 2 has stock 0 -> LeadTime 4 & RestockTime 10 included
  assert.equal(
    stockLines[2],
    'GM-HPC45-41;4065123456802;;;109.24;;19.0;0;4;10;DE;1'
  )

  const productCsv = buildProductDataCsv(items, 'GuggenMountain')
  assert.equal(productCsv.fileName, 'ProductData_GuggenMountain.csv')
  const sanitized = sanitizeGalaxusDescription(items[0].description)
  assert.ok(!sanitized.includes('<p>'))
  assert.ok(!sanitized.includes('https://'))
  assert.ok(productCsv.content.includes('F&L Fashion GmbH'))

  const mediaCsv = buildMediaDataCsv(items, 'GuggenMountain')
  assert.equal(mediaCsv.fileName, 'MediaData_GuggenMountain.csv')
  assert.equal(mediaCsv.rowCount, 2)

  const specCsv = buildSpecificationDataCsv(items, 'GuggenMountain')
  assert.equal(specCsv.fileName, 'SpecificationData_GuggenMountain.csv')
  assert.equal(specCsv.rowCount, 3)

  const accCsv = buildAccessoryDataCsv(items, 'GuggenMountain')
  assert.ok(accCsv)
  assert.equal(accCsv.fileName, 'AccessoryData_GuggenMountain.csv')
  assert.equal(accCsv.rowCount, 1)

  assert.equal(formatGalaxusDecimal(12.5000, 4), '12.5')
  assert.deepEqual(parseCategoryHierarchy('Schuhe > Wanderschuhe > Bergstiefel'), {
    categoryGroup1: 'Schuhe',
    categoryGroup2: 'Wanderschuhe',
    categoryGroup3: '',
    productCategory: 'Bergstiefel',
  })
})

test('Channel Price Rules: Galaxus respects configured pricing rules without overriding', () => {
  const calc = calculateChannelPrice({
    product: {
      sku: 'GM-HPC45-40',
      price: '100.00',
      msrp: '129.95',
    },
    integration: {
      id: 'int-galaxus-1',
      type: 'galaxus',
      isActive: true,
      metadata: {
        productSync: {
          priceSync: true,
          stockSync: true,
          priceModifierType: 'percentage',
          priceModifierValue: 10,
          priceBase: 'standard',
          roundingRule: 'decimals',
          currency: 'EUR',
        },
      },
    },
  })

  assert.equal(calc.marketplace, 'galaxus')
  assert.equal(calc.displayName, 'Galaxus (DE)')
  assert.equal(calc.finalPrice, 110)
})

test('SFTP Transport: modern algorithms, atomic tmp_ upload + verify + rename, no auth retries', async () => {
  // Verify SHA1 KEX & 3des-cbc are NOT enabled
  assert.equal(
    GALAXUS_SSH_ALGORITHMS.kex.some((k) => k.includes('sha1')),
    false
  )
  assert.equal(
    GALAXUS_SSH_ALGORITHMS.cipher.some((c) => c.includes('3des')),
    false
  )

  const config: GalaxusIntegrationConfig = {
    host: 'ftp.digitecgalaxus.ch',
    port: 22,
    username: 'test_user',
    password: 'test_password',
    providerName: 'GuggenMountain',
    supplierId: '501234',
    environment: 'sandbox',
    productFeedDir: '/ProductData',
    ediInboundDir: '/OrderData_EU/Test/dg2partner',
    ediOutboundDir: '/OrderData_EU/Test/partner2dg',
    currency: 'EUR',
    vatRate: 19,
    syncStockPrice: true,
    syncProductData: true,
    syncOrders: true,
    deleteProcessedEdi: true,
    autoOrderResponse: true,
  }
  clearGalaxusAuthCooldown(config)

  // Mock filesystem SFTP client
  const files = new Map<string, Buffer>()
  const ops: string[] = []
  const mockClient: GalaxusSftpClientLike = {
    async list(remoteDir) {
      ops.push(`list:${remoteDir}`)
      const result: GalaxusSftpRemoteEntry[] = [
        { name: 'tmp_partial.csv', type: '-', size: 10, modifyTime: Date.now() },
        { name: 'GORDP_501234_1001.xml', type: '-', size: 200, modifyTime: Date.now() },
        { name: 'subdir', type: 'd', size: 0, modifyTime: Date.now() },
      ]
      return result
    },
    async get(remotePath) {
      ops.push(`get:${remotePath}`)
      const buf = files.get(remotePath)
      if (!buf) throw new Error(`Missing file ${remotePath}`)
      return buf
    },
    async put(input, remotePath) {
      ops.push(`put:${remotePath}`)
      files.set(remotePath, Buffer.from(input))
    },
    async rename(fromPath, toPath) {
      ops.push(`rename:${fromPath}->${toPath}`)
      const data = files.get(fromPath)
      if (!data) throw new Error('Missing tmp')
      files.set(toPath, data)
      files.delete(fromPath)
    },
    async posixRename(fromPath, toPath) {
      ops.push(`posixRename:${fromPath}->${toPath}`)
      const data = files.get(fromPath)
      if (!data) throw new Error('Missing tmp')
      files.set(toPath, data)
      files.delete(fromPath)
    },
    async delete(remotePath) {
      ops.push(`delete:${remotePath}`)
      files.delete(remotePath)
    },
    async exists(remotePath) {
      if (['/OrderData_EU/Test/dg2partner', '/OrderData_EU/Test/partner2dg', '/ProductData'].includes(remotePath)) {
        return 'd'
      }
      return files.has(remotePath) ? '-' : false
    },
    async stat(remotePath) {
      const data = files.get(remotePath)
      if (!data) throw new Error(`Not found: ${remotePath}`)
      return { size: data.length }
    },
    async end() {
      ops.push('end')
    },
  }

  const transport = new GalaxusSftpTransport(config, async () => mockClient)

  const connTest = await transport.testConnection()
  assert.equal(connTest.success, true)
  assert.equal(connTest.directories?.length, 3)

  const uploadRes = await transport.uploadFileAtomic('/ProductData', 'StockPricingData_GuggenMountain.csv', 'ProviderKey\r\nSKU-1\r\n')
  assert.equal(uploadRes.remotePath, '/ProductData/StockPricingData_GuggenMountain.csv')
  assert.ok(files.has('/ProductData/StockPricingData_GuggenMountain.csv'))
  assert.equal(files.has('/ProductData/tmp_StockPricingData_GuggenMountain.csv'), false)
  assert.ok(ops.includes('put:/ProductData/tmp_StockPricingData_GuggenMountain.csv'))
  assert.ok(ops.includes('posixRename:/ProductData/tmp_StockPricingData_GuggenMountain.csv->/ProductData/StockPricingData_GuggenMountain.csv'))

  const listed = await transport.listFiles('/OrderData_EU/Test/dg2partner')
  assert.deepEqual(
    listed.map((e) => e.name),
    ['GORDP_501234_1001.xml']
  )
})

test('SFTP Transport: auth failure does zero retries and triggers 3h-protection cooldown', async () => {
  const config: GalaxusIntegrationConfig = {
    host: 'ftp.digitecgalaxus.ch',
    port: 22,
    username: 'bad_user',
    password: 'wrong_password',
    providerName: 'GuggenMountain',
    supplierId: '501234',
    environment: 'sandbox',
    productFeedDir: '/ProductData',
    ediInboundDir: '/OrderData_EU/Test/dg2partner',
    ediOutboundDir: '/OrderData_EU/Test/partner2dg',
    currency: 'EUR',
    vatRate: 19,
    syncStockPrice: true,
    syncProductData: true,
    syncOrders: true,
    deleteProcessedEdi: true,
    autoOrderResponse: true,
  }
  clearGalaxusAuthCooldown(config)

  let attempts = 0
  const failingTransport = new GalaxusSftpTransport(config, async () => {
    attempts += 1
    throw new Error('All configured authentication methods failed')
  })

  await assert.rejects(
    () => failingTransport.withSession(async () => 'never', { maxTransientRetries: 2 }),
    /All configured authentication methods failed/
  )
  assert.equal(attempts, 1)
  clearGalaxusAuthCooldown(config)
})
