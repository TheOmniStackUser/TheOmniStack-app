import crypto from 'crypto'
import { formatLoomUtcTimestamp, normalizeLoomBaseUrl } from './loom-config'

export interface LoomApiErrorOptions {
  status: number
  code?: string
  fieldErrors?: Record<string, string | string[]>
  rawBody?: string
}

export class LoomApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly fieldErrors?: Record<string, string | string[]>
  readonly rawBody?: string

  constructor(message: string, options: LoomApiErrorOptions) {
    super(message)
    this.name = 'LoomApiError'
    this.status = options.status
    this.code = options.code
    this.fieldErrors = options.fieldErrors
    this.rawBody = options.rawBody
  }
}

export interface LoomCarrier {
  code: string
  name: string
}

export interface LoomRefundReason {
  code: string
  name: string
  action: 'refund' | 'cancel' | 'reject' | string
  createdAt?: string
}

export interface LoomInventoryRecord {
  id: string
  shop_id?: string
  sku?: string
  ean?: string
  master_sku?: string
  master_ean?: string
  price?: number
  discounted_price?: number
  quantity?: number
  status?: string
  [key: string]: unknown
}

export interface LoomInventoryListResponse {
  data: LoomInventoryRecord[]
  page: number
  limit: number
  total: number
}

export interface LoomImportJobStatus {
  id: string
  type?: string
  status: 'pending_mapping' | 'ready_for_processing' | 'processing' | 'success' | 'partial_success' | 'failed' | string
  total_rows?: number | null
  success_rows?: number | null
  failed_rows?: number | null
  correlation_id?: string | null
  created_at?: string
  updated_at?: string
}

export interface LoomImportJobRow {
  row_number: number
  status: 'pending' | 'processing' | 'success' | 'failed' | string
  response?: Record<string, unknown> | null
  errors?: Array<{ code?: number; message?: string } | string> | null
  created_at?: string
}

export interface LoomImportJobRowsResponse {
  data: LoomImportJobRow[]
  page: number
  limit: number
  total: number
}

export interface LoomOrderLine {
  id?: string
  external_order_id?: string
  external_id?: string
  order_line_status?: string
  ean?: string | null
  offer_id?: string | null
  operator_sku?: string | null
  provider_sku?: string | null
  product_title?: string | null
  title?: string | null
  product_name?: string | null
  image?: string | null
  currency?: string | null
  currency_iso_code?: string | null
  line_price?: number | null
  origin_unit_price?: number | null
  total_line_price?: number | null
  quantity?: number | null
  qty_accepted?: number | null
  qty_rejected?: number | null
  qty_shipped?: number | null
  leadtime_to_ship?: number | null
  lead_time_to_ship?: number | null
  delivery_date?: { earliest?: string | null; latest?: string | null } | null
  taxes?: Array<{ amount?: number; code?: string; origin_unit_amount?: number; rate?: number }> | null
  returns?: Array<{
    refund_id?: string
    id?: string
    amount?: number
    type?: string
    returned_quantity?: number
    status?: string
    created_at?: string
    updated_at?: string | null
  }> | null
  shipment_id?: string | null
  created_at?: string | null
  updated_at?: string | null
  [key: string]: unknown
}

export interface LoomOrderAddress {
  first_name?: string | null
  last_name?: string | null
  company?: string | null
  company_2?: string | null
  street_1?: string | null
  street_2?: string | null
  additional_info?: string | null
  internal_additional_info?: string | null
  city?: string | null
  state?: string | null
  zip_code?: string | null
  country?: string | null
  country_iso_code?: string | null
  phone?: string | null
  phone_secondary?: string | null
  civility?: string | null
}

