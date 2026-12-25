import test from 'node:test'
import assert from 'node:assert/strict'
import { encryptSecret, decryptSecret, isEncryptedSecret } from '@/lib/secret-crypto'
import {
  LOOM_PRODUCTION_BASE_URL,
  LOOM_SHOP_PRESETS,
  LOOM_SHOP_CODES,
  buildDefaultLoomProductSync,
  formatLoomDisplayName,
  formatLoomUtcTimestamp,
  getLoomOrderMarketplaceKey,
  getLoomShopPreset,
  isLoomMarketplace,
  isValidLoomBaseUrl,
  normalizeLoomBaseUrl,
  resolveLoomConfigFromIntegration,
} from '@/lib/loom-config'
import {
  LoomApiClient,
  LoomApiError,
  buildLoomQueryString,
  parseLoomErrorBody,
} from '@/lib/loom-client'
import { LoomAdapter } from '@/adapters/marketplace/loom'
import { findIntegrationForOrder } from '@/lib/marketplaces'
import { calculateChannelPrice } from '@/lib/pricing-rules'

interface RecordedCall {
  method: string
  url: string
  headers: Record<string, string>
  body: any
}

function createMockFetch(
  responder: (call: RecordedCall, index: number) => { status: number; body?: unknown; headers?: Record<string, string> }
) {
  const calls: RecordedCall[] = []

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawHeaders = (init?.headers || {}) as Record<string, string>
    const normalizedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawHeaders)) {
      normalizedHeaders[k.toLowerCase()] = String(v)
    }

    let parsedBody: any = undefined
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        parsedBody = JSON.parse(init.body)
      } catch {
        parsedBody = init.body
      }
    }

    const call: RecordedCall = {
      method: (init?.method || 'GET').toUpperCase(),
      url: String(input),
      headers: normalizedHeaders,
      body: parsedBody,
    }
    calls.push(call)

    const reply = responder(call, calls.length - 1)
    const bodyText =
      reply.body === undefined || reply.body === null
        ? ''
        : typeof reply.body === 'string'
        ? reply.body
        : JSON.stringify(reply.body)

    return new Response(bodyText, {
      status: reply.status,
      headers: {
        'content-type': 'application/json',
        ...(reply.headers || {}),
      },
    })
  }) as typeof fetch

  return { fetchFn, calls }
}

