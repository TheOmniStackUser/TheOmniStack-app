import { NextResponse } from 'next/server'
import { authenticateGrokRequest } from '@/lib/grok-connector/auth'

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

async function handleBatchShippingLabels(req: Request) {
  const authResult = await authenticateGrokRequest(req)
  if (!authResult.success) return authResult.response

  const url = new URL(req.url)
  let orderIds: string[] = []

  // Check query params (?ids=id1,id2)
  const idsParam = url.searchParams.get('ids') || url.searchParams.get('orderIds')
  if (idsParam) {
    orderIds = idsParam
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  }

  let body: Record<string, unknown> = {}
  // Check JSON body if POST and not yet found
  if (req.method === 'POST') {
    try {
      const parsed: unknown = await req.json().catch(() => ({}))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>
      }
      if (Array.isArray(body.orderIds)) {
        orderIds = body.orderIds.map((id: unknown) => String(id).trim()).filter(Boolean)
      } else if (Array.isArray(body.ids)) {
        orderIds = body.ids.map((id: unknown) => String(id).trim()).filter(Boolean)
      }
    } catch {
      // Body parsing ignored if empty or query params used
    }
  }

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

  if (orderIds.length === 0) {
    return NextResponse.json(
      {
        success: false,
        error:
          'No order IDs provided. Please provide an array of orderIds in the request body or via ?ids=id1,id2.',
      },
      { status: 400 }
    )
  }

  try {
    const { executeTool } = await import('@/lib/grok-connector/tools')
    const toolResult = await executeTool(
      'generate_bulk_shipping_labels',
      {
        orderIds,
        carrier,
        parcelClass,
        dhlProduct,
        withReturnLabel,
        weightKg,
        replaceExisting,
      },
      authResult.auth
    )

    if (!toolResult.success) {
      return NextResponse.json(toolResult, { status: 400 })
    }

    const resultData = toolResult.data
    const wantsPdf =
      url.searchParams.get('format') === 'pdf' ||
      url.searchParams.get('download') === 'true' ||
      req.headers.get('accept')?.includes('application/pdf')

    if (wantsPdf) {
      const pdfBuffer = Buffer.from(resultData.pdfBase64, 'base64')
      return new Response(new Uint8Array(pdfBuffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="${resultData.filename}"`,
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        },
      })
    }

    return NextResponse.json({
      success: true,
      data: resultData,
    })
  } catch (err: unknown) {
    console.error('[Connector Bulk ShippingLabels] Error:', err)
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Failed to generate bulk shipping labels.',
      },
      { status: 500 }
    )
  }
}

export async function GET(req: Request) {
  return handleBatchShippingLabels(req)
}

export async function POST(req: Request) {
  return handleBatchShippingLabels(req)
}
