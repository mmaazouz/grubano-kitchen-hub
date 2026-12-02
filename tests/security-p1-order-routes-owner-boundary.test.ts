import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── P1 ACCOUNT SWITCH — THE SERVER IS THE BOUNDARY (executed, not modelled) ─────────────────────────
//
// /eat/checkout, /eat/order/[orderId]/{pickup,rate,help} and /eat/track all read ONE owner-scoped
// document, GET /api/orders/[id], and /eat/checkout additionally obtains a LIVE Stripe PaymentIntent
// secret from POST /api/orders/[id]/pay. The client-side stamps of PR #26 / #27 only decide WHICH
// answer a mounted page may keep; they cannot make a wrong answer right. This suite executes the REAL
// route handlers (Prisma, NextAuth's getToken, Stripe mocked) and feeds their REAL responses into the
// REAL client adoption function (lib/eat-order-scope.adoptOwnedOrder), so the whole chain the pages
// depend on is run end to end:
//
//   • a non-owner gets NO order, NO ownerId, and the handler returns BEFORE its secondary reads
//     (tip column, promotion, refund read-model) — nothing about A's order is even assembled for B;
//   • `ownerId` is always the identity the server AUTHENTICATED (token.sub), never order.consumerId,
//     so a body served to a staff reader can never be adopted by a page that believes it is A's;
//   • POST /pay releases a PaymentIntent secret to the OWNER only: on an order that already carries a
//     live PaymentIntent, a non-owner is refused BEFORE `retrieveIntent` — the call that would hand
//     back the existing client_secret — and nothing is created, cancelled or written;
//   • every GET /api/orders/[id] answer is `Cache-Control: private, no-store` (an owner-scoped body
//     carrying a delivery address, items and totals must never be stored by a browser or a proxy —
//     /eat/track's merged poll issues it WITHOUT `cache: 'no-store'`).
//
// RED proofs for each guard are recorded in the agent-B report (guard removed → named test fails).