test('Loom config: 5 shop presets, production base URL default, configurable URL, API key encryption', () => {
  assert.deepEqual(LOOM_SHOP_CODES, ['DE', 'NL', 'SE', 'TBD', 'VD'])
  assert.equal(LOOM_PRODUCTION_BASE_URL, 'https://api-loom.secretsales.com')

  assert.equal(normalizeLoomBaseUrl(undefined), '')
  assert.equal(normalizeLoomBaseUrl('https://api.example.com///'), 'https://api.example.com')
  assert.equal(isValidLoomBaseUrl(''), false)
  assert.equal(isValidLoomBaseUrl('https://api-staging.secretsales.com'), true)
  assert.equal(isValidLoomBaseUrl('ftp://invalid.example.com'), false)

  // Default sync flags MUST stay false so Mirakl continues running unaffected until cutover
  for (const code of LOOM_SHOP_CODES) {
    const sync = buildDefaultLoomProductSync(code)
    assert.equal(sync.enabled, false)
    assert.equal(sync.syncStock, false)
    assert.equal(sync.syncPrice, false)
  }

  // Presets reflect currency & price rules from brief
  assert.equal(getLoomShopPreset('SE')?.currency, 'SEK')
  assert.equal(getLoomShopPreset('SE')?.defaultPriceRule.exchangeRate, 11)
  assert.equal(getLoomShopPreset('SE')?.defaultPriceRule.roundingMode, 'round')
  assert.equal(getLoomShopPreset('NL')?.defaultPriceRule.priceBase, 'reduced')
  assert.equal(getLoomShopPreset('NL')?.defaultPriceRule.priceModifierValue, 5)
  assert.equal(getLoomShopPreset('DE')?.defaultPriceRule.priceBase, 'standard')
  assert.equal(getLoomShopPreset('DE')?.defaultPriceRule.priceModifierType, 'none')
  assert.equal(LOOM_SHOP_PRESETS.TBD.currency, 'EUR')
  assert.equal(LOOM_SHOP_PRESETS.TBD.defaultPriceRule.priceBase, 'reduced')
  assert.equal(LOOM_SHOP_PRESETS.TBD.defaultPriceRule.priceModifierType, 'fixed')
  assert.equal(LOOM_SHOP_PRESETS.TBD.defaultPriceRule.priceModifierValue, 5)
  assert.equal(LOOM_SHOP_PRESETS.TBD.defaultPriceRule.roundingMode, 'decimals')
  assert.equal(LOOM_SHOP_PRESETS.VD.currency, 'EUR')
  assert.equal(LOOM_SHOP_PRESETS.VD.defaultPriceRule.priceBase, 'reduced')
  assert.equal(LOOM_SHOP_PRESETS.VD.defaultPriceRule.priceModifierType, 'fixed')
  assert.equal(LOOM_SHOP_PRESETS.VD.defaultPriceRule.priceModifierValue, 5)
  assert.equal(LOOM_SHOP_PRESETS.VD.defaultPriceRule.roundingMode, 'decimals')

  // UTC timestamp format Y-m-d H:i:s
  assert.equal(formatLoomUtcTimestamp('2026-12-24T09:05:03.400Z'), '2026-12-24 09:05:03')
  assert.equal(isLoomMarketplace('loom_se'), true)
  assert.equal(isLoomMarketplace('mirakl_custom'), false)

  const encryptedKey = encryptSecret('loom-secret-key-se-123')
  assert.ok(encryptedKey && isEncryptedSecret(encryptedKey))
  assert.equal(decryptSecret(encryptedKey), 'loom-secret-key-se-123')

  const resolved = resolveLoomConfigFromIntegration({
    id: 'int-se',
    sellerId: 'SE',
    apiKey: encryptedKey,
    environment: 'https://api-staging.secretsales.com/',
    metadata: {
      loom: {
        shopCode: 'SE',
        baseUrl: 'https://api-staging.secretsales.com/',
        currency: 'SEK',
        syncStock: false,
        syncPrice: false,
        syncOrders: false,
        autoAcceptOrders: true,
      },
      productSync: buildDefaultLoomProductSync('SE'),
    },
  })

  assert.equal(resolved.shopCode, 'SE')
  assert.equal(resolved.baseUrl, 'https://api-staging.secretsales.com')
  assert.equal(resolved.apiKey, 'loom-secret-key-se-123')
  assert.equal(resolved.currency, 'SEK')
  assert.equal(resolved.syncStock, false)
  assert.equal(resolved.syncPrice, false)
  assert.equal(resolved.syncOrders, false)
  assert.equal(resolved.autoAcceptOrders, true)
  assert.equal(
    getLoomOrderMarketplaceKey({ type: 'loom', sellerId: 'TBD', metadata: { loom: { shopCode: 'TBD' } } }),
    'loom_tbd'
  )
  assert.equal(formatLoomDisplayName('loom_vd'), 'Loom VD (V&D)')
})

test('Loom pricing rules: DE standard EUR, NL/TBD/VD reduced+5 EUR, SE reduced+5 SEK rate 11 rounded', () => {
  const product = { sku: 'GM-JACKET-01', price: 100, reducedPrice: 80, msrp: 140 }

  const seSync = buildDefaultLoomProductSync('SE', { syncStock: true, syncPrice: true })
  const seCalc = calculateChannelPrice({
    product,
    integration: { id: 'int-se', type: 'loom', isActive: true, metadata: { loom: { shopCode: 'SE' }, productSync: seSync } },
  })
  // reduced (80) + 5 EUR fixed = 85 EUR * 11 = 935 SEK (rounded); regularPrice = 100 * 11 = 1100 SEK
  assert.equal(seCalc.currency, 'SEK')
  assert.equal(seCalc.regularPrice, 1100)
  assert.equal(seCalc.finalPrice, 935)
  assert.equal(seCalc.payload?.price, 1100)
  assert.equal(seCalc.payload?.discounted_price, 935)
  assert.equal(seCalc.marketplace, 'loom_se')

  for (const shopCode of ['NL', 'TBD', 'VD'] as const) {
    const sync = buildDefaultLoomProductSync(shopCode, { syncStock: true, syncPrice: true })
    const calc = calculateChannelPrice({
      product,
      integration: { id: `int-${shopCode.toLowerCase()}`, type: 'loom', isActive: true, metadata: { loom: { shopCode }, productSync: sync } },
    })
    assert.equal(calc.currency, 'EUR')
    assert.equal(calc.regularPrice, 100)
    assert.equal(calc.finalPrice, 85)
    assert.equal(calc.payload?.discounted_price, 85)
  }

  const deSync = buildDefaultLoomProductSync('DE', { syncStock: true, syncPrice: true })
  const deCalcDiscounted = calculateChannelPrice({
    product,
    integration: { id: 'int-de', type: 'loom', isActive: true, metadata: { loom: { shopCode: 'DE' }, productSync: deSync } },
  })
  assert.equal(deCalcDiscounted.currency, 'EUR')
  assert.equal(deCalcDiscounted.regularPrice, 100)
  assert.equal(deCalcDiscounted.finalPrice, 80)
  assert.equal(deCalcDiscounted.payload?.price, 100)
  assert.equal(deCalcDiscounted.payload?.discounted_price, 80)

  const deCalcStandardOnly = calculateChannelPrice({
    product: { sku: 'GM-STANDARD-01', price: 100, reducedPrice: null },
    integration: { id: 'int-de', type: 'loom', isActive: true, metadata: { loom: { shopCode: 'DE' }, productSync: deSync } },
  })
  assert.equal(deCalcStandardOnly.finalPrice, 100)
  assert.equal(deCalcStandardOnly.payload?.price, 100)
  assert.equal(deCalcStandardOnly.payload?.discounted_price, 100)
})

