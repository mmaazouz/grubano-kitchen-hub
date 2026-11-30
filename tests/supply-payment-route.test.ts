import './support/trusted-origin-env'
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'

// ── /api/marketplace/orders/[id]/pay + B2B payment webhook (Slice 5c) ─────────
// Pay is gated (flag + supplier active) + ownership + status confirmed; the
// webhook marks paid idempotently for b2b_supply sessions only.

const { db, caller, gate, lib, stripe, supConnect, alerts, audit } = vi.hoisted(() => ({
  db: { supplyOrder: { findUnique: vi.fn(), updateMany: vi.fn() }, stripePaymentException: { create: vi.fn(), updateMany: vi.fn() } },
  alerts: { sendAdminMoneyReviewAlert: vi.fn() },
  audit: { recordAdminAudit: vi.fn() },
  caller: vi.fn(),
  gate: vi.fn(),
  lib: { startSupplyOrderCheckout: vi.fn(), applySupplyOrderPaid: vi.fn(), MIN_SUPPLY_CHARGE_CENTS: 50, SUPPLY_PAY_CHANNEL: 'b2b_supply', CheckoutAlreadyPaidError: class CheckoutAlreadyPaidError extends Error {} },
  stripe: { getStripe: vi.fn(), mapAccountStatus: vi.fn() },
  supConnect: { applySupplierAccountStatus: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/operator-session', () => ({ callerOperator: caller }))
vi.mock('@/lib/supplier-connect', () => ({ isSupplierConnectEnabled: gate, isSupplierConnectLive: () => process.env.SUPPLIER_ENABLED === 'true' && gate(), applySupplierAccountStatus: supConnect.applySupplierAccountStatus }))
vi.mock('@/lib/supply-payment', () => lib)
vi.mock('@/lib/admin-alerts', () => alerts)
vi.mock('@/lib/admin-audit', () => audit)
vi.mock('@/lib/stripe', () => ({ getStripe: stripe.getStripe, mapAccountStatus: stripe.mapAccountStatus }))

import { POST as PAY } from '@/app/api/marketplace/orders/[id]/pay/route'
import { POST as WEBHOOK } from '@/app/api/webhooks/stripe-supplier/route'

// P0-06 — rôle(s) ouvert(s) pour ces tests : la surface est désormais derrière un
// flag de rôle (404 OFF — prouvé par tests/role-locks.test.ts) ; ici on teste la
// logique métier, donc on ouvre le rôle explicitement.
beforeEach(() => { process.env.SUPPLIER_ENABLED = 'true' })
afterEach(() => { delete process.env.SUPPLIER_ENABLED })

const payReq = () => new Request('http://x/api/marketplace/orders/o1/pay', { method: 'POST' })
const params = (id: string) => ({ params: { id } })
const ACTIVE_SUPPLIER = { status: 'active', stripeAccountId: 'acct_s', payoutStatus: 'active' }

beforeEach(() => {
  vi.clearAllMocks()
  // R99: durable exception ledger resolves OK by default
  db.stripePaymentException.create.mockResolvedValue({})
  db.stripePaymentException.updateMany.mockResolvedValue({ count: 1 })
})

describe('POST /pay — gate + ownership + status + supplier-active (amounts via 5a lib)', () => {
  beforeEach(() => { gate.mockReturnValue(true); caller.mockResolvedValue({ id: 'op1', role: 'restaurant' }) })

  it('403 gated when the flag is CLOSED — no checkout started', async () => {
    gate.mockReturnValue(false)
    const res = await PAY(payReq(), params('o1'))
    expect(res.status).toBe(403)
    expect((await res.json()).gated).toBe(true)
    expect(lib.startSupplyOrderCheckout).not.toHaveBeenCalled()
  })

  it('401 no operator', async () => {
    caller.mockResolvedValue(null)
    expect((await PAY(payReq(), params('o1'))).status).toBe(401)
  })

  it('403 when paying ANOTHER resto’s order', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op2', status: 'confirmed', paymentStatus: 'unpaid', totalCents: 25000, supplierProfile: ACTIVE_SUPPLIER })
    expect((await PAY(payReq(), params('o1'))).status).toBe(403)
    expect(lib.startSupplyOrderCheckout).not.toHaveBeenCalled()
  })

  it('409 when not confirmed; 409 when already paid', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op1', status: 'placed', paymentStatus: 'unpaid', totalCents: 25000, supplierProfile: ACTIVE_SUPPLIER })
    expect((await PAY(payReq(), params('o1'))).status).toBe(409)
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op1', status: 'confirmed', paymentStatus: 'paid', totalCents: 25000, supplierProfile: ACTIVE_SUPPLIER })
    expect((await PAY(payReq(), params('o1'))).status).toBe(409)
  })

  it('403 when the supplier is not payout-active', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op1', status: 'confirmed', paymentStatus: 'unpaid', totalCents: 25000, supplierProfile: { status: 'active', stripeAccountId: null, payoutStatus: 'pending' } })
    expect((await PAY(payReq(), params('o1'))).status).toBe(403)
    expect(lib.startSupplyOrderCheckout).not.toHaveBeenCalled()
  })

  it('403 when the supplier business status is SUSPENDED — even if payout-active (suspension blocks payment)', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op1', status: 'confirmed', paymentStatus: 'unpaid', totalCents: 25000, supplierProfile: { status: 'suspended', stripeAccountId: 'acct_s', payoutStatus: 'active' } })
    expect((await PAY(payReq(), params('o1'))).status).toBe(403)
    expect(lib.startSupplyOrderCheckout).not.toHaveBeenCalled()
  })

  it('confirmed + active + gate open → starts Checkout for ITS OWN order, returns url', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op1', status: 'confirmed', paymentStatus: 'unpaid', totalCents: 25000, supplierProfile: ACTIVE_SUPPLIER })
    lib.startSupplyOrderCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/x', sessionId: 'cs_1', chargedCents: 23750 })
    const res = await PAY(payReq(), params('o1'))
    expect(res.status).toBe(200)
    expect((await res.json()).url).toContain('checkout')
    expect(lib.startSupplyOrderCheckout.mock.calls[0][0]).toMatchObject({ order: { id: 'o1', totalCents: 25000 }, supplierAccountId: 'acct_s' })
  })

  it("'pending' RESUMES (not rejected): the idempotency key returns the SAME session, never a double charge", async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ id: 'o1', operatorId: 'op1', status: 'confirmed', paymentStatus: 'pending', totalCents: 25000, supplierProfile: ACTIVE_SUPPLIER })
    lib.startSupplyOrderCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/x', sessionId: 'cs_1', chargedCents: 23750 })
    const res = await PAY(payReq(), params('o1'))
    expect(res.status).toBe(200) // resume an abandoned checkout — same session via idempotency key
    expect(lib.startSupplyOrderCheckout).toHaveBeenCalledTimes(1)
  })
})