const { db, getToken, resolveScope, stripe, franchise, ledger } = vi.hoisted(() => ({
  db: {
    order:              { findUnique: vi.fn(), update: vi.fn() },
    promotion:          { findUnique: vi.fn() },
    restaurant:         { findUnique: vi.fn() },
    refund:             { findMany: vi.fn() },
    ledgerEntry:        { findMany: vi.fn() },
    loyaltyTransaction: { findMany: vi.fn() },
  },
  getToken: vi.fn(),
  resolveScope: vi.fn(),
  stripe: {
    createTicketPayment: vi.fn(),
    retrieveIntent:      vi.fn(),
    cancelIntent:        vi.fn(),
    getPublishableKey:   vi.fn(() => 'pk_test_x'),
    eurosToCents:        (e: number) => Math.round(e * 100),
  },
  franchise: { computeFranchiseRoyalty: vi.fn(), recordFranchiseRoyalty: vi.fn() },
  ledger:    { recordCourierTipLedgerEntry: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth/jwt', () => ({ getToken }))
vi.mock('@/lib/establishment-scope', () => ({ resolveEstablishmentScope: resolveScope }))
vi.mock('@/lib/stripe', () => stripe)
vi.mock('@/lib/franchise-royalty', () => franchise)
vi.mock('@/lib/ledger', () => ledger)

import { GET } from '@/app/api/orders/[id]/route'
import { POST as PAY } from '@/app/api/orders/[id]/pay/route'
import { adoptOwnedOrder } from '@/lib/eat-order-scope'

const A = 'user-A'
const B = 'user-B'
const ORDER_A = 'ord_A_1'
const SECRET_A = 'pi_A_live_secret_5f3c'

// A's order, carrying everything a leak would expose. TERMINAL + paid + PaymentIntent, so that the
// refund read-model WOULD query if the handler went past the owner check.
const ORDER_ROW = {
  id: ORDER_A, consumerId: A, restaurantId: 'r1', status: 'delivered', fulfillmentType: 'delivery',
  items: [{ name: 'DISH-OF-A', qty: 2, price: 9 }], subtotal: 18, deliveryFee: 2, total: 20, discount: 0,
  promotionId: 'promo-A', loyaltyCreditCents: 0, pointsRedeemed: 0, tipCents: 150, estimatedTime: 30,
  trackingUrl: null, deliveryAddress: 'ADDR-OF-A 12 rue', paymentMethod: 'card', paymentStatus: 'paid',
  pointsEarned: 20, stripePaymentIntentId: 'pi_A', pointOfSaleId: null, smallOrderFeeCents: 0,
  createdAt: new Date(0), updatedAt: new Date(0),
  restaurant: { id: 'r1', name: 'RESTO-OF-A', logo: null, address: 'a', city: 'Paris', lat: null, lng: null, deliveryTime: 20, pickupPrepTime: null, deliveryPrepTime: null },
}
// The same order before payment, holding a LIVE (unconfirmed) PaymentIntent — the checkout case.
const UNPAID_WITH_LIVE_PI = { ...ORDER_ROW, status: 'received', paymentStatus: 'pending', stripePaymentIntentId: 'pi_A' }
const ROUTED = { stripeAccountId: 'acct_r1', stripeAccountStatus: 'active', commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null }

const get = (id = ORDER_A) => GET(new NextRequest(`http://x/api/orders/${id}`), { params: { id } })
const pay = (id = ORDER_A) => PAY(new NextRequest(`http://x/api/orders/${id}/pay`, { method: 'POST' }), { params: { id } })
const PII = ['DISH-OF-A', 'ADDR-OF-A', 'RESTO-OF-A', 'promo-A']

beforeEach(() => {
  vi.clearAllMocks()
  db.order.findUnique.mockResolvedValue(ORDER_ROW)
  db.order.update.mockResolvedValue({})
  db.promotion.findUnique.mockResolvedValue({ id: 'promo-A', name: 'PROMO-NAME-OF-A' })
  db.restaurant.findUnique.mockResolvedValue(ROUTED)
  db.refund.findMany.mockResolvedValue([])
  db.ledgerEntry.findMany.mockResolvedValue([])
  db.loyaltyTransaction.findMany.mockResolvedValue([])
  resolveScope.mockResolvedValue({ ok: false, status: 403, error: 'Accès refusé' })
  franchise.computeFranchiseRoyalty.mockResolvedValue({ royaltyCents: 0, franchisorOperatorId: null, pointOfSaleId: null, rate: 0 })
  ledger.recordCourierTipLedgerEntry.mockResolvedValue({ ok: true })
})

describe('GET /api/orders/[id] — a non-owner gets nothing, and nothing is assembled for them', () => {
  it('B (consumer) on A\'s order → 403, no order, no ownerId, none of A\'s data; the handler stopped at the owner check', async () => {
    getToken.mockResolvedValue({ sub: B, role: 'consumer' })
    const res = await get()
    expect(res.status).toBe(403)
    const raw = await res.text()
    for (const s of PII) expect(raw).not.toContain(s)
    const body = JSON.parse(raw)
    expect(body).not.toHaveProperty('order')
    expect(body).not.toHaveProperty('ownerId')
    // Exactly the one ownership read — the tip column, the promotion name and the refund read-model
    // (three queries on a terminal paid order) were never reached for B.
    expect(db.order.findUnique).toHaveBeenCalledTimes(1)
    expect(db.promotion.findUnique).not.toHaveBeenCalled()
    expect(db.refund.findMany).not.toHaveBeenCalled()
    expect(db.ledgerEntry.findMany).not.toHaveBeenCalled()
    expect(db.loyaltyTransaction.findMany).not.toHaveBeenCalled()
    // …and the REAL client adoption refuses that answer under either identity.
    expect(adoptOwnedOrder(body, B)).toBeNull()
    expect(adoptOwnedOrder(body, A)).toBeNull()
  })

  it('B (operator NOT owning the restaurant) → 404, nothing either', async () => {
    getToken.mockResolvedValue({ sub: B, role: 'restaurant' })
    resolveScope.mockResolvedValue({ ok: true, operatorId: B, role: 'restaurant', ownedIds: ['rX'], restaurantId: 'rX' })
    const res = await get()
    expect(res.status).toBe(404)
    const raw = await res.text()
    for (const s of PII) expect(raw).not.toContain(s)
    expect(db.refund.findMany).not.toHaveBeenCalled()
  })

  it('no session, or a token without `sub` → nothing of A (401, or a refusal with no body to adopt)', async () => {
    getToken.mockResolvedValue(null)
    const r1 = await get()
    expect(r1.status).toBe(401)
    expect(await r1.text()).not.toContain('DISH-OF-A')
    getToken.mockResolvedValue({ role: 'consumer' })
    const r2 = await get()
    expect(r2.status).toBe(403)
    expect(await r2.text()).not.toContain('DISH-OF-A')
  })
})

describe('GET /api/orders/[id] — `ownerId` names the AUTHENTICATED caller, and the real client adoption keys on it', () => {
  it('A (owner) → 200, ownerId === token.sub; adopted under A, refused under B', async () => {
    getToken.mockResolvedValue({ sub: A, role: 'consumer' })
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ownerId).toBe(A)
    expect(adoptOwnedOrder<{ id: string }>(body, A)?.id).toBe(ORDER_A)
    // A tab whose React state still believes B can never paint a body the server attributed to A.
    expect(adoptOwnedOrder(body, B)).toBeNull()
  })

  it('a staff reader (operator owning the restaurant, or admin) is named as ITSELF — never as the consumer — so no consumer page adopts that body as A\'s', async () => {
    getToken.mockResolvedValue({ sub: 'op-1', role: 'restaurant' })
    resolveScope.mockResolvedValue({ ok: true, operatorId: 'op-1', role: 'restaurant', ownedIds: ['r1'], restaurantId: 'r1' })
    const staff = await (await get()).json()
    expect(staff.ownerId).toBe('op-1')
    expect(adoptOwnedOrder(staff, A)).toBeNull()

    getToken.mockResolvedValue({ sub: 'adm-1', role: 'admin' })
    resolveScope.mockResolvedValue({ ok: true, operatorId: 'adm-1', role: 'admin', ownedIds: [], restaurantId: null })
    const admin = await (await get()).json()
    expect(admin.ownerId).toBe('adm-1')
    expect(adoptOwnedOrder(admin, A)).toBeNull()
  })
})

describe('GET /api/orders/[id] — no answer may be stored by a browser or a shared cache', () => {
  it('every outcome (200 owner, 401, 403 non-owner, 404) is Cache-Control: private, no-store', async () => {
    const cases: Array<[string, () => void, number]> = [
      ['owner', () => getToken.mockResolvedValue({ sub: A }), 200],
      ['no session', () => getToken.mockResolvedValue(null), 401],
      ['non-owner', () => getToken.mockResolvedValue({ sub: B }), 403],
      ['missing order', () => { getToken.mockResolvedValue({ sub: A }); db.order.findUnique.mockResolvedValueOnce(null) }, 404],
    ]
    for (const [label, arrange, status] of cases) {
      arrange()
      const res = await get()
      expect(res.status, label).toBe(status)
      const cc = res.headers.get('cache-control') ?? ''
      expect(cc, `${label}: Cache-Control`).toMatch(/\bno-store\b/)
      expect(cc, `${label}: Cache-Control`).toMatch(/\bprivate\b/)
    }
  })
})

describe('POST /api/orders/[id]/pay — a PaymentIntent secret is released to the OWNER only', () => {
  it('B on A\'s order that ALREADY holds a live PaymentIntent → 403 BEFORE any Stripe call: no retrieve, no create, no cancel, no write, no secret', async () => {
    getToken.mockResolvedValue({ sub: B })
    db.order.findUnique.mockResolvedValue(UNPAID_WITH_LIVE_PI)
    stripe.retrieveIntent.mockResolvedValue({ id: 'pi_A', status: 'requires_payment_method', client_secret: SECRET_A, amount: 2000, application_fee_amount: 216, transfer_data: { destination: 'acct_r1' } })
    const res = await pay()
    expect(res.status).toBe(403)
    const raw = await res.text()
    expect(raw).not.toContain(SECRET_A)
    expect(JSON.parse(raw)).not.toHaveProperty('clientSecret')
    expect(stripe.retrieveIntent).not.toHaveBeenCalled()
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
    expect(stripe.cancelIntent).not.toHaveBeenCalled()
    expect(db.order.update).not.toHaveBeenCalled()
    expect(db.restaurant.findUnique).not.toHaveBeenCalled()
  })

  it('positive control — A on the same order gets that SAME live intent back (reuse): the secret withheld from B is really there', async () => {
    getToken.mockResolvedValue({ sub: A })
    db.order.findUnique.mockResolvedValue(UNPAID_WITH_LIVE_PI)
    stripe.retrieveIntent.mockResolvedValue({ id: 'pi_A', status: 'requires_payment_method', client_secret: SECRET_A, amount: 2000, application_fee_amount: 216, transfer_data: { destination: 'acct_r1' } })
    const res = await pay()
    expect(res.status).toBe(200)
    expect((await res.json()).clientSecret).toBe(SECRET_A)
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
  })

  it('B on A\'s order with NO PaymentIntent yet → 403, and no intent is created that A would later be handed', async () => {
    getToken.mockResolvedValue({ sub: B })
    db.order.findUnique.mockResolvedValue({ ...UNPAID_WITH_LIVE_PI, stripePaymentIntentId: null })
    stripe.createTicketPayment.mockResolvedValue({ id: 'pi_new', client_secret: 'cs_new_should_never_exist' })
    const res = await pay()
    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('cs_new')
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
    expect(db.order.update).not.toHaveBeenCalled()
  })

  it('a token without `sub` → 401 before the order is even read', async () => {
    getToken.mockResolvedValue({ role: 'consumer' })
    const res = await pay()
    expect(res.status).toBe(401)
    expect(db.order.findUnique).not.toHaveBeenCalled()
    expect(stripe.retrieveIntent).not.toHaveBeenCalled()
  })
})
