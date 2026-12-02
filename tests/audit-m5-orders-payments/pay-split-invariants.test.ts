import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── AUDIT M5 / agent 2 — POST /api/orders/[id]/pay : the split is an accounting identity ──────────
//
// For every PaymentIntent the route creates, with FIXED vectors across the modes and the rounding
// edges, the following must hold on the REAL route (pure maths real: lib/commission, lib/promotions,
// lib/tips; only Stripe, Prisma and the royalty/tip writers are mocked):
//   (I1) amount  = round(order.total × 100)               — the customer is charged the stored total;
//   (I2) fee     = commission(grid, base) [+ smallFee + tip − loyaltyCredit] — integer cents, 0 ≤ fee ≤ amount;
//   (I3) net     = amount − fee = (subtotal + delivery − promo) − commission — « le resto touche plein » :
//                  the small fee, the tip and the loyalty credit never move the restaurant's net;
//   (I4) destination = the restaurant's stripeAccountId AT PAYMENT TIME (a PI stamped with a previous
//                  account is cancelled and recreated, never reused);
//   (I5) the grid is 8 % pickup / 12 % delivery on the PRODUCT base, delivery fee 100 % to the resto,
//                  founders offer → 0, per-establishment override honoured.
// A vector that fails here is a split that does not add up — the one thing a ledger cannot repair.

