import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── AUDIT M5 / agent 2 — POST /api/orders · bounds and refusals BEFORE any write ──────────────────
// Negative controls on the REAL route (pure maths real: lib/commission, lib/promotions, lib/pricing,
// lib/loyalty; Prisma + session + hours mocked). Each refusal must leave `order.create` uncalled.
// The last case is a CHARACTERISATION (labelled so): a resto-financed `fixed` promo larger than the
// basket legitimately brings a pickup order to 0,00 € — the order IS created at total 0 and
// /api/orders/[id]/pay then refuses it (« Montant trop faible », see orders-pay-route.test.ts), so the
// customer is left with an unpayable awaiting_payment order. Classified P2 in the audit report.

const { db } = vi.hoisted(() => ({
  db: {
    restaurant:      { findFirst: vi.fn() },
    menuItem:        { findMany: vi.fn() },
    order:           { create: vi.fn(), update: vi.fn(), count: vi.fn() },
    creator:         { findFirst: vi.fn() },
    affiliate:       { findFirst: vi.fn() },
    referral:        { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    referralConfig:  { findFirst: vi.fn() },
    referralOrder:   { findUnique: vi.fn(), create: vi.fn() },
    dishAdoption:    { findMany: vi.fn() },
    dishSale:        { findFirst: vi.fn(), createMany: vi.fn() },
    creatorDish:     { update: vi.fn() },
    adoptionConfig:  { findFirst: vi.fn() },
    loyaltyCustomer: { findUnique: vi.fn() },
    promoRedemption: { create: vi.fn() },
    promotion:       { findMany: vi.fn() },
    // R98 (d272e581) — POST /api/orders re-reads the caller by its stable id (token.sub) BEFORE the body
    // is parsed (lib/session-account.resolveAccountById); without this row the route fails closed (503).
    operator:        { findUnique: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
const { tokenMock } = vi.hoisted(() => ({ tokenMock: vi.fn() }))
vi.mock('next-auth/jwt', () => ({ getToken: tokenMock }))
vi.mock('@/lib/opening-hours', () => ({
  loadHoursContext:   vi.fn().mockResolvedValue({ configured: false }),
  isOpenAtCtx:        vi.fn().mockReturnValue(true),
  nextOpeningCtx:     vi.fn().mockReturnValue(null),
  nextOpeningLabelFr: vi.fn().mockReturnValue(null),
}))

import { POST } from '@/app/api/orders/route'

const RESTO = {
  id: 'r1', isActive: true, archivedAt: null, minOrder: 0, deliveryFee: 1.99,
  deliveryEnabled: true, pickupEnabled: true, pointOfSaleId: null,
  stripeAccountId: 'acct_r1', stripeAccountStatus: 'active',
  commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null,
}
const MENU: Record<string, { id: string; name: string; price: number }> = {
  i1: { id: 'i1', name: 'Plat A', price: 12 },
  i2: { id: 'i2', name: 'Plat B', price: 6.5 },
}
const post = (body: Record<string, unknown>) =>
  POST(new Request('http://x/api/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cart-owner': 'consumer-1' },
    body: JSON.stringify(body),
  }) as never)
const BASE = { restaurantId: 'r1', deliveryAddress: '1 rue Exemple, Villeneuve', paymentMethod: 'card', fulfillmentType: 'pickup' }
const line = (itemId: string, qty: number, price = 1) => ({ itemId, name: 'x', qty, price, options: [] })

beforeEach(() => {
  vi.clearAllMocks()
  tokenMock.mockResolvedValue({ sub: 'consumer-1', email: 'consumer-1@example.test' })
  // R98 — the account behind token.sub: an ACTIVE consumer whose current DB e-mail is the token's one.
  db.operator.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    ({ id: where.id, email: 'consumer-1@example.test', role: 'consumer', status: 'active', operatorRoles: [] }))
  db.restaurant.findFirst.mockResolvedValue({ ...RESTO })
  db.menuItem.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map((id) => MENU[id]).filter(Boolean))
  db.order.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'o1', status: 'awaiting_payment', ...data }))
  db.order.update.mockResolvedValue({ id: 'o1', status: 'awaiting_payment' })
  db.referral.findFirst.mockResolvedValue(null)
  db.referralConfig.findFirst.mockResolvedValue(null)
  db.dishAdoption.findMany.mockResolvedValue([])
  db.dishSale.findFirst.mockResolvedValue(null)
  db.loyaltyCustomer.findUnique.mockResolvedValue(null)
  db.creator.findFirst.mockResolvedValue(null)
  db.affiliate.findFirst.mockResolvedValue(null)
  db.promotion.findMany.mockResolvedValue([])
})
afterEach(() => { vi.unstubAllEnvs() })

