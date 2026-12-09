import { NextResponse } from 'next/server'
import { authenticateGrokRequest } from '@/lib/grok-connector/auth'
import { executeTool } from '@/lib/grok-connector/tools'

export const dynamic = 'force-dynamic'

function getStringField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const val = obj[k]
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

function parseOptionalBoolean(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val
  if (typeof val === 'string' && val.trim() !== '') {
    return val.trim().toLowerCase() === 'true'
  }
  return undefined
}

export async function POST(
  req: Request,
  props: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateGrokRequest(req)
  if (!authResult.success) return authResult.response

  const { id } = await props.params
  const url = new URL(req.url)
  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = await req.json()
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {}

  const carrier = getStringField(body, 'carrier') || url.searchParams.get('carrier') || undefined
  const parcelClass =
    getStringField(body, 'parcelClass', 'parcel_class') ||
    url.searchParams.get('parcelClass') ||
    url.searchParams.get('parcel_class') ||
    undefined
  const dhlProduct =
    getStringField(body, 'dhlProduct', 'dhl_product') ||
    url.searchParams.get('dhlProduct') ||
    url.searchParams.get('dhl_product') ||
    undefined
  const rawWithReturnLabel =
    body.withReturnLabel ??
    body.with_return_label ??
    url.searchParams.get('withReturnLabel') ??
    url.searchParams.get('with_return_label')
  const withReturnLabel = parseOptionalBoolean(rawWithReturnLabel)
  const rawWeightKg = body.weightKg ?? body.weight_kg ?? url.searchParams.get('weightKg')
  const weightKg =
    typeof rawWeightKg === 'number'
      ? rawWeightKg
      : typeof rawWeightKg === 'string' && rawWeightKg.trim() !== ''
        ? Number(rawWeightKg)
        : undefined
  const replaceExisting =
    body.replaceExisting ?? body.replace_existing ?? (url.searchParams.get('replaceExisting') === 'true')
  const dryRun = body.dryRun ?? body.dry_run ?? (url.searchParams.get('dryRun') === 'true')

  const result = await executeTool(
    'generate_shipping_label',
    {
      orderId: id,
      carrier,
      parcelClass,
      dhlProduct,
      withReturnLabel,
      weightKg,
      replaceExisting,
      dryRun,
    },
    authResult.auth
  )
  return NextResponse.json(result, { status: result.success ? 200 : 400 })
}
