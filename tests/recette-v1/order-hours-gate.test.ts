import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── RECETTE V1 · R-O3 — THE OPENING-HOURS GATE OF POST /api/orders, WITH THE REAL HOURS ENGINE ───────
//
// Every existing order-route suite MOCKS lib/opening-hours (always open). The recette precondition
// PRE-5 (« ouvert à l'heure de la recette, ou sans horaires ») and the silent trap of the pilot
// restaurant (« sans horaires saisis, les commandes sont acceptées 24 h/24 ») therefore had no executed
// proof on the order path. This suite runs the REAL route with the REAL lib/opening-hours: only Prisma
// rows are mocked (opening hours, closures, restaurant, menu) and the clock is pinned to known
// Europe/Paris instants, winter AND summer, so the result does not depend on the machine's time zone.
//
// Locked:
//   • no hours configured ⇒ an order at 03:00 is accepted (documented 24/7 behaviour — the pilot
//     restaurant must enter its hours before publication);
//   • inside a range ⇒ created as `awaiting_payment`; at the closing minute or outside ⇒ 409 `closed`
//     with the next opening spelled out, and NOTHING written;
//   • an overnight range spills past midnight; a whole-day closure overrides the weekly hours.

const { db, tokenMock } = vi.hoisted(() => ({
  db: {
    restaurant:       { findFirst: vi.fn() },
    menuItem:         { findMany: vi.fn() },
    order:            { create: vi.fn(), update: vi.fn(), count: vi.fn() },
    openingHour:      { findMany: vi.fn() },
    closureException: { findMany: vi.fn() },
    creator:          { findFirst: vi.fn() },
    affiliate:        { findFirst: vi.fn() },
    referral:         { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    referralConfig:   { findFirst: vi.fn() },
    referralOrder:    { findUnique: vi.fn(), create: vi.fn() },
    dishAdoption:     { findMany: vi.fn() },
    dishSale:         { findFirst: vi.fn(), createMany: vi.fn() },
    creatorDish:      { update: vi.fn() },
    adoptionConfig:   { findFirst: vi.fn() },
    loyaltyCustomer:  { findUnique: vi.fn() },
    promoRedemption:  { create: vi.fn() },
    promotion:        { findMany: vi.fn() },
    // R98 (d272e581) — POST /api/orders re-reads the caller by its stable id (token.sub) BEFORE the body
    // is parsed (lib/session-account.resolveAccountById); without this row the route fails closed (503).
    operator:         { findUnique: vi.fn() },
  },
  tokenMock: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth/jwt', () => ({ getToken: tokenMock }))
// ⚠️ lib/opening-hours is NOT mocked — it is the engine under test.

import { NextRequest } from 'next/server'
import { POST } from '@/app/api/orders/route'

const RESTO = {
  id: 'r-QA', isActive: true, archivedAt: null, minOrder: 0, deliveryFee: 1.99,
  deliveryEnabled: true, pickupEnabled: true, pointOfSaleId: null,
}
const BODY = {
  restaurantId: 'r-QA',
  items: [{ itemId: 'i1', name: 'Plat fictif', qty: 1, price: 12 }],
  deliveryAddress: 'Retrait sur place',
  paymentMethod: 'card',
  fulfillmentType: 'pickup',
}
const post = () => POST(new NextRequest('http://x/api/orders', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-cart-owner': 'op-A' }, body: JSON.stringify(BODY),
}))

// dayOfWeek: JS getDay convention (0 = Sunday)
const MON_TUE_LUNCH = [
  { dayOfWeek: 1, openTime: '11:00', closeTime: '14:00' },
  { dayOfWeek: 2, openTime: '11:00', closeTime: '14:00' },
]
const FRI_NIGHT = [{ dayOfWeek: 5, openTime: '19:00', closeTime: '01:00' }]

const at = (iso: string) => vi.setSystemTime(new Date(iso))

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  delete process.env.DELIVERY_FULFILLMENT_ENABLED
  tokenMock.mockResolvedValue({ sub: 'op-A', email: 'qa-alpha@example.test' })
  // R98 — the account behind token.sub: an ACTIVE consumer whose current DB e-mail is the token's one.
  db.operator.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    ({ id: where.id, email: 'qa-alpha@example.test', role: 'consumer', status: 'active', operatorRoles: [] }))
  db.restaurant.findFirst.mockResolvedValue({ ...RESTO })
  db.menuItem.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.filter((id) => id === 'i1').map((id) => ({ id, name: 'Plat fictif', price: 12 })))
  db.order.create.mockResolvedValue({ id: 'o-QA', status: 'awaiting_payment' })
  db.order.update.mockResolvedValue({ id: 'o-QA', status: 'awaiting_payment' })
  db.openingHour.findMany.mockResolvedValue([])
  db.closureException.findMany.mockResolvedValue([])
  db.promotion.findMany.mockResolvedValue([])
  db.referral.findFirst.mockResolvedValue(null)
  db.referralConfig.findFirst.mockResolvedValue(null)
  db.dishAdoption.findMany.mockResolvedValue([])
  db.dishSale.findFirst.mockResolvedValue(null)
  db.loyaltyCustomer.findUnique.mockResolvedValue(null)
  db.creator.findFirst.mockResolvedValue(null)
  db.affiliate.findFirst.mockResolvedValue(null)
})
afterEach(() => { vi.useRealTimers() })

