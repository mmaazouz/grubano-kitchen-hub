import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── AUDIT V1 · public API serializers vs a maximally wide database row ──────────────────────────
// Every handler below is reachable WITHOUT a session (the middleware matcher excludes /api/*).
// Each one is executed against a Prisma mock that hands back the WIDEST row the model can carry
// (every private column filled with a manifestly fictitious sentinel: owner e-mail/phone, street,
// coordinates, Stripe ids, payment intents, reservation guest identity…). The assertion is the same
// everywhere: no sentinel reaches the HTTP body. A route that spreads a whole row, or whose `select`
// drifts to a private column, fails here. Fixtures are fictitious (`*.invalid`, « rue Sentinelle »,
// coordinates outside any inhabited area).

const { db } = vi.hoisted(() => ({
  db: {
    restaurant:      { findFirst: vi.fn(), findUnique: vi.fn() },
    review:          { groupBy: vi.fn(), findMany: vi.fn() },
    dishAdoption:    { findMany: vi.fn() },
    promotion:       { findMany: vi.fn() },
    restaurantTable: { count: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() },
    tableTicket:     { findFirst: vi.fn() },
    reservation:     { findMany: vi.fn() },
    brand:           { findMany: vi.fn() },
    creator:         { findMany: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/opening-hours', () => ({
  publicHoursSummary: vi.fn().mockResolvedValue({
    hoursConfigured: false, isOpenNow: null, nextOpening: null, weeklyHours: [], currentClosure: null,
  }),
  loadHoursContext: vi.fn().mockResolvedValue({ configured: false }),
  slotFitsCtx: vi.fn().mockReturnValue({ ok: true }),
}))
vi.mock('@/lib/promotions', () => ({
  fetchActivePromotions: vi.fn().mockResolvedValue([]),
  evaluatePromotion: vi.fn().mockReturnValue(0),
  round2: (n: number) => Math.round(n * 100) / 100,
}))
vi.mock('@/lib/tips', () => ({ isTipsEnabled: () => false }))

import { GET as DETAIL } from '@/app/api/restaurants/[id]/route'
import { GET as REVIEWS } from '@/app/api/restaurants/[id]/reviews/route'
import { GET as TABLE } from '@/app/api/t/[tableId]/route'
import { GET as TABLE_TICKET } from '@/app/api/t/[tableId]/ticket/route'
import { GET as AVAILABILITY } from '@/app/api/reservations/availability/route'
import { GET as FRANCHISE_BRANDS } from '@/app/api/franchise/brands/route'
import { GET as LEADERBOARD } from '@/app/api/creators/leaderboard/route'

// ── Sentinels (all fictitious) ───────────────────────────────────────────────────────────────────
const S = {
  ownerEmail:    'owner-sentinel@example.invalid',
  ownerPhone:    '+00 000 SENTINEL-PHONE',
  ownerName:     'Prénom-Sentinelle Nom-Sentinelle',
  street:        '0 rue Sentinelle, 00000 Nullepart',
  lat:           0.111111,
  lng:           0.222222,
  pickupAddress: '0 impasse Sentinelle-Retrait',
  pickupNotes:   'SENTINEL-PICKUP-INSTRUCTIONS',
  stripeAccount: 'acct_SENTINEL_RESTAURANT',
  stripePI:      'pi_SENTINEL_PAYMENT_INTENT',
  operatorId:    'op_SENTINEL_OPERATOR_ID',
  statusReason:  'SENTINEL-STATUS-REASON',
  guestName:     'Invité-Sentinelle',
  guestPhone:    '+00 000 SENTINEL-GUEST',
  guestEmail:    'guest-sentinel@example.invalid',
  guestNotes:    'SENTINEL-GUEST-NOTES',
  creatorEmail:  'creator-sentinel@example.invalid',
  creatorStripe: 'acct_SENTINEL_CREATOR',
} as const
const SENTINELS: string[] = [
  // Widened before the guard: on the `as const` literal union a `v is string` predicate is not assignable (TS2677).
  ...(Object.values(S) as ReadonlyArray<string | number>).filter((v): v is string => typeof v === 'string'),
  String(S.lat), String(S.lng),
]

const expectNoSentinel = (body: unknown, except: string[] = []) => {
  const raw = JSON.stringify(body)
  for (const s of SENTINELS) {
    if (except.includes(s)) continue
    expect(raw, `public payload leaks « ${s} »`).not.toContain(s)
  }
}

// The widest Restaurant row (include/findUnique return EVERY scalar column) + its owner.
const ARCHIVED = new Date('2026-01-01T00:00:00Z')
const wideRestaurant = (over: Record<string, unknown> = {}) => ({
  id: 'r-wide', operatorId: S.operatorId, name: 'Bistrot Sentinelle', description: 'desc', coverPhoto: null,
  logo: null, cuisine: ['test'], rating: 4.2, reviewCount: 3, deliveryTime: 25, minOrder: 10, deliveryFee: 2,
  city: 'Villefictive', address: S.street, lat: S.lat, lng: S.lng,
  isActive: true, archivedAt: null, status: 'published', approvedAt: new Date('2026-02-01T00:00:00Z'),
  deliveryEnabled: true, pickupEnabled: true, reservationEnabled: true, deliveryRadius: 5,
  pickupPrepTime: 15, deliveryPrepTime: 20, defaultReservationDurationMin: 60, defaultDepositAmount: 0,
  cancellationWindowHours: 24, stripeAccountId: S.stripeAccount, stripeAccountStatus: 'active',
  stripeOnboardedAt: new Date('2026-02-01T00:00:00Z'), commissionRateDineIn: 0.05, commissionRatePickup: 0.08,
  commissionRateDelivery: 0.12, commissionFreeUntil: null, dineInServiceRatePct: 0,
  pickupAddress: S.pickupAddress, pickupInstructions: S.pickupNotes, openingHours: null, pointOfSaleId: null,
  createdAt: new Date('2026-01-15T00:00:00Z'),
  operator: { id: S.operatorId, name: S.ownerName, email: S.ownerEmail, phone: S.ownerPhone, statusReason: S.statusReason },
  brands: [{ id: 'b1', name: 'Marque', menuItems: [{
    id: 'm1', name: 'Plat', description: null, price: 9, comparePrice: null, category: 'Plats', calories: null,
    allergens: [], labels: [], photos: [], options: null, isPopular: false, prepTime: null,
  }] }],
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  db.review.groupBy.mockResolvedValue([])
  db.dishAdoption.findMany.mockResolvedValue([])
  db.promotion.findMany.mockResolvedValue([])
  db.restaurantTable.count.mockResolvedValue(0)
})

// ── GET /api/restaurants/:id — the fiche ─────────────────────────────────────────────────────────
describe('GET /api/restaurants/:id over the widest row', () => {
  const get = (id = 'r-wide') => DETAIL(new Request(`https://x/api/restaurants/${id}`), { params: { id } })

  it('PUBLISHED: serves the pickup destination and nothing else private (owner, Stripe, commissions)', async () => {
    db.restaurant.findFirst.mockResolvedValue(wideRestaurant())
    const res = await get()
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.restaurant.address).toBe(S.street)
    expect(out.restaurant.lat).toBe(S.lat)
    expect(out.restaurant.lng).toBe(S.lng)
    expectNoSentinel(out, [S.street, String(S.lat), String(S.lng)])
    expect(Object.keys(out.restaurant).sort()).toEqual([
      'address', 'city', 'coverPhoto', 'cuisine', 'deliveryFee', 'deliveryTime', 'description', 'id', 'lat',
      'lng', 'logo', 'minOrder', 'name', 'rating', 'reviewCount',
    ])
  })

  for (const [label, over] of [
    ['under admin review', { isActive: false, approvedAt: null, status: 'pending' }],
    ['paused by its owner', { isActive: false }],
  ] as const) {
    it(`UNPUBLISHED (${label}): 200 with the menu, but no street, no coordinates, no private column`, async () => {
      db.restaurant.findFirst.mockResolvedValue(wideRestaurant(over))
      const res = await get()
      expect(res.status).toBe(200)
      const out = await res.json()
      expect(out.restaurant).toMatchObject({ address: null, lat: null, lng: null })
      expectNoSentinel(out)
      // Documented oracle (classified, not a fix): name + city + menu stay readable by id.
      expect(out.restaurant.name).toBe('Bistrot Sentinelle')
    })
  }

  it('ARCHIVED: 404 — the route asks the database for archivedAt:null', async () => {
    db.restaurant.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      expect(args.where).toMatchObject({ archivedAt: null })
      return null
    })
    expect((await get()).status).toBe(404)
  })
})

