import { trustedOrigin } from '@/lib/trusted-origin'
import { NextResponse } from 'next/server'
import { resolveSessionAccount } from '@/lib/session-account'
import { prisma } from '@/lib/prisma'
import { isConnectOnboardingEnabled, startConnectOnboarding, syncConnectStatus } from '@/lib/connect-onboarding'
import { isLogisticsEnabled } from '@/lib/logistics-account'

export const dynamic = 'force-dynamic'

// ── /api/logistics/connect — Logistics Stripe Connect onboarding (TEST, P4.1) ─
// POST: start (or resume) the connected courier's OWN Express onboarding, gated by
// LOGISTICS_CONNECT_ENABLED (default OFF). GET: reflect the live onboarding status.
// Scoped to the SESSION logistics profile (by email — never a body id). NO
// charge/payout here (= P4.3). Mirror of /api/supplier/connect.

async function callerLogistics() {
  // R95 — CURRENT DB e-mail of the stable session account (status), never the JWT e-mail (stale after an e-mail change, reclaimable by another account).
  const acct = await resolveSessionAccount()
  const email = acct.ok ? acct.account.email : null
  if (!email) return null
  return prisma.logisticsProfile.findUnique({
    where:  { email },
    select: { id: true, status: true, stripeAccountId: true, payoutStatus: true, partnerType: true },
  })
}

export async function POST(req: Request) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isLogisticsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    if (!isConnectOnboardingEnabled('logistics')) {
      return NextResponse.json({ error: 'Onboarding paiements indisponible', gated: true }, { status: 403 })
    }
    const profile = await callerLogistics()
    if (!profile) return NextResponse.json({ error: 'Profil logistique introuvable' }, { status: 401 })
    // Mirror the supplier gate: only an ACTIVE partner may start payout onboarding.
    if (profile.status !== 'active') {
      return NextResponse.json({ error: 'Compte logistique non activé' }, { status: 403 })
    }

    const origin = trustedOrigin()
    // P4.3 ÉTAPE 5 — pin Stripe business_type from the courier's declared partnerType
    // (company → company, else individual). Applied only when the Express account is first
    // created; a re-run reuses the stored account (idempotent).
    const businessType = profile.partnerType === 'company' ? 'company' : 'individual'
    const { url, accountId } = await startConnectOnboarding(
      'logistics',
      { id: profile.id, accountId: profile.stripeAccountId, businessType },
      {
        returnUrl:  `${origin}/logistics/dashboard?connect=return`,
        refreshUrl: `${origin}/logistics/dashboard?connect=refresh`,
      },
    )
    return NextResponse.json({ url, accountId })
  } catch (err) {
    console.error('[POST /api/logistics/connect]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}

export async function GET() {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isLogisticsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const profile = await callerLogistics()
  if (!profile) return NextResponse.json({ error: 'Profil logistique introuvable' }, { status: 401 })
  const status = await syncConnectStatus('logistics', {
    id: profile.id, accountId: profile.stripeAccountId, status: profile.payoutStatus,
  })
  return NextResponse.json({ status, hasAccount: !!profile.stripeAccountId })
}
