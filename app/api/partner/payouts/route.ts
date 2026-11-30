import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { resolveSessionAccount, sameAccountEmail } from '@/lib/session-account'
import { isConnectOnboardingEnabled } from '@/lib/connect-onboarding'

export const dynamic = 'force-dynamic'

// ── GET /api/partner/payouts — the SESSION creator's payout history (P4-UI) ───
// READ-ONLY. Returns whether the creator payout rail is enabled (the server-side
// CREATOR_CONNECT_ENABLED gate, surfaced so the client UI can hide the section
// cleanly) + the connected creator's OWN Payout rows. Owner-scoped: the creator is
// resolved from the SESSION ACCOUNT (never a client id → no IDOR); 401 without a
// session. R95 — stable session id → DB row (login status) → CURRENT DB
// e-mail keys the Creator row; the JWT e-mail (stale / reclaimable) is never used. NO write, NO money movement (payouts are triggered admin/cron — P4.3).

export async function GET() {
  const res = await resolveSessionAccount()
  if (!res.ok) {
    return NextResponse.json(
      { error: res.status === 401 ? 'Non autorisé' : res.status === 503 ? 'Service momentanément indisponible' : 'Accès refusé' },
      { status: res.status },
    )
  }
  const { account } = res

  const enabled = isConnectOnboardingEnabled('creator')

  const row = await prisma.creator.findUnique({ where: { email: account.email }, select: { id: true, email: true } })
  const creator = row && sameAccountEmail(row.email, account.email) ? row : null
  const payouts = creator
    ? await prisma.payout.findMany({
        where:   { role: 'creator', creatorId: creator.id },
        orderBy: { createdAt: 'desc' },
        select:  { id: true, amountCents: true, currency: true, status: true, paidAt: true, stripeTransferId: true, createdAt: true },
      })
    : []

  return NextResponse.json({ enabled, payouts })
}