// ── GET /api/restaurants/:id/reviews — public reviews ────────────────────────────────────────────
describe('GET /api/restaurants/:id/reviews over wide review rows', () => {
  it('serves the author FIRST NAME only — never the operator row (e-mail, phone, full name)', async () => {
    db.review.findMany.mockResolvedValue([{
      id: 'rv1', rating: 5, text: 'Très bien', tags: ['service'], status: 'published', userId: S.operatorId,
      restaurantId: 'r-wide', orderId: 'o1', createdAt: new Date('2026-03-01T00:00:00Z'), updatedAt: new Date(),
      operator: { id: S.operatorId, name: S.ownerName, email: S.ownerEmail, phone: S.ownerPhone },
    }])
    const res = await REVIEWS(new Request('https://x/api/restaurants/r-wide/reviews'), { params: { id: 'r-wide' } })
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.reviews[0].authorName).toBe('Prénom-Sentinelle')
    expect(Object.keys(out.reviews[0]).sort()).toEqual(['authorName', 'createdAt', 'id', 'rating', 'tags', 'text'])
    expectNoSentinel(out) // the full « Prénom Nom » sentinel must not appear — only its first token does
    expect(JSON.stringify(out)).not.toContain('Nom-Sentinelle')
  })

  it('filters on status=published at the database (unpublished / hidden reviews never load)', async () => {
    db.review.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      expect(args.where).toMatchObject({ restaurantId: 'r-wide', status: 'published' })
      return []
    })
    const out = await (await REVIEWS(new Request('https://x'), { params: { id: 'r-wide' } })).json()
    expect(out.count).toBe(0)
  })
})

