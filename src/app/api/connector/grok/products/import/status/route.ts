import { NextResponse } from 'next/server'
import { authenticateGrokRequest } from '@/lib/grok-connector/auth'
import { executeTool } from '@/lib/grok-connector/tools'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const authResult = await authenticateGrokRequest(req)
  if (!authResult.success) return authResult.response

  const { searchParams } = new URL(req.url)
  const integrationId = searchParams.get('integrationId') || undefined
  const jobId = searchParams.get('jobId') || undefined

  const result = await executeTool(
    'get_marketplace_import_status',
    { integrationId, jobId },
    authResult.auth
  )

  return NextResponse.json(result, { status: result.success ? 200 : 400 })
}
