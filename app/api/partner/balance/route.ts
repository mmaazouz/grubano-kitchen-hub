import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { resolveSessionAccount, sameAccountEmail } from '@/lib/session-account'
import { computePartnerBalance, type PartnerBalance } from '@/lib/partner-balance'

export const dynamic = 'force-dynamic'

// ── GET /api/partner/balance — the SESSION partner's balance(s) (P4.2) ────────
// READ-ONLY. Returns earned / paid / available (cents) for each payable entity the
// connected partner owns, resolved ENTIRELY from the SESSION ACCOUNT — never a client id
// (no IDOR). 401 without a session. NO write, NO money movement (= P4.3).
// R95 — the account is the stable session id re-read from the DB (login status):
// creator / supplier rows are selected by the CURRENT DB e-mail (never the JWT e-mail,
// which can be stale and reclaimed by another account); restaurant(s) by the DB id.
// Access rules are otherwise unchanged (no new role requirement — see BILAN R95).
//
// Franchise + logistics are intentionally omitted (their payable balance is not
// defined until P4.3 — see lib/partner-balance).

export async function GET() {
  const res = await resolveSessionAccount()
  if (!res.ok) {
    return NextResponse.json(
      { error: res.status === 401 ? 'Non autorisé' : res.status === 503 ? 'Service momentanément indisponible' : 'Accès refusé' },
      { status: res.status },
    )
  }
  const { account } = res

  const balances: Array<PartnerBalance & { name?: string }> = []

  // Creator (by the account's CURRENT e-mail).
  const creator = await prisma.creator.findUnique({ where: { email: account.email }, select: { id: true, email: true } })
  if (creator && sameAccountEmail(creator.email, account.email)) balances.push(await computePartnerBalance('creator', creator.id))

  // Supplier (by the account's CURRENT e-mail).
  const supplier = await prisma.supplierProfile.findUnique({ where: { email: account.email }, select: { id: true, email: true } })
  if (supplier && sameAccountEmail(supplier.email, account.email)) balances.push(await computePartnerBalance('supplier', supplier.id))

  // Restaurant(s) owned by the session operator (one balance per establishment).
  const restaurants = await prisma.restaurant.findMany({
    where:  { operatorId: account.id, archivedAt: null },
    select: { id: true, name: true },
  })
  for (const r of restaurants) {
    const bal = await computePartnerBalance('restaurant', r.id)
    balances.push({ ...bal, name: r.name })
  }

  return NextResponse.json({ balances })
}