test('LoomApiClient: X-Api-Key auth, [] params, page-size limits, 502/503/429 exponential backoff, error shapes', async () => {
  const qs = buildLoomQueryString({
    page: 1,
    limit: 100,
    'statuses[]': ['waiting-for-acceptance', 'shipping'],
    empty: undefined,
  })
  assert.equal(
    qs,
    'page=1&limit=100&statuses%5B%5D=waiting-for-acceptance&statuses%5B%5D=shipping'
  )

  const authErr = parseLoomErrorBody(401, JSON.stringify({ code: 'INVALID_KEY', message: 'API Key not valid.' }))
  assert.equal(authErr.code, 'INVALID_KEY')
  assert.equal(authErr.message, 'API Key not valid.')

  const valErr = parseLoomErrorBody(
    422,
    JSON.stringify({ errors: { discounted_price: 'must be less than or equal to price' } })
  )
  assert.ok(valErr.message.includes('discounted_price: must be less than or equal to price'))

  const sleeps: number[] = []
  let attemptCount = 0
  const { fetchFn, calls } = createMockFetch((call) => {
    attemptCount++
    if (attemptCount === 1) return { status: 502, body: 'Bad Gateway' }
    if (attemptCount === 2) return { status: 503, body: 'upstream connect error connection timeout' }
    if (attemptCount === 3) return { status: 429, body: { message: 'Too Many Requests' } }
    if (call.url.includes('/v1/products') || call.url.includes('/v1/orders')) {
      return { status: 200, body: { data: [], meta: { page: 1, limit: 100, count: 0 } } }
    }
    return {
      status: 200,
      body: {
        data: [{ code: 'DHL_DE', name: 'DHL Germany' }],
        meta: { page: 1, limit: 1, total: 147 },
      },
    }
  })

  const client = new LoomApiClient({
    baseUrl: 'https://loom.example.test',
    apiKey: 'secret-test-key',
    fetchFn,
    sleepFn: async (ms) => {
      sleeps.push(ms)
    },
    minRequestIntervalMs: 0,
    maxRetries: 4,
  })

  const testRes = await client.testConnection()
  assert.equal(testRes.ok, true)
  assert.equal(testRes.carrierCount, 147)
  assert.equal(calls.length, 4)
  assert.equal(calls[0].headers['x-api-key'], 'secret-test-key')
  assert.ok(calls[0].url.endsWith('/v1/carriers?page=1&limit=1'))
  // Exponential backoff across 502 -> 503 -> 429: 1s, 2s, 4s
  assert.deepEqual(sleeps, [1000, 2000, 4000])

  // Page size clamping: products & orders cap at 100, carriers cap at 500
  await client.listProducts({ page: 1, limit: 500 })
  await client.listOrders({ page: 1, limit: 250 })
  await client.getCarriers()
  assert.ok(calls[4].url.includes('/v1/products?page=1&limit=100'))
  assert.ok(calls[5].url.includes('/v1/orders?page=1&limit=100'))
  assert.ok(calls[6].url.includes('/v1/carriers?page=1&limit=500'))

  // Unconfigured baseUrl fails fast cleanly without throwing raw URL error
  const emptyClient = new LoomApiClient({ baseUrl: '', apiKey: 'k', fetchFn })
  await assert.rejects(
    () => emptyClient.testConnection(),
    (err: any) => err instanceof LoomApiError && err.code === 'MISSING_BASE_URL'
  )
})

