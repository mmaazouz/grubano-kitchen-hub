import { cookies } from 'next/headers'
import { getTranslations, setRequestLocale } from 'next-intl/server'
import { prisma } from '@/lib/prisma'
import { resolveSessionAccount } from '@/lib/session-account'
import { ESTABLISHMENT_COOKIE, pickEstablishment } from '@/lib/establishment'
import { EmptyState, ToastProvider } from '@/components/design-system'
import { type EstablishmentOption } from '@/components/dashboard/EstablishmentSwitcher'
import OrdersClient, {
  type OrderView,
  type BrandView,
  type MenuItemView,
  type RestaurantView,
} from '@/components/orders/OrdersClient'
import { buildOrderViews } from '@/lib/orders-feed'
import { AWAITING_PAYMENT_EXPIRY_MS, NOT_SETTLED_PAYMENT_WHERE, sweepStaleHolds } from '@/lib/loyalty-hold'
import { claimsSurfaceOpen } from '@/lib/claim-flags'
import RestaurantClaimsPanel from '@/components/claims/RestaurantClaimsPanel'
import './orders.css'

// Per-session, per-current-time data → never prerender, always run on demand.
export const dynamic = 'force-dynamic'

interface PageData {
  restaurant:     RestaurantView | null
  establishments: EstablishmentOption[]
  orders:         OrderView[]
  brands:         BrandView[]
  menuItems:      MenuItemView[]
  // SEC1 — only an admin can bring an establishment online (isActive:true). The
  // operator's "Réactiver" control is gated on this so an owner sees an
  // "awaiting validation" state instead of an action that the server refuses.
  canPublish:     boolean
}

async function loadData(
  operatorId: string,
  locale: string,
): Promise<PageData | null> {
  const operator = await prisma.operator.findUnique({
    where:  { id: operatorId },
    select: {
      id:   true,
      role: true, // SEC1 — admin may publish (isActive:true); owner may not
      status: true, // R98 — publishing (admin) requires an ACTIVE admin
      restaurants: {
        select:  { id: true, name: true, city: true, isActive: true },
        orderBy: { createdAt: 'asc' },
      },
      brands:     { select: { id: true, name: true, emoji: true } },
    },
  })

  const canPublish = operator?.role === 'admin' && operator?.status === 'active'

  // Option B (step 5): Operator.restaurants is a list; the operator picks the
  // active establishment via the header switcher (durable cookie). Absent/stale
  // cookie → the oldest restaurant, so a mono operator behaves exactly as before.
  const allRestaurants = operator?.restaurants ?? []
  const establishments: EstablishmentOption[] = allRestaurants.map((r) => ({
    id: r.id, name: r.name, city: r.city,
  }))
  const restaurant = pickEstablishment(
    allRestaurants,
    cookies().get(ESTABLISHMENT_COOKIE)?.value,
  )

  if (!operator || !restaurant) {
    return { restaurant: null, establishments, orders: [], brands: [], menuItems: [], canPublish }
  }

  const restaurantId = restaurant.id

  // Ghost-orders fix — lazy expiry (zero cron, waitlist pattern): a card order
  // stuck in 'awaiting_payment' for > 24 h is an abandoned checkout → marked
  // 'expired' in passing since this read renders the resto screen anyway.
  // Best-effort: a hiccup here never blocks the page.
  try {
    await prisma.order.updateMany({
      where: {
        restaurantId,
        status:    'awaiting_payment',
        createdAt: { lt: new Date(Date.now() - AWAITING_PAYMENT_EXPIRY_MS) },
        // R101 — never expire an order whose payment is settling/settled (the webhook writes paymentStatus='paid'
        // BEFORE the reveal flip). NULL-safe: see NOT_SETTLED_PAYMENT_WHERE.
        ...NOT_SETTLED_PAYMENT_WHERE,
      },
      data: { status: 'expired' },
    })
  } catch (err) {
    console.error('[orders page] lazy expiry failed (page proceeds):', err)
  }

  // R101 — return the loyalty points held by orders that can no longer be paid (just expired above, cancelled, or
  // settled offline). GLOBAL scan on purpose: a release returns no data (no tenant exposure) and a tenant-scoped
  // read of the shared hold table could be starved by other tenants. Bounded + keyset-paged. Best-effort.
  // R102 — once the dedicated cron (POST /api/loyalty/holds/sweep) is scheduled, LOYALTY_HOLD_SWEEP_CRON=true stops
  // this page-triggered global sweep (unset/any other value ⇒ R101 behaviour, unchanged). The customer-scoped sweep
  // of POST /api/orders is kept either way (it frees THIS customer's points for THIS order).
  if (process.env.LOYALTY_HOLD_SWEEP_CRON !== 'true') {
    try {
      await sweepStaleHolds(prisma, { all: true })
    } catch (err) {
      console.error('[orders page] loyalty hold sweep failed (page proceeds):', err)
    }
  }

  // Menu items across the operator's brands — for the stock-out picker (the
  // order-line brand attribution now lives inside buildOrderViews).
  const menuItemsRaw = await prisma.menuItem.findMany({
    where:   { brand: { operatorId: operator.id } },
    orderBy: { name: 'asc' },
    select:  { id: true, name: true, available: true, brand: { select: { name: true, emoji: true } } },
  })
  const menuItems: MenuItemView[] = menuItemsRaw.map(m => ({
    id:        m.id,
    name:      m.name,
    available: m.available,
    brandName: m.brand.name,
    emoji:     m.brand.emoji,
  }))

  // Orders list — the ghost filter + attribution + customer lookup + formatting
  // factored into lib/orders-feed (shared with GET /api/orders/live).
  const orders = await buildOrderViews({ restaurantId, operatorId: operator.id, locale })

  return {
    restaurant,
    establishments,
    orders,
    brands: operator.brands,
    menuItems,
    canPublish,
  }
}