export interface LoomOrder {
  id?: string
  order_id: string
  status: string
  shop_id?: string | null
  channel_code?: string | null
  locale_code?: string | null
  currency?: string | null
  total_amount?: number | null
  payment_method?: string | null
  source?: string | null
  courier?: string | null
  tracking_id?: string | null
  customer?: {
    first_name?: string | null
    last_name?: string | null
    email?: string | null
    phone?: string | null
    customer_phone?: string | null
    locale?: string | null
    billing_address?: LoomOrderAddress | null
    shipping_address?: LoomOrderAddress | null
  } | null
  order_lines?: LoomOrderLine[] | null
  shipments?: Array<{
    shipment_id?: string
    courier?: string
    tracking_id?: string
    tracking_url?: string
    external_system_id?: string
  }> | null
  created_at?: string | null
  updated_at?: string | null
  [key: string]: unknown
}

export interface LoomOrdersMeta {
  page: number | null
  limit: number
  count: number | null
  last_id: string | null
  last_created_at: string | null
}

export interface LoomOrdersListResponse {
  data: LoomOrder[]
  meta: LoomOrdersMeta
}

export interface LoomClientOptions {
  baseUrl: string
  apiKey: string
  fetchFn?: typeof fetch
  sleepFn?: (ms: number) => Promise<void>
  minRequestIntervalMs?: number
  maxRetries?: number
  timeoutMs?: number
}

// Global per-API-key rate limiter state so concurrent calls sharing a key stay under 10 req/s
const keyRateLimitQueues = new Map<string, Promise<void>>()
const keyLastRequestAt = new Map<string, number>()

function hashKeyForRateLimiter(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16)
}

async function waitForRateLimitSlot(
  apiKey: string,
  minIntervalMs: number,
  sleepFn: (ms: number) => Promise<void>
): Promise<void> {
  if (minIntervalMs <= 0) return
  const keyId = hashKeyForRateLimiter(apiKey)
  const prev = keyRateLimitQueues.get(keyId) || Promise.resolve()

  const next = prev.then(async () => {
    const now = Date.now()
    const last = keyLastRequestAt.get(keyId) || 0
    const elapsed = now - last
    if (elapsed < minIntervalMs) {
      await sleepFn(minIntervalMs - elapsed)
    }
    keyLastRequestAt.set(keyId, Date.now())
  })

  keyRateLimitQueues.set(keyId, next.catch(() => {}))
  await next
}

export function buildLoomQueryString(params: Record<string, string | number | boolean | string[] | undefined | null>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) {
      const paramKey = key.endsWith('[]') ? key : `${key}[]`
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') {
          search.append(paramKey, String(item))
        }
      }
    } else {
      search.set(key, String(value))
    }
  }
  return search.toString()
}

export function parseLoomErrorBody(status: number, bodyText: string): {
  message: string
  code?: string
  fieldErrors?: Record<string, string | string[]>
} {
  if (!bodyText) {
    return { message: `HTTP ${status}` }
  }

  const trimmed = bodyText.trim()
  if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html')) {
    return { message: `HTTP ${status}: Unerwartete HTML-Antwort (ungültige Base URL oder Gateway-Fehler)` }
  }

  try {
    const parsed = JSON.parse(trimmed)
    const code = typeof parsed?.code === 'string' ? parsed.code : undefined

    // Shape 1: Auth / order errors -> { code, message, errors }
    if (typeof parsed?.message === 'string' && parsed.message.trim()) {
      const details =
        parsed.errors && typeof parsed.errors === 'object' && !Array.isArray(parsed.errors)
          ? Object.entries(parsed.errors)
              .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
              .join('; ')
          : Array.isArray(parsed.errors) && parsed.errors.length > 0
          ? parsed.errors.map((e: any) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ')
          : ''
      return {
        message: details ? `${parsed.message} (${details})` : parsed.message,
        code,
        fieldErrors:
          parsed.errors && typeof parsed.errors === 'object' && !Array.isArray(parsed.errors)
            ? parsed.errors
            : undefined,
      }
    }

    // Shape 2: Validation errors -> { errors: { field: "message" } }
    if (parsed?.errors && typeof parsed.errors === 'object') {
      if (Array.isArray(parsed.errors)) {
        const msg = parsed.errors.map((e: any) => (typeof e === 'string' ? e : e?.message || e?.reason || JSON.stringify(e))).join('; ')
        return { message: msg || `HTTP ${status}`, code }
      }
      const fieldErrors = parsed.errors as Record<string, string | string[]>
      const msg = Object.entries(fieldErrors)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
        .join('; ')
      return { message: msg || `HTTP ${status}`, code, fieldErrors }
    }
  } catch {
    // Non-JSON error body
  }

  return { message: trimmed.slice(0, 300) }
}