test('LoomAdapter.fetchProducts: maps partner_sku & nested product title (ignores Loom UUID sku), handles empty inventory', async () => {
  const { fetchFn, calls } = createMockFetch((call) => {
    if (call.url.includes('/v1/inventory')) {
      return {
        status: 200,
        body: {
          data: [],
          page: 1,
          limit: 500,
          total: 0,
        },
      }
    }
    if (call.url.includes('/v1/products')) {
      return {
        status: 200,
        body: {
          data: [
            {
              id: 'prod-row-1',
              shop_id: 'shop-de-001',
              sku: '8c3e9a1b-1111-4444-9999-000000000001', // Loom UUID (must NOT be mapped as our SKU!)
              partner_sku: 'GM-SHIRT-BLK-M',
              ean: '4059000000011',
              onboarding_status: 'accepted',
              product: {
                sku: 'inner-loom-sku-1',
                title: 'Funktionsshirt Schwarz',
                brand: 'Guggen Mountain',
              },
            },
            {
              id: 'prod-row-2',
              shop_id: 'shop-de-001',
              sku: '9d4f0b2c-2222-4444-9999-000000000002',
              partner_sku: 'GM-BW-BOOT-42',
              ean: '4059000000099',
              onboarding_status: 'accepted',
              product: {
                sku: 'inner-loom-sku-2',
                product_name: { de_de: 'Wanderschuh B-Ware', en_gb: 'Hiking Boot B-Grade' },
              },
            },
          ],
          meta: { page: 1, limit: 100, count: 2, last_id: null, last_created_at: null },
        },
      }
    }
    return { status: 404 }
  })

  const progressUpdates: Array<{ progress: number; total: number }> = []
  const client = new LoomApiClient({
    baseUrl: 'https://loom.example.test',
    apiKey: 'de-key',
    fetchFn,
    minRequestIntervalMs: 0,
  })
  const adapter = new LoomAdapter(
    { id: 'int-de', type: 'loom', sellerId: 'DE', metadata: { loom: { shopCode: 'DE' } } },
    { client, skipMetadataPersist: true }
  )

  const products = await adapter.fetchProducts('comp-1', async (progress, total) => {
    progressUpdates.push({ progress, total })
  })

  assert.equal(products.length, 2)
  assert.equal(products[0].sku, 'GM-SHIRT-BLK-M')
  assert.equal(products[0].title, 'Funktionsshirt Schwarz')
  assert.equal(products[0].price, 0)
  assert.equal(products[0].stock, 0)
  assert.equal(products[0].marketplaceProductId, '8c3e9a1b-1111-4444-9999-000000000001')
  assert.equal((products[0].rawPayload as any).partner_sku, 'GM-SHIRT-BLK-M')
  assert.equal((products[0].rawPayload as any).loom_product_uuid, '8c3e9a1b-1111-4444-9999-000000000001')

  assert.equal(products[1].sku, 'GM-BW-BOOT-42')
  assert.equal(products[1].title, 'Wanderschuh B-Ware')
  assert.ok(calls.some((c) => c.url.includes('/v1/products?page=1&limit=100')))
  assert.ok(progressUpdates.some((p) => p.progress === 2 && p.total === 2))
})