const expectCreated = async () => {
  const res = await post()
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201)
  expect(db.order.create).toHaveBeenCalledTimes(1)
  expect(db.order.create.mock.calls[0][0].data.status).toBe('awaiting_payment')
}
const expectClosed = async (labelPart: string) => {
  const res = await post()
  expect(res.status).toBe(409)
  const body = await res.json()
  expect(body.code).toBe('closed')
  expect(body.error).toContain(labelPart)
  expect(db.order.create).not.toHaveBeenCalled()
}

describe('[R-O3] no hours configured ⇒ orders accepted at any time (pilot trap)', () => {
  it('Monday 03:00 Paris, no hours row → created', async () => {
    at('2026-11-02T02:00:00Z')
    await expectCreated()
  })
})

describe('[R-O3] weekly hours, winter time (UTC+1)', () => {
  beforeEach(() => { db.openingHour.findMany.mockResolvedValue(MON_TUE_LUNCH) })

  it('Monday 12:00 Paris → created (POSITIVE CONTROL: the gate lets an open slot through)', async () => {
    at('2026-11-02T11:00:00Z')
    await expectCreated()
  })

  it('Monday 10:00 Paris → 409 closed, « ouvre à 11h00 », nothing written', async () => {
    at('2026-11-02T09:00:00Z')
    await expectClosed('ouvre à 11h00')
  })

  it('Monday 15:00 Paris → 409 closed, « ouvre demain à 11h00 »', async () => {
    at('2026-11-02T14:00:00Z')
    await expectClosed('ouvre demain à 11h00')
  })
})

describe('[R-O3] weekly hours, summer time (UTC+2) — the closing minute is exclusive', () => {
  beforeEach(() => { db.openingHour.findMany.mockResolvedValue(MON_TUE_LUNCH) })

  it('Monday 13:59 Paris → created', async () => {
    at('2026-07-06T11:59:00Z')
    await expectCreated()
  })

  it('Monday 14:00 Paris → 409 closed', async () => {
    at('2026-07-06T12:00:00Z')
    await expectClosed('ouvre demain à 11h00')
  })
})

describe('[R-O3] overnight range and closures', () => {
  it('Friday 19:00–01:00: Saturday 00:30 Paris is still open', async () => {
    db.openingHour.findMany.mockResolvedValue(FRI_NIGHT)
    at('2026-11-06T23:30:00Z')
    await expectCreated()
  })

  it('Friday 19:00–01:00: Saturday 01:30 Paris is closed', async () => {
    db.openingHour.findMany.mockResolvedValue(FRI_NIGHT)
    at('2026-11-07T00:30:00Z')
    await expectClosed('fermé')
  })

  it('a whole-day closure overrides the weekly hours', async () => {
    db.openingHour.findMany.mockResolvedValue(MON_TUE_LUNCH)
    db.closureException.findMany.mockResolvedValue([{
      id: 'cl1', type: 'closed', dateStart: new Date('2026-11-02T00:00:00Z'), dateEnd: new Date('2026-11-02T00:00:00Z'),
      startTime: null, endTime: null, reason: 'fermeture fictive',
    }])
    at('2026-11-02T11:00:00Z')
    await expectClosed('ouvre demain à 11h00')
  })
})