describe('quantity and price bounds (zod) — refused before any DB read of the menu', () => {
  it.each([
    ['qty 0', line('i1', 0)],
    ['qty −1', line('i1', -1)],
    ['qty 1.5 (non-integer)', line('i1', 1.5)],
    ['qty 100 (> 99)', line('i1', 100)],
    ['client price 0', line('i1', 1, 0)],
    ['client price negative', line('i1', 1, -5)],
  ])('%s → 400, nothing written', async (_name, item) => {
    const res = await post({ ...BASE, items: [item] })
    expect(res.status).toBe(400)
    expect(db.menuItem.findMany).not.toHaveBeenCalled()
    expect(db.order.create).not.toHaveBeenCalled()
  })

  it('empty basket → 400, nothing written', async () => {
    const res = await post({ ...BASE, items: [] })
    expect(res.status).toBe(400)
    expect(db.order.create).not.toHaveBeenCalled()
  })
})

describe('establishment state', () => {
  it('the restaurant lookup REQUIRES isActive:true + archivedAt:null — a paused/archived establishment is 404, nothing written', async () => {
    db.restaurant.findFirst.mockResolvedValue(null)
    const res = await post({ ...BASE, items: [line('i1', 1)] })
    expect(res.status).toBe(404)
    expect(db.restaurant.findFirst).toHaveBeenCalledWith({ where: { id: 'r1', isActive: true, archivedAt: null } })
    expect(db.order.create).not.toHaveBeenCalled()
  })

  it('minimum order is judged on the RE-PRICED subtotal: 6,50 € of DB price < minOrder 10 → 400 even if the client claims 99 €', async () => {
    db.restaurant.findFirst.mockResolvedValue({ ...RESTO, minOrder: 10 })
    const res = await post({ ...BASE, items: [line('i2', 1, 99)] })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('minimum') })
    expect(db.order.create).not.toHaveBeenCalled()
  })

  it('D5 at creation: no active Connect account and no QA danger-flag → 409 restaurant_not_payable, nothing written', async () => {
    vi.stubEnv('ALLOW_PLATFORM_FALLBACK', '')
    db.restaurant.findFirst.mockResolvedValue({ ...RESTO, stripeAccountId: null, stripeAccountStatus: null })
    const res = await post({ ...BASE, items: [line('i1', 1)] })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'restaurant_not_payable' })
    expect(db.order.create).not.toHaveBeenCalled()
  })
})

describe('honest totals', () => {
  it('two lines of DB prices: subtotal 30,50 €, pickup → deliveryFee 0, total 30,50 €, pointsEarned 30 (floor)', async () => {
    const res = await post({ ...BASE, items: [line('i1', 2, 1), line('i2', 1, 1)] })
    expect(res.status).toBe(201)
    const data = db.order.create.mock.calls[0][0].data as Record<string, unknown>
    expect(data).toMatchObject({ subtotal: 30.5, deliveryFee: 0, total: 30.5, pointsEarned: 30, status: 'awaiting_payment' })
  })

  it('[CARACTÉRISATION — P2 in the report] a resto `fixed` promo of 50 € on a 12 € pickup basket → order CREATED at total 0,00 € (unpayable downstream: /pay refuses < 0,50 €)', async () => {
    const now = Date.now()
    db.promotion.findMany.mockResolvedValue([{
      id: 'p1', type: 'fixed', discount: 50, conditions: {}, active: true,
      startDate: new Date(now - 86_400_000), endDate: new Date(now + 86_400_000),
    }])
    const res = await post({ ...BASE, items: [line('i1', 1)] })
    expect(res.status).toBe(201)
    const data = db.order.create.mock.calls[0][0].data as Record<string, unknown>
    expect(data).toMatchObject({ subtotal: 12, total: 0, pointsEarned: 0, status: 'awaiting_payment' })
    expect(await res.json()).toMatchObject({ total: 0, discount: 12 })
  })
})
