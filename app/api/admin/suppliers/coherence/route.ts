import { NextResponse } from 'next/server'
import { z } from 'zod'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { prisma } from '@/lib/prisma'
import { rateLimit } from '@/lib/rate-limit'
import { recordAdminAudit } from '@/lib/admin-audit'
import { isSupplierEnabled } from '@/lib/supplier-account'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── POST /api/admin/suppliers/coherence — ADMIN clears the marketplace coherence gate ──
// D2 (Agent 111). The lean-signup coherence check (lib/supplier-coherence) keeps a fresh
// supplier HIDDEN (marketplaceCoherencePending=true) until it passes; a 'doubt'/'bad'
// verdict leaves it pending for human review. This is the admin override: an admin
// reviews such a supplier and APPROVES it → marketplaceCoherencePending=false (visible).
//
// SAFETY: ADMIN-only (same session role/roles guard as /api/admin/suppliers, 401 then
// 403). Idempotent + ONE-DIRECTIONAL (clear only). NON-money, NON-status: it flips ONLY
// the visibility flag — it never touches status / auth / Operator / payouts (payouts stay
// hard-gated by Stripe Connect KYB; login + catalogue mutation stay on `status`).


const bodySchema = z.object({ email: z.string().email() })

export async function POST(req: Request) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isSupplierEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const limited = rateLimit(req, 'admin_supplier_coherence', { limitDefault: 30, windowDefault: 60 })
  if (limited) return limited

  // R94 — admin re-read from the DB by the STABLE session id (status + role SET, same rule as
  // the JWT role/roles check it replaces), never from the JWT claims fixed at sign-in.
  const gate = await checkAdmin()
  if (!gate.ok) return adminGateResponse(gate)
  const user = gate.admin

  try {
    const parsed = bodySchema.safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Données invalides' }, { status: 400 })
    }
    const email = parsed.data.email.trim().toLowerCase()

    const profile = await prisma.supplierProfile.findUnique({
      where:  { email },
      select: { id: true, marketplaceCoherencePending: true },
    })
    if (!profile) return NextResponse.json({ error: 'Fournisseur introuvable' }, { status: 404 })

    // Idempotent: only write when actually pending (clear → visible).
    if (profile.marketplaceCoherencePending) {
      await prisma.supplierProfile.update({
        where: { id: profile.id },
        data:  { marketplaceCoherencePending: false },
      })
    }

    await recordAdminAudit({
      actorId:    user.id ?? '',
      actorEmail: user.email ?? null,
      action:     'supplier.coherence',
      targetType: 'supplier',
      targetId:   email,
      metadata:   {},
      req,
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[POST /api/admin/suppliers/coherence]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
