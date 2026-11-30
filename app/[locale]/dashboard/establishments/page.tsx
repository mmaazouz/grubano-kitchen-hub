import { redirect } from 'next/navigation'
import { cookies } from 'next/headers'
import { setRequestLocale } from 'next-intl/server'
import { prisma } from '@/lib/prisma'
import { resolveSessionAccount } from '@/lib/session-account'
import { ESTABLISHMENT_COOKIE, pickEstablishment } from '@/lib/establishment'
import { EmptyState } from '@/components/design-system'
import EstablishmentsManager, {
  type EstablishmentRow,
} from '@/components/dashboard/EstablishmentsManager'

// ── /dashboard/establishments ─────────────────────────────────────────────────
// Option B (commit 5B): list every establishment the operator owns, switch the
// active one, and add a new establishment (POST /api/restaurants additional:true,
// which forces isActive=false server-side for admin review). Server component:
// resolves the operator + their restaurants, hands the list to the client manager.

export const dynamic = 'force-dynamic'

export default async function EstablishmentsPage(props: { params: { locale: string } }) {
  setRequestLocale(props.params.locale)

  // R98 — identity = Operator re-read by session id (the JWT e-mail is frozen at sign-in)
  const account = await resolveSessionAccount()
  if (!account.ok) {
    redirect('/auth/magic')
  }

  const operator = await prisma.operator.findUnique({
    where:  { id: account.account.id },
    select: { id: true, role: true },
  })

  if (!operator || !['restaurant', 'admin'].includes(operator.role)) {
    return (
      <div className="mx-auto max-w-xl px-5 pt-12">
        <EmptyState
          emoji="🔒"
          title="Accès réservé aux restaurants"
          description="Cette page est uniquement disponible pour les comptes opérateurs de restaurant."
        />
      </div>
    )
  }

  const allRestaurants = await prisma.restaurant.findMany({
    where:   { operatorId: operator.id, archivedAt: null },
    orderBy: { createdAt: 'asc' },
    select:  { id: true, name: true, city: true, address: true, isActive: true },
  })

  const establishments: EstablishmentRow[] = allRestaurants.map((r) => ({
    id: r.id, name: r.name, city: r.city, address: r.address, isActive: r.isActive,
  }))

  const current = pickEstablishment(
    allRestaurants,
    cookies().get(ESTABLISHMENT_COOKIE)?.value,
  )

  return (
    <EstablishmentsManager
      establishments={establishments}
      currentId={current?.id ?? ''}
    />
  )
}
