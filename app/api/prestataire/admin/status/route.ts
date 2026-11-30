import { NextResponse } from 'next/server'
import { z } from 'zod'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { prisma } from '@/lib/prisma'
import { ensurePrestataireOperator, isPrestataireEnabled } from '@/lib/prestataire-account'
import { propagateVerifiedCompanyIdentity } from '@/lib/identity-propagation'
import { rateLimit } from '@/lib/rate-limit'
import { recordAdminAudit } from '@/lib/admin-audit'

export const dynamic = 'force-dynamic'

// ── POST /api/prestataire/admin/status — ADMIN-only (clone of supplier admin) ──
// Sets a prestataire's BUSINESS status (active|suspended|rejected|pending). On 'active'
// it also activates the passwordless Operator + grafts the 'prestataire' role (cumul-
// safe). SAFETY: business status only — it gates VISIBILITY, NEVER money (no payout is
// even wired in P1). Idempotent. 404 when the role flag is OFF.

const bodySchema = z.object({
  email:  z.string().email(),
  status: z.enum(['active', 'suspended', 'rejected', 'pending']),
})

export async function POST(req: Request) {
  const limited = rateLimit(req, 'admin_prestataire_status', { limitDefault: 30, windowDefault: 60 })
  if (limited) return limited
  if (!isPrestataireEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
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
    const email  = parsed.data.email.trim().toLowerCase()
    const status = parsed.data.status

    const profile = await prisma.prestataireProfile.findUnique({ where: { email } })
    if (!profile) {
      return NextResponse.json({ error: 'Prestataire introuvable' }, { status: 404 })
    }

    if (profile.status !== status) {
      await prisma.prestataireProfile.update({ where: { id: profile.id }, data: { status } })
    }

    // Activating also provisions/activates the passwordless login + grants the
    // 'prestataire' role (never clobbers a non-prestataire account that owns this email).
    let bridge: unknown = null
    if (status === 'active') {
      bridge = await ensurePrestataireOperator(
        profile.email,
        profile.contactName || profile.companyName,
        { activate: true },
      )
      await propagateVerifiedCompanyIdentity({
        email:              profile.email,
        siren:              profile.siren,
        officialName:       profile.officialName,
        verificationStatus: profile.verificationStatus,
      })
    }

    await recordAdminAudit({
      actorId:    user?.id ?? '',
      actorEmail: user?.email ?? null,
      action:     'prestataire.status',
      targetType: 'prestataire',
      targetId:   email,
      metadata:   { status },
      req,
    })

    return NextResponse.json({ ok: true, status, bridge })
  } catch (err) {
    console.error('[POST /api/prestataire/admin/status]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
