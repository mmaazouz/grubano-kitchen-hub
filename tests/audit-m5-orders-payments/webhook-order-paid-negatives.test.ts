import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── AUDIT M5 / agent 2 — POST /api/webhooks/stripe · handleOrderPaid, negative controls ──────────
// Facts the money path must keep (all executed on the REAL route, Stripe/Prisma mocked):
//   • a succeeded PI that collected LESS than the stored total never confirms, never reveals, never
//     debits points (the at-cent guard);
//   • a PI naming an unknown order is acknowledged (200) and writes nothing;
//   • a REPLAY after the order is 'paid' is a pure no-op — no second paymentStatus write, no second
//     reveal, no second REDEEM debit (the redeem guard holds for SEQUENTIAL replays; the concurrent
//     duplicate case is documented in the audit report as P2, not covered here);
//   • the amount guard compares integer cents (Math.round) — a float total like 22,49 € is not
//     mis-rounded into a false « partial ».

const { db, stripe, alerts, state } = vi.hoisted(() => {
  const state = { paymentStatus: 'pending', status: 'awaiting_payment', total: 25, redeemRows: 0, decrements: [] as number[], reveals: 0, paidWrites: 0 }
  const db = {
    order: {
      findUnique: vi.fn(async ({ select }: { select: Record<string, boolean> }) =>
        select.pointsRedeemed
          ? { pointsRedeemed: 40, consumerId: 'c1' }
          : { id: 'o1', status: state.status, total: state.total, paymentStatus: state.paymentStatus, stripePaymentIntentId: 'pi_1' }),
      update: vi.fn(async ({ data }: { data: { paymentStatus?: string } }) => { if (data.paymentStatus === 'paid') { state.paymentStatus = 'paid'; state.paidWrites++ } return {} }),
      updateMany: vi.fn(async ({ where }: { where: { status?: string } }) => {
        if (where.status === 'awaiting_payment' && state.status === 'awaiting_payment') { state.status = 'received'; state.reveals++; return { count: 1 } }
        return { count: 0 }
      }),
    },
    loyaltyTransaction: {
      findFirst: vi.fn(async ({ where }: { where: { type: string } }) => (where.type === 'redeem' && state.redeemRows > 0 ? { id: 'rd' } : null)),
      create:    vi.fn(async () => { state.redeemRows++; return {} }),
    },
    loyaltyCustomer: {
      findUnique: vi.fn(async () => ({ id: 'lc1' })),
      update: vi.fn(async ({ data }: { data: { pointsBalance: { decrement: number } } }) => { state.decrements.push(data.pointsBalance.decrement); return {} }),
    },
    operator:    { findUnique: vi.fn(async () => ({ email: 'c1@example.test' })) },
    reservation: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    ledgerEntry: { create: vi.fn(async () => ({ id: 'le' })) },
    $transaction: vi.fn(async (arg: unknown) => (typeof arg === 'function' ? (arg as (tx: typeof db) => Promise<unknown>)(db) : Promise.all(arg as Promise<unknown>[]))),
  }
  return {
    db, state,
    stripe: { getStripe: vi.fn(), retrieveChargeFacts: vi.fn(), mapAccountStatus: vi.fn(), constructEvent: vi.fn() },
    alerts: { sendAdminGhostOrderAlert: vi.fn(async () => ({})), sendAdminStalePiAlert: vi.fn(async () => ({})), sendAdminMoneyReviewAlert: vi.fn(async () => ({})) },
  }
})
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/stripe', () => ({ getStripe: stripe.getStripe, retrieveChargeFacts: stripe.retrieveChargeFacts, mapAccountStatus: stripe.mapAccountStatus }))
vi.mock('@/lib/admin-alerts', () => alerts)

import { POST } from '@/app/api/webhooks/stripe/route'

const PI = { id: 'pi_1', amount_received: 2500, amount: 2500, application_fee_amount: 200, currency: 'eur', latest_charge: 'ch_1', metadata: { restaurantId: 'r1', orderId: 'o1', grubano_channel: 'pickup' } }
const fire = (pi: Record<string, unknown> = PI) => {
  stripe.constructEvent.mockReturnValue({ id: 'evt_1', type: 'payment_intent.succeeded', data: { object: pi } })
  return POST(new Request('http://x/api/webhooks/stripe', { method: 'POST', body: 'raw', headers: { 'stripe-signature': 'sig' } }))
}

beforeEach(() => {
  vi.clearAllMocks()
  state.paymentStatus = 'pending'; state.status = 'awaiting_payment'; state.total = 25
  state.redeemRows = 0; state.decrements = []; state.reveals = 0; state.paidWrites = 0
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
  stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: stripe.constructEvent } })
  stripe.retrieveChargeFacts.mockResolvedValue({ chargeId: 'ch_1', stripeFeeCents: 60, transferId: 'tr_1' })
})
afterEach(() => { delete process.env.STRIPE_WEBHOOK_SECRET })

describe('at-cent guard', () => {
  it('1 cent short → NOT confirmed, not revealed, no redeem debit (the ledger line is still written: money did move)', async () => {
    const res = await fire({ ...PI, amount_received: 2499 })
    expect(await res.json()).toMatchObject({ order: 'partial', collected: 2499, due: 1 })
    expect(state.paymentStatus).toBe('pending')
    expect(state.reveals).toBe(0)
    expect(state.decrements).toEqual([])
    expect(db.ledgerEntry.create).toHaveBeenCalledTimes(1)
  })

  it('float total 22,49 € vs 2249 c → confirmed (no false partial from 22.49 × 100 = 2248.999…)', async () => {
    state.total = 22.49
    const res = await fire({ ...PI, amount_received: 2249, amount: 2249 })
    expect(await res.json()).toMatchObject({ order: 'paid' })
    expect(state.paymentStatus).toBe('paid')
    expect(state.reveals).toBe(1)
  })

  it('overpaid by 1 cent → confirmed (warned), never refused', async () => {
    const res = await fire({ ...PI, amount_received: 2501 })
    expect(await res.json()).toMatchObject({ order: 'paid' })
  })
})

describe('unknown order', () => {
  it('→ 200 matched:false, no order write, no loyalty write', async () => {
    db.order.findUnique.mockImplementationOnce(async () => null)
    const res = await fire({ ...PI, metadata: { ...PI.metadata, orderId: 'nope' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ matched: false })
    expect(db.order.update).not.toHaveBeenCalled()
    expect(db.order.updateMany).not.toHaveBeenCalled()
    expect(db.loyaltyCustomer.update).not.toHaveBeenCalled()
  })
})

describe('sequential replay (Stripe at-least-once, deliveries one after the other)', () => {
  it('first delivery pays + reveals + debits 40 pts once; the replay is a pure no-op', async () => {
    const first = await fire()
    expect(await first.json()).toMatchObject({ order: 'paid' })
    expect(state.paidWrites).toBe(1); expect(state.reveals).toBe(1); expect(state.decrements).toEqual([40])

    const replay = await fire()
    const body = await replay.json()
    expect(body).toMatchObject({ noop: true })
    expect(body.healed).toBeUndefined()
    expect(state.paidWrites).toBe(1)
    expect(state.reveals).toBe(1)
    expect(state.decrements).toEqual([40])
    expect(state.redeemRows).toBe(1)
  })
})