test('LoomAdapter.updateListings: stock-only never overrides price, price clamps discounted<=price, bulk polls rows', async () => {
  const bulkRows = Array.from({ length: 6 }, (_, i) => ({
    sku: `BULK-SKU-${i + 1}`,
    stock: 10 + i,
    price: 50,
    reducedPrice: 65, // Higher than price -> adapter must clamp discounted_price <= price
  }))

  let bulkPolls = 0
  const { fetchFn, calls } = createMockFetch((call) => {
    if (call.method === 'GET' && call.url.includes('/v1/inventory?')) {
      if (call.url.includes('search=STOCK-ONLY-1')) {
        return {
          status: 200,
          body: { data: [{ id: 'inv-stock-1', sku: 'STOCK-ONLY-1', quantity: 5, price: 89 }], page: 1, limit: 50, total: 1 },
        }
      }
      return {
        status: 200,
        body: { data: [{ id: 'inv-price-1', sku: 'PRICE-ONLY-1', quantity: 12, price: 40 }], page: 1, limit: 50, total: 1 },
      }
    }
    if (call.method === 'PUT' && call.url.includes('/v1/inventory/inv-stock-1')) {
      return { status: 200, body: { id: 'inv-stock-1', quantity: call.body.quantity } }
    }
    if (call.method === 'PUT' && call.url.includes('/v1/inventory/inv-price-1')) {
      return { status: 200, body: { id: 'inv-price-1', ...call.body } }
    }
    if (call.method === 'POST' && call.url.endsWith('/v1/inventory/bulk')) {
      return { status: 202, body: { id: 'job-99', status: 'pending_mapping' } }
    }
    if (call.method === 'GET' && call.url.endsWith('/v1/inventory/bulk/job-99')) {
      bulkPolls++
      return {
        status: 200,
        body: { id: 'job-99', status: bulkPolls === 1 ? 'processing' : 'partial_success' },
      }
    }
    if (call.method === 'GET' && call.url.includes('/v1/inventory/bulk/job-99/rows')) {
      return {
        status: 200,
        body: {
          data: [{ row_number: 2, status: 'failed', errors: [{ code: 404, message: 'Product Not Found' }] }],
          page: 1,
          limit: 1000,
          total: 1,
        },
      }
    }
    return { status: 200, body: {} }
  })

  const client = new LoomApiClient({
    baseUrl: 'https://loom.example.test',
    apiKey: 'nl-key',
    fetchFn,
    minRequestIntervalMs: 0,
  })
  const adapter = new LoomAdapter(
    { id: 'int-nl', type: 'loom', sellerId: 'NL', metadata: { loom: { shopCode: 'NL' } } },
    { client, sleepFn: async () => {}, bulkPollIntervalMs: 0, skipMetadataPersist: true }
  )

  // 1) Stock-only update -> PUT /v1/inventory/{id} with ONLY { quantity }
  const stockRes = await adapter.updateListings('comp-1', [{ sku: 'STOCK-ONLY-1', stock: 3 }])
  assert.equal(stockRes.failures.length, 0)
  const stockPut = calls.find((c) => c.method === 'PUT' && c.url.includes('inv-stock-1'))!
  assert.deepEqual(stockPut.body, { quantity: 3 })
  assert.equal('price' in stockPut.body, false)

  // 2) Price-only update -> PUT /v1/inventory/{id} with ONLY { price, discounted_price }
  const priceRes = await adapter.updateListings('comp-1', [{ sku: 'PRICE-ONLY-1', price: 60, reducedPrice: 49 }])
  assert.equal(priceRes.failures.length, 0)
  const pricePut = calls.find((c) => c.method === 'PUT' && c.url.includes('inv-price-1'))!
  assert.deepEqual(pricePut.body, { price: 60, discounted_price: 49 })
  assert.equal('quantity' in pricePut.body, false)

  // 3) Bulk (>5) -> Idempotency-Key sent, discounted_price clamped to <= price, failed row mapped to BULK-SKU-2
  const bulkRes = await adapter.updateListings('comp-1', bulkRows)
  const bulkPost = calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/inventory/bulk'))!
  assert.ok(bulkPost.headers['idempotency-key'])
  assert.equal(bulkPost.body[0].discounted_price, 50)
  assert.deepEqual(bulkRes.failures, [{ sku: 'BULK-SKU-2', error: 'Product Not Found' }])
})