const { db, stripe, getToken, franchise, ledger } = vi.hoisted(() => ({
  db: {
    // R96 (cf26a761) — the route stores the new PI with a compare-and-set `order.updateMany` (WHERE the row is
    // still the paymentStatus + stripePaymentIntentId this request read), no longer an unconditional update.
    order:      { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    restaurant: { findUnique: vi.fn() },
  },
  stripe: {
    createTicketPayment: vi.fn(),
    retrieveIntent: vi.fn(),
    cancelIntent: vi.fn(),
    getPublishableKey: vi.fn(() => 'pk_test'),
    eurosToCents: (e: number) => Math.round(e * 100), // REAL
  },
  getToken: vi.fn(),
  franchise: { computeFranchiseRoyalty: vi.fn(), recordFranchiseRoyalty: vi.fn() },
  ledger: { recordCourierTipLedgerEntry: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/stripe', () => stripe)
vi.mock('next-auth/jwt', () => ({ getToken }))
vi.mock('@/lib/franchise-royalty', () => franchise)
vi.mock('@/lib/ledger', () => ledger)

import { POST } from '@/app/api/orders/[id]/pay/route'

const pay = () => POST(new NextRequest('http://x/api/orders/o1/pay', { method: 'POST' }), { params: { id: 'o1' } })

type OrderRow = {
  id: string; consumerId: string; restaurantId: string; status: string; paymentMethod: string
  subtotal: number; deliveryFee: number; total: number; fulfillmentType: 'pickup' | 'delivery'
  stripePaymentIntentId: string | null; paymentStatus: string; pointOfSaleId: null
  loyaltyCreditCents: number; smallOrderFeeCents: number; tipCents: number
}
const order = (o: Partial<OrderRow>): OrderRow => ({
  id: 'o1', consumerId: 'c1', restaurantId: 'r1', status: 'awaiting_payment', paymentMethod: 'card',
  subtotal: 0, deliveryFee: 0, total: 0, fulfillmentType: 'pickup',
  stripePaymentIntentId: null, paymentStatus: 'pending', pointOfSaleId: null,
  loyaltyCreditCents: 0, smallOrderFeeCents: 0, tipCents: 0,
  ...o,
})
type RestoRow = {
  stripeAccountId: string; stripeAccountStatus: string
  commissionRateDineIn: number | null; commissionRatePickup: number | null; commissionRateDelivery: number | null
  commissionFreeUntil: Date | null
}
const RESTO: RestoRow = {
  stripeAccountId: 'acct_now', stripeAccountStatus: 'active',
  commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null,
}
const created = () => stripe.createTicketPayment.mock.calls[0][0] as {
  amountCents: number; connect?: { destination: string; applicationFeeCents: number }
  extraMetadata: Record<string, string>; idempotencyKey: string
}

beforeEach(() => {
  vi.clearAllMocks()
  getToken.mockResolvedValue({ sub: 'c1' })
  db.restaurant.findUnique.mockResolvedValue(RESTO)
  db.order.update.mockResolvedValue({})
  // R96 — the row is still the one this request read: the CAS writes exactly one row.
  db.order.updateMany.mockResolvedValue({ count: 1 })
  franchise.computeFranchiseRoyalty.mockResolvedValue({ royaltyCents: 0, franchisorOperatorId: null, pointOfSaleId: null, rate: 0 })
  ledger.recordCourierTipLedgerEntry.mockResolvedValue({ ok: true })
  stripe.createTicketPayment.mockImplementation(async (o: { amountCents: number; connect?: { destination: string; applicationFeeCents: number } }) => ({
    id: 'pi_new', client_secret: 'cs_new', amount: o.amountCents,
    application_fee_amount: o.connect?.applicationFeeCents ?? 0,
    transfer_data: o.connect ? { destination: o.connect.destination } : undefined,
  }))
})
afterEach(() => { delete process.env.TIPS_ENABLED; delete process.env.COMMISSION_BASE })

/** Fixed vectors. `total` is what POST /api/orders stored (food + smallFee − credit + tip, EUR float). */
const VECTORS: Array<{
  name: string; order: Partial<OrderRow>; resto?: Partial<RestoRow>; env?: Record<string, string>
  amount: number; fee: number; net: number; rate: string
}> = [
  { name: 'pickup 8 % — 33,33 € (round half-up on 266,64)',
    order: { subtotal: 33.33, total: 33.33, fulfillmentType: 'pickup' },
    amount: 3333, fee: 267, net: 3066, rate: '0.08' },
  { name: 'delivery 12 % — 19,99 € + 2,50 € delivery (delivery fee 100 % resto)',
    order: { subtotal: 19.99, deliveryFee: 2.5, total: 22.49, fulfillmentType: 'delivery' },
    amount: 2249, fee: 240, net: 2009, rate: '0.12' },
  { name: 'founders offer (commissionFreeUntil in the future) → fee 0, net = amount',
    order: { subtotal: 40, total: 40, fulfillmentType: 'pickup' },
    resto: { commissionFreeUntil: new Date(Date.now() + 86_400_000) },
    amount: 4000, fee: 0, net: 4000, rate: '0' },
  { name: 'per-establishment override 5 % pickup',
    order: { subtotal: 12.3, total: 12.3, fulfillmentType: 'pickup' },
    resto: { commissionRatePickup: 0.05 },
    amount: 1230, fee: 62, net: 1168, rate: '0.05' },
  { name: 'promo 5 € financed by the resto — commission on the DISCOUNTED base (default)',
    order: { subtotal: 30, total: 25, fulfillmentType: 'pickup' },
    amount: 2500, fee: 200, net: 2300, rate: '0.08' },
  { name: 'promo 5 € with COMMISSION_BASE=list — commission on the list base',
    order: { subtotal: 30, total: 25, fulfillmentType: 'pickup' }, env: { COMMISSION_BASE: 'list' },
    amount: 2500, fee: 240, net: 2260, rate: '0.08' },
  { name: 'loyalty credit 2,00 € (≤ commission by the D5 cap) — absorbed by Grubano, resto net PLEIN',
    order: { subtotal: 20, deliveryFee: 2.5, total: 20.5, loyaltyCreditCents: 200, fulfillmentType: 'delivery' },
    amount: 2050, fee: 40, net: 2010, rate: '0.12' },
  { name: 'small-order fee 1,00 € — paid by the client, kept by Grubano, resto net PLEIN',
    order: { subtotal: 10, total: 11, smallOrderFeeCents: 100, fulfillmentType: 'pickup' },
    amount: 1100, fee: 180, net: 920, rate: '0.08' },
  { name: 'TIPS ON — tip 1,50 € held in the fee, resto net PLEIN',
    order: { subtotal: 20, deliveryFee: 2.5, total: 24, tipCents: 150, fulfillmentType: 'delivery' }, env: { TIPS_ENABLED: 'true' },
    amount: 2400, fee: 390, net: 2010, rate: '0.12' },
  { name: 'everything at once — promo 1 €, credit 0,50 €, small fee 1 €, tip 0,75 € (TIPS ON)',
    // food 11,50 − promo 1 = 10,50 ; + fee 1,00 − credit 0,50 + tip 0,75 = 11,75
    order: { subtotal: 11.5, total: 11.75, smallOrderFeeCents: 100, loyaltyCreditCents: 50, tipCents: 75, fulfillmentType: 'pickup' }, env: { TIPS_ENABLED: 'true' },
    // base 1150 − 100 = 1050 → 8 % = 84 ; fee = (84 − 50) + 100 + 75 = 209 ; net = 1175 − 209 = 966 = 1050 − 84
    amount: 1175, fee: 209, net: 966, rate: '0.08' },
  { name: 'tiny order near the Stripe minimum — fee never exceeds the amount',
    order: { subtotal: 0.6, total: 1.6, smallOrderFeeCents: 100, fulfillmentType: 'pickup' },
    amount: 160, fee: 105, net: 55, rate: '0.08' },
]

describe('split identity on fixed vectors — amount = fee + net, fee from the grid, resto net PLEIN', () => {
  for (const v of VECTORS) {
    it(v.name, async () => {
      for (const [k, val] of Object.entries(v.env ?? {})) process.env[k] = val
      db.order.findUnique.mockResolvedValue(order(v.order))
      db.restaurant.findUnique.mockResolvedValue({ ...RESTO, ...(v.resto ?? {}) })
      const res = await pay()
      expect(res.status).toBe(201)
      const c = created()
      // (I1) the customer is charged exactly the stored total, in integer cents
      expect(c.amountCents).toBe(v.amount)
      expect(Number.isInteger(c.amountCents)).toBe(true)
      // (I2) the fee is the grid, integer, bounded
      const fee = c.connect?.applicationFeeCents ?? 0
      expect(fee).toBe(v.fee)
      expect(Number.isInteger(fee)).toBe(true)
      expect(fee).toBeGreaterThanOrEqual(0)
      expect(fee).toBeLessThanOrEqual(c.amountCents)
      // (I3) the identity — and the restaurant's net is the plein
      expect(c.amountCents - fee).toBe(v.net)
      // (I4) routed to the establishment's CURRENT account
      expect(c.connect?.destination).toBe('acct_now')
      // (I5) the rate stamped on the PI is the one the grid resolved
      expect(c.extraMetadata.commission_rate).toBe(v.rate)
      expect(c.extraMetadata.orderId).toBe('o1')
      // The response echoes the same amount — the client can never see a different figure
      expect(await res.json()).toMatchObject({ amount: v.amount, currency: 'eur' })
    })
  }
})

describe('(I4) destination = the account at PAYMENT time', () => {
  it('a usable PI stamped with the PREVIOUS Connect account is cancelled and recreated on the current one (never reused)', async () => {
    db.order.findUnique.mockResolvedValue(order({ subtotal: 100, deliveryFee: 5, total: 105, fulfillmentType: 'delivery', stripePaymentIntentId: 'pi_old' }))
    stripe.retrieveIntent.mockResolvedValue({
      id: 'pi_old', status: 'requires_payment_method', client_secret: 'cs_old', amount: 10500,
      application_fee_amount: 1200, transfer_data: { destination: 'acct_previous' },
    })
    stripe.cancelIntent.mockResolvedValue({ id: 'pi_old', status: 'canceled' })
    const res = await pay()
    expect(res.status).toBe(201)
    expect(stripe.cancelIntent).toHaveBeenCalledWith('pi_old')
    const c = created()
    expect(c.connect).toEqual({ destination: 'acct_now', applicationFeeCents: 1200 })
    // the new intent's idempotency key names the superseded PI, so it cannot collide with the first create
    expect(c.idempotencyKey).toBe('orderpay-o1-10500-1200-pi_old')
    expect(await res.json()).toMatchObject({ clientSecret: 'cs_new' })
  })

  it('a usable PI on the SAME account with the same amount and fee is reused as-is (no second charge)', async () => {
    db.order.findUnique.mockResolvedValue(order({ subtotal: 100, deliveryFee: 5, total: 105, fulfillmentType: 'delivery', stripePaymentIntentId: 'pi_same' }))
    stripe.retrieveIntent.mockResolvedValue({
      id: 'pi_same', status: 'requires_payment_method', client_secret: 'cs_same', amount: 10500,
      application_fee_amount: 1200, transfer_data: { destination: 'acct_now' },
    })
    const res = await pay()
    expect(res.status).toBe(200)
    expect(stripe.cancelIntent).not.toHaveBeenCalled()
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
    expect(await res.json()).toMatchObject({ clientSecret: 'cs_same', amount: 10500 })
  })

  it('a PI already SUCCEEDED (webhook lag) → 409, no cancel, no new charge', async () => {
    db.order.findUnique.mockResolvedValue(order({ subtotal: 100, deliveryFee: 5, total: 105, fulfillmentType: 'delivery', stripePaymentIntentId: 'pi_done' }))
    stripe.retrieveIntent.mockResolvedValue({ id: 'pi_done', status: 'succeeded', client_secret: 'cs', amount: 10500 })
    const res = await pay()
    expect(res.status).toBe(409)
    expect(stripe.cancelIntent).not.toHaveBeenCalled()
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
  })
})

describe('double-click « Commander » — two first /pay calls share ONE Stripe idempotency key', () => {
  it('both concurrent calls send the identical key (Stripe collapses them into one PaymentIntent)', async () => {
    // R96 — ONE stateful row: both calls read it before either writes (the double-click race); the R96 CAS
    // (WHERE paymentStatus + stripePaymentIntentId = what was read) lets exactly one write land, the other
    // re-reads the row, finds the SAME PaymentIntent Stripe collapsed both creates into, and converges.
    const row = order({ subtotal: 25.5, total: 25.5, fulfillmentType: 'pickup' })
    db.order.findUnique.mockImplementation(async () => ({ ...row }))
    db.order.updateMany.mockImplementation(async ({ where, data }: {
      where: { id: string; paymentStatus: string; stripePaymentIntentId: string | null }
      data: Partial<OrderRow>
    }) => {
      if (where.id !== row.id || where.paymentStatus !== row.paymentStatus || where.stripePaymentIntentId !== row.stripePaymentIntentId) return { count: 0 }
      Object.assign(row, data)
      return { count: 1 }
    })
    const [a, b] = await Promise.all([pay(), pay()])
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    const keys = stripe.createTicketPayment.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey)
    expect(keys).toEqual(['orderpay-o1-2550-204-first', 'orderpay-o1-2550-204-first'])
    // R96 — the CAS really raced (one winner, one loser that converged), the row holds the one shared PI,
    // and the loser never cancelled the PI the row points at.
    expect(db.order.updateMany).toHaveBeenCalledTimes(2)
    expect(row).toMatchObject({ stripePaymentIntentId: 'pi_new', paymentStatus: 'pending' })
    expect(stripe.cancelIntent).not.toHaveBeenCalled()
  })
})