// ── GET /api/t/:tableId and /ticket — the dine-in QR landing ─────────────────────────────────────
describe('table QR routes over wide rows', () => {
  it('GET /api/t/:tableId serves the table + establishment NAME only', async () => {
    db.restaurantTable.findUnique.mockResolvedValue({
      id: 't1', name: 'Table 4', active: true, seats: 4, restaurantId: 'r-wide', restaurant: wideRestaurant(),
    })
    const out = await (await TABLE(new Request('https://x'), { params: { tableId: 't1' } })).json()
    expect(Object.keys(out).sort()).toEqual(['active', 'establishmentName', 'tableName'])
    expectNoSentinel(out)
  })

  it('GET /api/t/:tableId/ticket asks for a payment-free select and serves no payment identifier', async () => {
    db.restaurantTable.findUnique.mockResolvedValue({ id: 't1', active: true })
    let selected: Record<string, unknown> | null = null
    db.tableTicket.findFirst.mockImplementation(async (args: { select: Record<string, unknown> }) => {
      selected = args.select
      // Faithful to Prisma: only the selected scalar keys come back (plus the items relation).
      const row: Record<string, unknown> = {
        id: 'tk1', restaurantId: 'r-wide', reservationId: null, status: 'open', currency: 'EUR', subtotal: 12,
        stripePaymentIntentId: S.stripePI, amountPaid: 12, platformFeeAmount: 1, tipAmount: 0, paidAt: null,
        items: [{ id: 'i1', name: 'Plat', unitPrice: 12, quantity: 1, options: null, notes: null }],
      }
      return Object.fromEntries(Object.keys(args.select).filter(k => k in row).map(k => [k, row[k]]))
    })
    const out = await (await TABLE_TICKET(new Request('https://x'), { params: { tableId: 't1' } })).json()
    expect(selected).not.toBeNull()
    for (const k of ['stripePaymentIntentId', 'amountPaid', 'platformFeeAmount', 'tipAmount', 'paidAt', 'restaurant']) {
      expect(selected!, `ticket select drifted to « ${k} »`).not.toHaveProperty(k)
    }
    expect(out.ticket).not.toHaveProperty('restaurantId')
    expectNoSentinel(out)
  })
})