const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class LoomApiClient {
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly fetchFn: typeof fetch
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly minRequestIntervalMs: number
  private readonly maxRetries: number
  private readonly timeoutMs: number

  constructor(options: LoomClientOptions) {
    this.baseUrl = normalizeLoomBaseUrl(options.baseUrl)
    this.apiKey = (options.apiKey || '').trim()
    this.fetchFn = options.fetchFn || fetch
    this.sleepFn = options.sleepFn || DEFAULT_SLEEP
    // Stay safely under 10 req/s per API key (~9 req/s max = 115ms spacing)
    this.minRequestIntervalMs = options.minRequestIntervalMs ?? 115
    this.maxRetries = options.maxRetries ?? 5
    this.timeoutMs = options.timeoutMs ?? 20000
  }

  private assertConfigured() {
    if (!this.baseUrl) {
      throw new LoomApiError('Loom Base URL ist nicht konfiguriert.', { status: 0, code: 'MISSING_BASE_URL' })
    }
    if (!this.apiKey) {
      throw new LoomApiError('Loom API-Key fehlt.', { status: 0, code: 'MISSING_API_KEY' })
    }
  }

  /**
   * Exponential backoff for transient 429/502/503/5xx & network errors:
   * 1s, 2s, 4s, 8s, 16s, 32s, capped at 60s.
   */
  private computeBackoffMs(attempt: number, retryAfterHeader?: string | null): number {
    if (retryAfterHeader) {
      const sec = parseInt(retryAfterHeader, 10)
      if (!isNaN(sec) && sec >= 0) {
        return Math.min(60000, sec * 1000)
      }
      const dateMs = Date.parse(retryAfterHeader)
      if (!isNaN(dateMs) && dateMs > Date.now()) {
        return Math.min(60000, dateMs - Date.now())
      }
    }
    return Math.min(60000, 1000 * Math.pow(2, attempt))
  }

  async request<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    options?: {
      query?: Record<string, string | number | boolean | string[] | undefined | null>
      body?: unknown
      headers?: Record<string, string>
      allowStatusCodes?: number[]
    }
  ): Promise<{ status: number; data: T }> {
    this.assertConfigured()

    const qs = options?.query ? buildLoomQueryString(options.query) : ''
    const cleanPath = path.startsWith('/') ? path : `/${path}`
    const url = `${this.baseUrl}${cleanPath}${qs ? `?${qs}` : ''}`

    const headers: Record<string, string> = {
      'X-Api-Key': this.apiKey,
      Accept: 'application/json',
      ...(options?.headers || {}),
    }

    let serializedBody: string | undefined
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      serializedBody = JSON.stringify(options.body)
    }

    let attempt = 0
    while (true) {
      await waitForRateLimitSlot(this.apiKey, this.minRequestIntervalMs, this.sleepFn)

      let response: Response
      try {
        response = await this.fetchFn(url, {
          method,
          cache: 'no-store',
          headers,
          body: serializedBody,
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (networkErr: any) {
        if (attempt < this.maxRetries) {
          const delayMs = this.computeBackoffMs(attempt)
          attempt++
          await this.sleepFn(delayMs)
          continue
        }
        throw new LoomApiError(
          `Netzwerkfehler bei Loom API (${method} ${cleanPath}): ${networkErr?.message || String(networkErr)}`,
          { status: 0, code: 'NETWORK_ERROR' }
        )
      }

      const isRetryableStatus = response.status === 429 || response.status === 502 || (response.status >= 500 && response.status <= 599)
      if (isRetryableStatus && attempt < this.maxRetries) {
        const delayMs = this.computeBackoffMs(attempt, response.headers?.get('retry-after'))
        attempt++
        await this.sleepFn(delayMs)
        continue
      }

      const bodyText = await response.text()
      const allowed = options?.allowStatusCodes || []

      if (!response.ok && !allowed.includes(response.status)) {
        const parsedErr = parseLoomErrorBody(response.status, bodyText)
        throw new LoomApiError(
          `Loom API Error (${response.status}): ${parsedErr.message}`,
          {
            status: response.status,
            code: parsedErr.code,
            fieldErrors: parsedErr.fieldErrors,
            rawBody: bodyText,
          }
        )
      }

      if (response.status === 204 || !bodyText.trim()) {
        return { status: response.status, data: null as T }
      }

      const trimmed = bodyText.trim()
      if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html')) {
        throw new LoomApiError(
          `Loom API lieferte HTML statt JSON (${response.status}). Bitte Base URL prüfen.`,
          { status: response.status, rawBody: bodyText.slice(0, 300) }
        )
      }

      const json = JSON.parse(trimmed) as T
      return { status: response.status, data: json }
    }
  }

  /**
   * Read-only health/auth check using GET /v1/carriers?limit=1
   */
  async testConnection(): Promise<{ ok: boolean; carrierCount?: number; message: string }> {
    const res = await this.request<{ data?: any[]; meta?: { total?: number } }>('GET', '/v1/carriers', {
      query: { page: 1, limit: 1 },
    })
    const total = res.data?.meta?.total ?? (Array.isArray(res.data?.data) ? res.data.data.length : undefined)
    return {
      ok: true,
      carrierCount: typeof total === 'number' ? total : undefined,
      message:
        typeof total === 'number'
          ? `Verbindung erfolgreich! (${total} Carrier im Gateway verfügbar)`
          : 'Verbindung zur Loom Seller API erfolgreich hergestellt!',
    }
  }

  async getCarriers(): Promise<LoomCarrier[]> {
    const all: LoomCarrier[] = []
    let page = 1
    // Loom GET /v1/carriers accepts limit up to 500
    const limit = 500

    while (page <= 20) {
      const res = await this.request<{
        data?: Array<{ code?: string; carrier_code?: string; name?: string; label?: string }>
        meta?: { page?: number; limit?: number; total?: number }
      }>('GET', '/v1/carriers', {
        query: { page, limit },
      })

      const rows = Array.isArray(res.data?.data) ? res.data.data : []
      for (const row of rows) {
        const code = String(row.code || row.carrier_code || '').trim()
        if (!code) continue
        all.push({
          code,
          name: String(row.name || row.label || code).trim(),
        })
      }

      const total = res.data?.meta?.total
      if (rows.length < limit || (typeof total === 'number' && all.length >= total)) {
        break
      }
      page++
    }

    return all
  }

  async getReasons(action: 'refund' | 'cancel' | 'reject'): Promise<LoomRefundReason[]> {
    const res = await this.request<{ data?: LoomRefundReason[] }>('GET', '/v1/reasons', {
      query: { action },
    })
    return Array.isArray(res.data?.data) ? res.data.data : []
  }

  async listInventory(params?: {
    page?: number
    limit?: number
    status?: string[]
    eans?: string[]
    search?: string
  }): Promise<LoomInventoryListResponse> {
    const limit = Math.min(500, Math.max(1, params?.limit ?? 500))
    const res = await this.request<LoomInventoryListResponse>('GET', '/v1/inventory', {
      query: {
        page: params?.page ?? 1,
        limit,
        'status[]': params?.status,
        'eans[]': params?.eans,
        search: params?.search,
      },
    })
    return {
      data: Array.isArray(res.data?.data) ? res.data.data : [],
      page: res.data?.page ?? (params?.page ?? 1),
      limit: res.data?.limit ?? limit,
      total: res.data?.total ?? 0,
    }
  }

  async upsertInventory(item: {
    sku?: string
    ean?: string
    price: number
    discounted_price: number
    quantity: number
  }): Promise<{ status: number; data: LoomInventoryRecord }> {
    return this.request<LoomInventoryRecord>('POST', '/v1/inventory', {
      body: item,
    })
  }

  async updateInventoryById(
    id: string,
    patch: {
      price?: number
      discounted_price?: number
      quantity?: number
    }
  ): Promise<LoomInventoryRecord> {
    const res = await this.request<LoomInventoryRecord>('PUT', `/v1/inventory/${encodeURIComponent(id)}`, {
      body: patch,
    })
    return res.data
  }

  async submitInventoryBulk(
    rows: Array<{
      sku?: string
      ean?: string
      price: number
      discounted_price?: number
      quantity: number
    }>,
    options?: {
      idempotencyKey?: string
      correlationId?: string
    }
  ): Promise<{ id: string; status: string }> {
    const headers: Record<string, string> = {
      'Idempotency-Key': options?.idempotencyKey || crypto.randomUUID(),
    }
    if (options?.correlationId) {
      headers['X-Correlation-Id'] = options.correlationId
    }
    const res = await this.request<{ id: string; status: string }>('POST', '/v1/inventory/bulk', {
      body: rows,
      headers,
    })
    return res.data
  }

  async getInventoryBulkStatus(jobId: string): Promise<LoomImportJobStatus> {
    const res = await this.request<LoomImportJobStatus>('GET', `/v1/inventory/bulk/${encodeURIComponent(jobId)}`)
    return res.data
  }

  async getInventoryBulkRows(
    jobId: string,
    params?: { status?: 'pending' | 'processing' | 'success' | 'failed'; page?: number; limit?: number }
  ): Promise<LoomImportJobRowsResponse> {
    const limit = Math.min(500, Math.max(1, params?.limit ?? 500))
    const res = await this.request<LoomImportJobRowsResponse>(
      'GET',
      `/v1/inventory/bulk/${encodeURIComponent(jobId)}/rows`,
      {
        query: {
          status: params?.status,
          page: params?.page ?? 1,
          limit,
        },
      }
    )
    return {
      data: Array.isArray(res.data?.data) ? res.data.data : [],
      page: res.data?.page ?? (params?.page ?? 1),
      limit: res.data?.limit ?? limit,
      total: res.data?.total ?? 0,
    }
  }

  async listProducts(params?: {
    page?: number
    limit?: number
    status?: string[]
    sku?: string
    ean?: string
    partner_sku?: string
    provider_sku?: string
  }): Promise<{ data: any[]; meta: LoomOrdersMeta }> {
    // Loom GET /v1/products rejects limit > 100 with 400 VALIDATION_ERROR
    const limit = Math.min(100, Math.max(1, params?.limit ?? 100))
    const res = await this.request<{ data: any[]; meta: LoomOrdersMeta }>('GET', '/v1/products', {
      query: {
        page: params?.page ?? 1,
        limit,
        'status[]': params?.status,
        sku: params?.sku,
        ean: params?.ean,
        partner_sku: params?.partner_sku,
        provider_sku: params?.provider_sku,
      },
    })
    return {
      data: Array.isArray(res.data?.data) ? res.data.data : [],
      meta: res.data?.meta || { page: params?.page ?? 1, limit, count: null, last_id: null, last_created_at: null },
    }
  }

  async listOrders(params?: {
    page?: number
    limit?: number
    statuses?: string[]
    order_id?: string
    created_from?: Date | string
    created_to?: Date | string
    updated_from?: Date | string
    updated_to?: Date | string
  }): Promise<LoomOrdersListResponse> {
    const formatDateParam = (val?: Date | string) => {
      if (!val) return undefined
      if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(val.trim())) {
        return val.trim()
      }
      return formatLoomUtcTimestamp(val)
    }

    // Loom GET /v1/orders rejects limit > 100 with 400 VALIDATION_ERROR
    const limit = Math.min(100, Math.max(1, params?.limit ?? 100))
    const res = await this.request<LoomOrdersListResponse>('GET', '/v1/orders', {
      query: {
        page: params?.page ?? 1,
        limit,
        'statuses[]': params?.statuses,
        order_id: params?.order_id,
        created_from: formatDateParam(params?.created_from),
        created_to: formatDateParam(params?.created_to),
        updated_from: formatDateParam(params?.updated_from),
        updated_to: formatDateParam(params?.updated_to),
      },
    })
    return {
      data: Array.isArray(res.data?.data) ? res.data.data : [],
      meta: res.data?.meta || { page: params?.page ?? 1, limit, count: null, last_id: null, last_created_at: null },
    }
  }

  async acceptOrder(
    logisticalOrderId: string,
    orderLines: Array<{ operator_sku?: string; provider_sku?: string; ean?: string }>
  ): Promise<{ order: LoomOrder & { logistical_order_id?: string; errors?: Record<string, string> }; hasLineErrors: boolean }> {
    const res = await this.request<LoomOrder & { logistical_order_id?: string; errors?: Record<string, string> }>(
      'POST',
      `/v2/orders/${encodeURIComponent(logisticalOrderId)}`,
      {
        body: { order_lines: orderLines },
      }
    )
    const hasLineErrors = Boolean(res.data?.errors && Object.keys(res.data.errors).length > 0)
    return { order: res.data, hasLineErrors }
  }

  async registerShipments(
    logisticalOrderId: string,
    shipments: Array<{
      courier: string
      tracking_id: string
      tracking_url?: string
      external_system_id?: string
      is_shipped?: boolean
      order_lines: Array<{ operator_sku?: string; provider_sku?: string; ean?: string }>
    }>
  ): Promise<{
    success: Array<{ shipment_id?: string; courier?: string; tracking_id?: string; tracking_url?: string; external_system_id?: string }>
    errors: Array<{ reason?: string; message?: string } | string>
  }> {
    const res = await this.request<any>(
      'POST',
      `/v1/orders/${encodeURIComponent(logisticalOrderId)}/shipments`,
      {
        body: shipments,
      }
    )
    return {
      success: Array.isArray(res.data?.success) ? res.data.success : [],
      errors: Array.isArray(res.data?.errors) ? res.data.errors : [],
    }
  }

  async updateShipment(
    logisticalOrderId: string,
    shipmentId: string,
    patch: {
      courier?: string
      tracking_id?: string
      tracking_url?: string
      external_system_id?: string
      is_shipped?: boolean
      order_lines?: Array<{ operator_sku?: string; provider_sku?: string; ean?: string }>
    }
  ): Promise<any> {
    const res = await this.request<any>(
      'PUT',
      `/v1/orders/${encodeURIComponent(logisticalOrderId)}/shipments/${encodeURIComponent(shipmentId)}`,
      { body: patch }
    )
    return res.data
  }

  async refundOrder(
    logisticalOrderId: string,
    orderLines: Array<{
      external_refund_id: string
      operator_sku?: string
      provider_sku?: string
      ean?: string
      qty_returned?: number
      refund_amount?: number
      refund_fee?: number
      refund_reason_code: string
    }>
  ): Promise<{
    status: number
    successes: Record<string, string> | Array<Record<string, string>>
    errors: Record<string, string> | Array<Record<string, string>>
  }> {
    const res = await this.request<any>(
      'POST',
      `/v2/orders/${encodeURIComponent(logisticalOrderId)}/refunds`,
      {
        body: { order_lines: orderLines },
        allowStatusCodes: [400],
      }
    )
    return {
      status: res.status,
      successes: res.data?.successes || {},
      errors: res.data?.errors || {},
    }
  }
}