test('LoomAdapter.fetchUnshippedOrders: updated_from UTC, auto-accepts v2 + re-fetches customer PII, normalizes SE SEK', async () => {
  const waitingOrder = {
    order_id: 'SS-ORD-1001',
    status: 'waiting-for-acceptance',
    shop_id: 'shop-se-1',
    currency: 'SEK',
    created_at: '2026-12-24T10:00:00Z',
    customer: { first_name: null, last_name: null, shipping_address: null },
    order_lines: [
      {
        provider_sku: 'GM-PARKA-M',
        operator_sku: 'OP-PARKA-M',
        ean: '4059000012345',
        product_title: 'Guggen Parka SE',
        quantity: 2,
        line_price: 935,
        taxes: [{ amount: 374, rate: 25 }],
      },
    ],
  }

  const acceptedOrder = {
    ...waitingOrder,
    status: 'shipping',
    customer: {
      first_name: 'Astrid',
      last_name: 'Lindqvist',
      email: 'astrid@example.se',
      shipping_address: {
        first_name: 'Astrid',
        last_name: 'Lindqvist',
        street_1: '12A',
        street_2: 'Sveavägen',
        city: 'Stockholm',
        zip_code: '11157',
        country_iso_code: 'SE',
      },
    },
  }

  const { fetchFn, calls } = createMockFetch((call) => {
    if (call.method === 'GET' && call.url.includes('order_id=SS-ORD-1001')) {
      return { status: 200, body: { data: [acceptedOrder], meta: { page: 1, limit: 1, count: 1 } } }
    }
    if (call.method === 'GET' && call.url.includes('/v1/orders')) {
      return { status: 200, body: { data: [waitingOrder], meta: { page: 1, limit: 100, count: 1 } } }
    }
    if (call.method === 'POST' && call.url.endsWith('/v2/orders/SS-ORD-1001')) {
      return { status: 201, body: { ...acceptedOrder, logistical_order_id: 'SS-ORD-1001', errors: {} } }
    }
    return { status: 404 }
  })

  const client = new LoomApiClient({
    baseUrl: 'https://loom.example.test',
    apiKey: 'se-key',
    fetchFn,
    minRequestIntervalMs: 0,
  })
  const adapter = new LoomAdapter(
    {
      id: 'int-se',
      type: 'loom',
      sellerId: 'SE',
      metadata: {
        loom: {
          shopCode: 'SE',
          currency: 'SEK',
          autoAcceptOrders: true,
          lastOrderPollAt: '2026-12-24T09:50:00.000Z',
        },
      },
    },
    { client, sleepFn: async () => {}, acceptRefetchDelayMs: 0, skipMetadataPersist: true }
  )

  const orders = await adapter.fetchUnshippedOrders('comp-1')
  assert.equal(orders.length, 1)

  const pollCall = calls[0]
  assert.ok(pollCall.url.includes('updated_from=2026-12-24+09%3A45%3A00'))
  assert.ok(!pollCall.url.includes('after_id'))
  assert.ok(pollCall.url.includes('statuses%5B%5D=waiting-for-acceptance'))

  const acceptCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/v2/orders/SS-ORD-1001'))!
  assert.deepEqual(acceptCall.body, { order_lines: [{ operator_sku: 'OP-PARKA-M' }] })

  const ord = orders[0]
  assert.equal(ord.marketplace, 'loom_se')
  assert.equal(ord.currency, 'SEK')
  assert.equal(ord.buyer.name, 'Astrid Lindqvist')
  assert.equal(ord.shippingAddress.street, 'Sveavägen 12A')
  assert.equal(ord.shippingAddress.city, 'Stockholm')
  assert.equal(ord.items[0].sku, 'GM-PARKA-M')
  assert.equal(ord.totalAmount, 1870)
  assert.equal(ord.taxAmount, 374)
  assert.equal((ord.rawPayload as any)._integrationId, 'int-se')
  assert.equal((ord.rawPayload as any)._loomShopCode, 'SE')
})