// ── GET /api/reservations/availability — public slots ────────────────────────────────────────────
describe('GET /api/reservations/availability over wide reservation rows', () => {
  const get = (id: string) =>
    AVAILABILITY(new Request(`https://x/api/reservations/availability?restaurantId=${id}&date=2030-06-15`))

  it('PUBLISHED: serves slot counts only — never a guest name, phone, e-mail or note', async () => {
    db.restaurant.findFirst.mockResolvedValue({ id: 'r-wide', defaultReservationDurationMin: 60 })
    db.restaurantTable.findMany.mockResolvedValue([{ id: 't1', seats: 4 }])
    db.reservation.findMany.mockResolvedValue([{
      id: 'rs1', tableId: 't1', date: new Date('2030-06-15T12:00:00'), endTime: new Date('2030-06-15T13:00:00'),
      customerName: S.guestName, phone: S.guestPhone, email: S.guestEmail, notes: S.guestNotes,
      stripePaymentIntentId: S.stripePI, status: 'confirmed', userId: S.operatorId,
    }])
    const res = await get('r-wide')
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.slots.length).toBeGreaterThan(0)
    expectNoSentinel(out)
  })

  it('UNPUBLISHED or unknown: the SAME 404 (the route asks for isActive:true, archivedAt:null)', async () => {
    db.restaurant.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      expect(args.where).toMatchObject({ isActive: true, archivedAt: null })
      return null
    })
    const a = await get('r-paused')
    const b = await get('r-unknown')
    expect([a.status, b.status]).toEqual([404, 404])
    expect(await a.json()).toEqual(await b.json())
  })
})

// ── Role-flag surfaces (OFF by default → 404; opened here to test the serializer) ────────────────
describe('flag-gated public lists over wide rows', () => {
  afterEach(() => { delete process.env.FRANCHISE_ENABLED; delete process.env.CREATOR_ENABLED })

  it('GET /api/franchise/brands maps a whitelist — no operatorId / owner row from the include', async () => {
    process.env.FRANCHISE_ENABLED = 'true'
    db.brand.findMany.mockResolvedValue([{
      id: 'b1', operatorId: S.operatorId, name: 'Marque', cuisineType: 'test', emoji: '🍴', tagline: 'slogan',
      avgMonthlyRevenue: 1000, setupFee: 500, royaltyPct: 0.06, franchiseZones: ['Villefictive'],
      franchiseStatus: 'open', openToFranchise: true, createdAt: new Date(),
      operator: { email: S.ownerEmail, phone: S.ownerPhone, name: S.ownerName },
      menuItems: [{ name: 'Plat' }], pointsOfSale: [{ id: 'pos1' }],
    }])
    const out = await (await FRANCHISE_BRANDS()).json()
    expect(out.brands).toHaveLength(1)
    expect(Object.keys(out.brands[0]).sort()).toEqual([
      'available', 'avgRevenue', 'citiesAvail', 'cuisine', 'description', 'emoji', 'id', 'name', 'royaltyRate',
      'setupCost', 'topDishes',
    ])
    expectNoSentinel(out)
  })

  it('GET /api/creators/leaderboard serves name + volumes — never the creator e-mail or Stripe account', async () => {
    process.env.CREATOR_ENABLED = 'true'
    db.creator.findMany.mockResolvedValue([{
      id: 'c1', name: 'Chef Fictif', email: S.creatorEmail, stripeAccountId: S.creatorStripe, payoutStatus: 'active',
      totalEarnings: 12.5, referralCode: 'FICTIF', dishes: [{ totalSales: 3, suggestedPrice: 10, commission: 0.1 }],
    }])
    const out = await (await LEADERBOARD()).json()
    expect(Object.keys(out.leaderboard[0]).sort()).toEqual(['dishes', 'earnings', 'name', 'rank', 'totalSales'])
    expectNoSentinel(out)
  })

  it('both lists are INVISIBLE (404) while their role flag is OFF', async () => {
    expect((await FRANCHISE_BRANDS()).status).toBe(404)
    expect((await LEADERBOARD()).status).toBe(404)
    expect(db.brand.findMany).not.toHaveBeenCalled()
    expect(db.creator.findMany).not.toHaveBeenCalled()
  })
})