async function loadDataSafe(operatorId: string, locale: string): Promise<PageData | null> {
  try {
    return await loadData(operatorId, locale)
  } catch (err) {
    console.error('[orders page] data load failed:', err)
    return null
  }
}

export default async function OrdersPage(props: {
  params: { locale: string }
  searchParams: { order?: string }
}) {
  setRequestLocale(props.params.locale)
  const t = await getTranslations('orders')

  // R98 — identity = Operator re-read by session id; the JWT e-mail is frozen at sign-in
  const account = await resolveSessionAccount()

  if (!account.ok) {
    return (
      <div className="mx-auto max-w-xl px-5 pt-12">
        <EmptyState emoji="🔒" title={t('empty.authTitle')} description={t('empty.authDesc')} />
      </div>
    )
  }

  const d = await loadDataSafe(account.account.id, props.params.locale)

  if (!d || !d.restaurant) {
    return (
      <div className="mx-auto max-w-xl px-5 pt-12">
        <EmptyState emoji="🏪" title={t('empty.noRestaurantTitle')} description={t('empty.noRestaurantDesc')} />
      </div>
    )
  }

  return (
    <>
      {/* P4.5-C1 — claims awaiting response (server-gated; renders nothing when the
          flag is OFF or there are no pending claims → byte-identical otherwise).
          P0-14 — the panel calls useToast() on mount, and the page's only
          ToastProvider lives INSIDE OrdersClient, so mounting it bare threw
          "useToast must be used inside <ToastProvider>" and blanked the whole
          page whenever CLAIMS_ENABLED was on. It gets its own provider here —
          the same pattern every other operator client island uses (OrdersClient,
          LiveOrders, FulfillmentForm…): operator pages have no global one. */}
      {claimsSurfaceOpen() && ( // D′ L1: SURFACE (the restaurant answers existing claims; no intake needed)
        <ToastProvider>
          <RestaurantClaimsPanel />
        </ToastProvider>
      )}
      <OrdersClient
        restaurant={d.restaurant}
        establishments={d.establishments}
        orders={d.orders}
        brands={d.brands}
        menuItems={d.menuItems}
        canPublish={d.canPublish}
        initialOrderId={props.searchParams.order}
      />
    </>
  )
}