describe('webhook — checkout.session.completed → idempotent mark-paid (b2b only)', () => {
  beforeEach(() => { process.env.STRIPE_SUPPLIER_WEBHOOK_SECRET = 'whsec_test' })

  // R96: the webhook no longer calls applySupplyOrderPaid - it validates a PAID session against the
  // stored row (findUnique) and does its own CAS updateMany. A paid session = mode payment +
  // status complete + payment_status paid + payment_intent (new contract: events without these are ignored).
  const paidEvent = (over: Record<string, unknown> = {}) => ({
    id: 'evt_1', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
    data: { object: {
      id: 'cs_1', mode: 'payment', status: 'complete', payment_status: 'paid', payment_intent: 'pi_9',
      amount_total: 23750, currency: 'eur', metadata: { grubano_channel: 'b2b_supply', supplyOrderId: 'o1' }, ...over,
    } },
  })
  const ROW = { status: 'confirmed', paymentStatus: 'pending', stripeCheckoutSessionId: 'cs_1', stripePaymentIntentId: null, chargedCents: 23750 }
  const hook = (ev: unknown) => {
    stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: () => ev } })
    return WEBHOOK(new Request('http://x/api/webhooks/stripe-supplier', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=x' }, body: '{}' }))
  }

  it('b2b_supply PAID session + matching stored row -> CAS updateMany (session id in where), 200 applied:true', async () => {
    db.supplyOrder.findUnique.mockResolvedValue(ROW)
    db.supplyOrder.updateMany.mockResolvedValue({ count: 1 })
    const res = await hook(paidEvent())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ received: true, applied: true })
    expect(db.supplyOrder.updateMany).toHaveBeenCalledTimes(1)
    const arg = db.supplyOrder.updateMany.mock.calls[0][0]
    expect(arg.where).toMatchObject({ id: 'o1', stripeCheckoutSessionId: 'cs_1' })
    expect(arg.data).toMatchObject({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_9' })
    expect(lib.applySupplyOrderPaid).not.toHaveBeenCalled()
  })

  it('session NOT paid (payment_status unpaid) -> 200, no write', async () => {
    const res = await hook(paidEvent({ payment_status: 'unpaid' }))
    expect(res.status).toBe(200)
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })

  it('session id differs from the stored one -> 200 applied:false, NO write (session_mismatch)', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ ...ROW, stripeCheckoutSessionId: 'cs_other' })
    const res = await hook(paidEvent())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ applied: false, reason: 'session_mismatch' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })

  it('ignores a non-b2b checkout session', async () => {
    stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: () => ({ type: 'checkout.session.completed', data: { object: { metadata: { grubano_channel: 'something_else' } } } }) } })
    await WEBHOOK(new Request('http://x/api/webhooks/stripe-supplier', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=x' }, body: '{}' }))
    expect(lib.applySupplyOrderPaid).not.toHaveBeenCalled()
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
})
