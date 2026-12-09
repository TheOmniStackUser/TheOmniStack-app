import { NextResponse } from 'next/server'
import { authenticateGrokRequest } from '@/lib/grok-connector/auth'
import { executeTool } from '@/lib/grok-connector/tools'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const authResult = await authenticateGrokRequest(req)
  if (!authResult.success) return authResult.response

  const { searchParams } = new URL(req.url)
  const orderId = searchParams.get('orderId') || searchParams.get('order_id') || undefined
  const country = searchParams.get('country') || undefined

  const result = await executeTool(
    'list_dhl_products',
    { orderId, country },
    authResult.auth
  )

  return NextResponse.json(result, { status: result.success ? 200 : 400 })
}
