import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { prisma } from '@/lib/prisma'
import { callerOperator } from '@/lib/operator-session'
import { ESTABLISHMENT_COOKIE, pickEstablishment } from '@/lib/establishment'

// ── GET /api/establishments ───────────────────────────────────────────────────
// Owner-scoped list of the caller's own establishments (oldest first) plus the
// currently-selected one (resolved from the durable cookie, falling back to the
// oldest). Used by client pages that need the operator's establishments without
// the public Restaurant discovery endpoint (which only returns active rows).

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    // R98 - caller resolved by the stable session id; role/status re-read from the DB.
    const operator = await callerOperator()
    if (!operator) {
      return NextResponse.json({ error: 'Non autorisé' }, { status: 401 })
    }
    if (!['restaurant', 'admin'].includes(operator.role)) {
      return NextResponse.json({ error: 'Accès refusé' }, { status: 403 })
    }

    const restaurants = await prisma.restaurant.findMany({
      where:   { operatorId: operator.id, archivedAt: null },
      orderBy: { createdAt: 'asc' },
      select:  { id: true, name: true, city: true, isActive: true },
    })

    const current = pickEstablishment(restaurants, cookies().get(ESTABLISHMENT_COOKIE)?.value)

    return NextResponse.json({
      establishments: restaurants,
      currentId:      current?.id ?? null,
    })
  } catch (err) {
    console.error('[GET /api/establishments]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