test('LoomAdapter: confirmShipment checks 6-char min & live carriers; refund/cancel use live /v1/reasons & v2 refunds', async () => {
  const { fetchFn, calls } = createMockFetch((call) => {
    if (call.method === 'GET' && call.url.includes('/v1/carriers')) {
      return {
        status: 200,
        body: {
          data: [
            { code: 'DHL_NL', name: 'DHL Netherlands' },
            { code: 'DHL_DE', name: 'DHL Germany' },
          ],
          meta: { page: 1, limit: 1000, total: 2 },
        },
      }
    }
    if (call.method === 'POST' && call.url.endsWith('/v1/orders/LOOM-555/shipments')) {
      return {
        status: 201,
        body: { success: [{ shipment_id: 'shp-1', courier: 'DHL_DE', tracking_id: '00340434161094042557' }], errors: [] },
      }
    }
    if (call.method === 'GET' && call.url.includes('/v1/reasons?action=refund')) {
      return { status: 200, body: { data: [{ code: 'CUSTOMER_RETURN', name: 'Customer Return', action: 'refund' }] } }
    }
    if (call.method === 'GET' && call.url.includes('/v1/reasons?action=cancel')) {
      return { status: 200, body: { data: [{ code: 'OUT_OF_STOCK', name: 'Out of stock', action: 'cancel' }] } }
    }
    if (call.method === 'POST' && call.url.endsWith('/v2/orders/LOOM-555/refunds')) {
      return { status: 200, body: { successes: { 'REF-1': 'ok' }, errors: {} } }
    }
    return { status: 404 }
  })

  const client = new LoomApiClient({
    baseUrl: 'https://loom.example.test',
    apiKey: 'de-key',
    fetchFn,
    minRequestIntervalMs: 0,
  })
  const adapter = new LoomAdapter(
    { id: 'int-de', type: 'loom', sellerId: 'DE', metadata: { loom: { shopCode: 'DE' } } },
    { client, skipMetadataPersist: true }
  )

  const sampleRawOrder = {
    order_id: 'LOOM-555',
    status: 'shipping',
    customer: { shipping_address: { country_iso_code: 'DE' } },
    order_lines: [{ provider_sku: 'GM-SKI-01', operator_sku: 'OP-SKI-01', quantity: 2 }],
  }

  await assert.rejects(() => adapter.confirmShipment('LOOM-555', '12345', 'DHL', undefined, sampleRawOrder), /mindestens 6 Zeichen/)

  await adapter.confirmShipment('LOOM-555', '00340434161094042557', 'DHL', undefined, sampleRawOrder)
  const shipCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/shipments'))!
  assert.equal(Array.isArray(shipCall.body), true)
  assert.equal(shipCall.body[0].courier, 'DHL_DE')
  assert.equal(shipCall.body[0].tracking_id, '00340434161094042557')
  assert.equal(shipCall.body[0].is_shipped, true)
  assert.deepEqual(shipCall.body[0].order_lines, [{ operator_sku: 'OP-SKI-01' }])

  const refunded = await adapter.refundOrder('LOOM-555', [{ sku: 'GM-SKI-01', quantity: 1 }], sampleRawOrder)
  assert.equal(refunded, true)
  const refundCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/refunds'))!
  assert.equal(refundCall.body.order_lines[0].qty_returned, 1)
  assert.equal(refundCall.body.order_lines[0].refund_amount, undefined)
  assert.equal(refundCall.body.order_lines[0].refund_reason_code, 'CUSTOMER_RETURN')
  assert.ok(refundCall.body.order_lines[0].external_refund_id)

  const cancelled = await adapter.cancelOrder('LOOM-555', sampleRawOrder)
  assert.equal(cancelled.success, true)
  const cancelCall = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/refunds'))[1]
  assert.equal(cancelCall.body.order_lines[0].refund_reason_code, 'OUT_OF_STOCK')
})

test('Multi-shop routing: findIntegrationForOrder routes 5 Loom shops & existing Mirakl Secret Sales without collision', () => {
  const integrations = [
    { id: 'mirakl-de', type: 'mirakl_custom', metadata: { customName: 'Secret Sales DE' } },
    { id: 'loom-de', type: 'loom', sellerId: 'DE', metadata: { loom: { shopCode: 'DE' } } },
    { id: 'loom-nl', type: 'loom', sellerId: 'NL', metadata: { loom: { shopCode: 'NL' } } },
    { id: 'loom-se', type: 'loom', sellerId: 'SE', metadata: { loom: { shopCode: 'SE' } } },
    { id: 'loom-tbd', type: 'loom', sellerId: 'TBD', metadata: { loom: { shopCode: 'TBD' } } },
    { id: 'loom-vd', type: 'loom', sellerId: 'VD', metadata: { loom: { shopCode: 'VD' } } },
  ]

  assert.equal(findIntegrationForOrder(integrations, { marketplace: 'Secret Sales DE' })?.id, 'mirakl-de')
  assert.equal(findIntegrationForOrder(integrations, { marketplace: 'loom_de' })?.id, 'loom-de')
  assert.equal(findIntegrationForOrder(integrations, { marketplace: 'loom_se' })?.id, 'loom-se')
  assert.equal(findIntegrationForOrder(integrations, { marketplace: 'loom_tbd' })?.id, 'loom-tbd')
  assert.equal(findIntegrationForOrder(integrations, { marketplace: 'loom_vd' })?.id, 'loom-vd')
  assert.equal(
    findIntegrationForOrder(integrations, { marketplace: 'loom', rawPayload: { _integrationId: 'loom-nl' } })?.id,
    'loom-nl'
  )
})
