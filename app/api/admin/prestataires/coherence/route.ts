import { NextResponse } from 'next/server'
import { z } from 'zod'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { prisma } from '@/lib/prisma'
import { isPrestataireEnabled } from '@/lib/prestataire-account'
import { rateLimit } from '@/lib/rate-limit'
import { recordAdminAudit } from '@/lib/admin-audit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── POST /api/admin/prestataires/coherence — ADMIN clears the visibility gate (Agent 112, D2) ──
// Calque of /api/admin/suppliers/coherence. The lean-signup coherence check
// (lib/prestataire-coherence) keeps a fresh prestataire HIDDEN (marketplaceCoherencePending=true)
// until it passes; a 'doubt'/'bad' verdict leaves it pending for human review. This is the admin
// override: an admin reviews such a prestataire and APPROVES it → marketplaceCoherencePending=false
// (visible). 404 when the role flag is OFF (the role does not exist), then ADMIN-only (401/403),
// idempotent, ONE-DIRECTIONAL (clear only). NON-money, NON-status: it flips ONLY the visibility
// flag — never status / auth / payouts.


const bodySchema = z.object({ email: z.string().email() })

export async function POST(req: Request) {
  const limited = rateLimit(req, 'admin_prestataire_coherence', { limitDefault: 30, windowDefault: 60 })
  if (limited) return limited

  if (!isPrestataireEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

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

    const profile = await prisma.prestataireProfile.findUnique({
      where:  { email },
      select: { id: true, marketplaceCoherencePending: true },
    })
    if (!profile) return NextResponse.json({ error: 'Prestataire introuvable' }, { status: 404 })

    // Idempotent: only write when actually pending (clear → visible).
    if (profile.marketplaceCoherencePending) {
      await prisma.prestataireProfile.update({
        where: { id: profile.id },
        data:  { marketplaceCoherencePending: false },
      })
    }

    await recordAdminAudit({
      actorId:    user.id ?? '',
      actorEmail: user.email ?? null,
      action:     'prestataire.coherence',
      targetType: 'prestataire',
      targetId:   email,
      metadata:   {},
      req,
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[POST /api/admin/prestataires/coherence]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
