import { NextResponse } from 'next/server'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { computeAdminOverview } from '@/lib/admin-overview'

export const dynamic = 'force-dynamic'

// ── GET /api/admin/overview — platform KPIs, READ-ONLY, cross-operator (ADM1) ────
// Admin-only. Session → operator → role SET (readOperatorRoles) must include 'admin'.
// Returns the same aggregate the /admin index renders SSR. Moves no money, writes
// nothing; every figure is a count or a SUM of stored LedgerEntry cents.
export async function GET() {
  // R94 — admin re-read by the STABLE session id (status + role SET — same union rule as the
  // readOperatorRoles check it replaces), never via the mutable JWT e-mail.
  const gate = await checkAdmin()
  if (!gate.ok) return adminGateResponse(gate)

  const overview = await computeAdminOverview()
  return NextResponse.json({ overview })
}
