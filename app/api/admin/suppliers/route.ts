import { NextResponse } from 'next/server'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { prisma } from '@/lib/prisma'
import { isSupplierEnabled } from '@/lib/supplier-account'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── GET /api/admin/suppliers — ADMIN supplier moderation console (Agent 85) ──────
// READ-ONLY list of every SupplierProfile with its business status + the stored
// vetting / registry-verification VERDICT (displayed, NEVER recomputed here).
// ADMIN-only, with the SAME guard as /api/admin/influencer-verifications (session
// role/roles, 401 then 403). Optional ?status= filter.
//
// Activate / suspend is the EXISTING admin route POST /api/supplier/admin/status
// (admin-only, idempotent, BUSINESS-STATUS only — never money). This route only
// READS profiles → 100% off the money path: it imports NO payment/Connect/payout
// lib and selects NO Stripe/Connect/payout field (payouts stay hard-gated by KYB).


const VALID_STATUS = ['pending', 'active', 'suspended', 'rejected'] as const

export async function GET(req: Request) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isSupplierEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // R94 — admin re-read from the DB by the STABLE session id (status + role SET, same rule as
  // the JWT role/roles check it replaces), never from the JWT claims fixed at sign-in.
  const gate = await checkAdmin()
  if (!gate.ok) return adminGateResponse(gate)

  const statusParam = new URL(req.url).searchParams.get('status')
  const where = statusParam && (VALID_STATUS as readonly string[]).includes(statusParam)
    ? { status: statusParam }
    : {}

  const suppliers = await prisma.supplierProfile.findMany({
    where,
    // pending first (action needed), then most recently registered.
    orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    select: {
      id:                 true,
      email:              true,
      companyName:        true,
      contactName:        true,
      city:               true,
      status:             true,
      // marketplace visibility gate (Agent 111) — surfaces the coherence review queue.
      marketplaceCoherencePending: true,
      // the stored verdicts — DISPLAYED, not recomputed.
      vettingVerdict:     true,
      vettingReason:      true,
      vettingAt:          true,
      verificationStatus: true,
      siren:              true,
      officialName:       true,
      createdAt:          true,
    },
  })

  return NextResponse.json({ ok: true, suppliers })
}
