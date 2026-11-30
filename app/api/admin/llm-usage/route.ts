import { NextResponse } from 'next/server'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { getUsageOverview } from '@/lib/llm'

export const dynamic = 'force-dynamic'

// ── GET /api/admin/llm-usage — per-partner LLM usage overview (step 2, Agent 14) ─
// ADMIN-only, READ-ONLY. Reads the LlmUsage metering table: per-operator estimated
// cost for the current day + month, the configured quota, and remaining budget
// (busiest partners first). Visibility for cost governance; gates nothing.
export async function GET() {
  // R94 — admin re-read from the DB by the STABLE session id (status + role SET, same rule as
  // the JWT role/roles check it replaces), never from the JWT claims fixed at sign-in.
  const gate = await checkAdmin()
  if (!gate.ok) return adminGateResponse(gate)

  try {
    const overview = await getUsageOverview()
    return NextResponse.json(overview)
  } catch (err) {
    console.error('[GET /api/admin/llm-usage]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
