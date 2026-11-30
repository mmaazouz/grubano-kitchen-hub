import { NextResponse } from 'next/server'
import { resolveSessionAccount } from '@/lib/session-account'
import { prisma } from '@/lib/prisma'
import { isMissionsEnabled } from '@/lib/missions'
import { offeredMissionsForCourier } from '@/lib/mission-attribution'
import { serializeMission } from '@/lib/mission-serialize'
import { isLogisticsEnabled } from '@/lib/logistics-account'

export const dynamic = 'force-dynamic'

// ── GET /api/logistics/missions — the OFFERED missions the connected courier may
// freely accept (brick 3, Agent 124). Gated by LOGISTICS_MISSIONS_ENABLED → 404 when
// OFF (the feature does not exist yet). Owner-scoped: the courier is resolved from the
// session e-mail → their LogisticsProfile (no client id → no IDOR). The eligibility +
// already-declined filtering is done by lib/mission-attribution (brick 2), reused as-is.
// NO money is computed (priceCents is passed through as inert data).
// S1 (privacy): this OFFER list is broadcast to the whole eligible pool, so the exact client
// drop-off is MASKED to a zone/quartier (maskDropoff) — the full address is revealed only once a
// courier has claimed the mission (they are no longer part of an anonymous pool).
export async function GET() {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isLogisticsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  if (!isMissionsEnabled()) {
    return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 })
  }
  try {
    // R95 — CURRENT DB e-mail of the stable session account (status), never the JWT e-mail (stale after an e-mail change, reclaimable by another account).
    const acct = await resolveSessionAccount()
    const email = acct.ok ? acct.account.email : null
    if (!email) return NextResponse.json({ ok: false, error: 'Non autorisé' }, { status: 401 })

    const profile = await prisma.logisticsProfile.findUnique({ where: { email }, select: { id: true } })
    if (!profile) return NextResponse.json({ ok: false, error: 'Profil livreur introuvable' }, { status: 403 })

    // Reuses brick 2 — returns [] for a non-active courier / flag OFF, excludes declined.
    const missions = await offeredMissionsForCourier(profile.id)
    return NextResponse.json({ ok: true, missions: missions.map((m) => serializeMission(m, { maskDropoff: true })) })
  } catch (err) {
    console.error('[GET /api/logistics/missions]', err)
    return NextResponse.json({ ok: false, error: 'Erreur serveur' }, { status: 500 })
  }
}
