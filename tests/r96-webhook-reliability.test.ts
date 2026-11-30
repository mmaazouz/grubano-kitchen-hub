import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── R96 — B2B Stripe webhooks reliability (FICTITIOUS events only, Stripe + prisma mocked) ──
// Covers: paid vs unpaid sessions, async_payment_succeeded, replay, a second PaymentIntent on an
// already-paid row, session mismatch, session not persisted yet (fresh → 500 retry, old → 200 +
// trace), DB errors (bounded retry), amount / currency mismatch, CAS lost (concurrent twin vs state
// changed), and the checkout starters' paid → pending race. No real money, no network.

const { db, stripe, alerts, audit, gates } = vi.hoisted(() => ({
  db: {
    supplyOrder:    { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    serviceMission: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    serviceInvoice: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    stripePaymentException: { create: vi.fn(), updateMany: vi.fn() },
  },
  stripe: { getStripe: vi.fn(), constructEvent: vi.fn(), create: vi.fn() },
  alerts: { sendAdminMoneyReviewAlert: vi.fn() },
  audit:  { recordAdminAudit: vi.fn() },
  gates:  { supplier: vi.fn(() => true), prestataire: vi.fn(() => true) },
}))

vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/stripe', () => ({ getStripe: stripe.getStripe, mapAccountStatus: () => 'active' }))
vi.mock('@/lib/admin-alerts', () => ({ sendAdminMoneyReviewAlert: alerts.sendAdminMoneyReviewAlert }))
vi.mock('@/lib/admin-audit', () => ({ recordAdminAudit: audit.recordAdminAudit }))
vi.mock('@/lib/supplier-connect', () => ({
  isSupplierConnectLive: gates.supplier, isSupplierConnectEnabled: gates.supplier, applySupplierAccountStatus: vi.fn(),
}))
vi.mock('@/lib/prestataire-connect', () => ({
  isPrestataireConnectLive: gates.prestataire, applyPrestataireAccountStatus: vi.fn(),
}))

import { POST as supplierPOST } from '@/app/api/webhooks/stripe-supplier/route'
import { POST as prestatairePOST } from '@/app/api/webhooks/stripe-prestataire/route'
import { withinRetryWindow, readPaidCheckout, RETRY_WINDOW_SECONDS } from '@/lib/webhook-payment-trace'
import { startSupplyOrderCheckout, CheckoutAlreadyPaidError } from '@/lib/supply-payment'
import { startServiceDepositCheckout, startServiceInvoiceCheckout, startServiceBalanceCheckout } from '@/lib/service-payment'

const NOW_S = () => Math.floor(Date.now() / 1000)

function session(over: Record<string, unknown> = {}, meta: Record<string, string> = {}) {
  return {
    id: 'cs_A', object: 'checkout.session', mode: 'payment', status: 'complete', payment_status: 'paid',
    payment_intent: 'pi_A', amount_total: 23750, currency: 'eur',
    metadata: { grubano_channel: 'b2b_supply', supplyOrderId: 'o1', ...meta },
    ...over,
  }
}
function event(obj: unknown, over: Record<string, unknown> = {}) {
  return { id: 'evt_1', type: 'checkout.session.completed', created: NOW_S(), data: { object: obj }, ...over }
}
function req() {
  return new Request('https://app.test/api/webhooks/x', { method: 'POST', body: '{}', headers: { 'stripe-signature': 't=1,v1=fake' } })
}
async function deliver(post: (r: Request) => Promise<Response>, ev: unknown) {
  stripe.constructEvent.mockReturnValueOnce(ev)
  const res = await post(req())
  return { status: res.status, body: await res.json() }
}
const ORDER = { status: 'confirmed', paymentStatus: 'pending', stripeCheckoutSessionId: 'cs_A', stripePaymentIntentId: null, chargedCents: 23750 }

beforeEach(() => {
  vi.clearAllMocks()
  process.env.STRIPE_SUPPLIER_WEBHOOK_SECRET = 'whsec_test_fake'
  process.env.STRIPE_PRESTATAIRE_WEBHOOK_SECRET = 'whsec_test_fake'
  stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: stripe.constructEvent }, checkout: { sessions: { create: stripe.create } } })
  gates.supplier.mockReturnValue(true)
  gates.prestataire.mockReturnValue(true)
  // R99: the durable exception ledger resolves successfully by default.
  db.stripePaymentException.create.mockResolvedValue({})
  db.stripePaymentException.updateMany.mockResolvedValue({ count: 1 })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const traced = (reason: string) => {
  expect(alerts.sendAdminMoneyReviewAlert).toHaveBeenCalledWith(expect.objectContaining({ kind: 'payment_not_applied', dedupeKey: `evt_1:${reason}` }))
  expect(audit.recordAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment.not_applied', actorId: 'stripe-webhook' }))
}
const notTraced = () => {
  expect(alerts.sendAdminMoneyReviewAlert).not.toHaveBeenCalled()
  expect(audit.recordAdminAudit).not.toHaveBeenCalled()
}

describe('helpers', () => {
  it('withinRetryWindow: fresh / expired / future / garbage', () => {
    const now = 1_800_000_000_000
    expect(withinRetryWindow(now / 1000 - 60, now)).toBe(true)
    expect(withinRetryWindow(now / 1000 - RETRY_WINDOW_SECONDS - 1, now)).toBe(false)
    expect(withinRetryWindow(now / 1000 + 600, now)).toBe(true)
    expect(withinRetryWindow('x', now)).toBe(false)
    expect(withinRetryWindow(Number.NaN, now)).toBe(false)
  })
  it('readPaidCheckout: only payment + complete + paid', () => {
    expect(readPaidCheckout(session())).toMatchObject({ id: 'cs_A', paymentIntentId: 'pi_A', amountTotal: 23750, currency: 'eur' })
    expect(readPaidCheckout(session({ payment_status: 'unpaid' }))).toBeNull()
    expect(readPaidCheckout(session({ status: 'open' }))).toBeNull()
    expect(readPaidCheckout(session({ mode: 'subscription' }))).toBeNull()
    expect(readPaidCheckout(session({ payment_intent: { id: 'pi_X' } }))?.paymentIntentId).toBe('pi_X')
    expect(readPaidCheckout(session({ currency: 'EUR' }))?.currency).toBe('eur')
    expect(readPaidCheckout(null)).toBeNull()
  })
})

describe('stripe-supplier — gates & signature', () => {
  it('flag OFF → 404, nothing read', async () => {
    gates.supplier.mockReturnValue(false)
    const res = await supplierPOST(req())
    expect(res.status).toBe(404)
    expect(stripe.constructEvent).not.toHaveBeenCalled()
  })
  it('invalid signature → 400, no DB', async () => {
    stripe.constructEvent.mockImplementationOnce(() => { throw new Error('bad sig') })
    const res = await supplierPOST(req())
    expect(res.status).toBe(400)
    expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
  })
  it('missing signature header → 400', async () => {
    const res = await supplierPOST(new Request('https://app.test/x', { method: 'POST', body: '{}' }))
    expect(res.status).toBe(400)
  })
})

describe('stripe-supplier — paid checkout applied by CAS', () => {
  it('completed + paid → CAS write on own scalar state → 200 applied', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(supplierPOST, event(session()))
    expect(r).toEqual({ status: 200, body: { received: true, applied: true } })
    const arg = db.supplyOrder.updateMany.mock.calls[0][0]
    expect(arg.where).toEqual({ id: 'o1', stripeCheckoutSessionId: 'cs_A', status: { in: ['confirmed', 'preparing', 'delivered'] }, paymentStatus: { in: ['unpaid', 'pending'] } })
    expect(arg.data).toMatchObject({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_A' })
    notTraced()
  })
  it('completed but UNPAID (async SEPA) → 200, no read, no write', async () => {
    const r = await deliver(supplierPOST, event(session({ payment_status: 'unpaid' })))
    expect(r.status).toBe(200)
    expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
  it('then async_payment_succeeded (paid) → applied', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(supplierPOST, event(session(), { type: 'checkout.session.async_payment_succeeded' }))
    expect(r.body).toEqual({ received: true, applied: true })
  })
  it('other channel → silent 200, no DB', async () => {
    const r = await deliver(supplierPOST, event(session({}, { grubano_channel: 'service_invoice' })))
    expect(r.status).toBe(200)
    expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
    notTraced()
  })
  it('unrelated event type → 200, no DB', async () => {
    const r = await deliver(supplierPOST, event(session(), { type: 'checkout.session.expired' }))
    expect(r.status).toBe(200)
    expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
  })
})

describe('stripe-supplier — idempotency & out-of-order', () => {
  it('replay of the SAME payment on a paid row → noop, no write, no trace', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, paymentStatus: 'paid', stripePaymentIntentId: 'pi_A' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toEqual({ received: true, noop: true })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    notTraced()
  })
  it('paid row, DIFFERENT PaymentIntent → 200 + trace (double charge to review), no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, paymentStatus: 'paid', stripePaymentIntentId: 'pi_OTHER' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ applied: false, reason: 'already_paid_other_payment_intent' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    traced('already_paid_other_payment_intent')
  })
  it('session id NOT yet persisted, fresh event → 500 (Stripe retries), no write, logged + ONE retry alert, no audit row', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(500)
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    expect(alerts.sendAdminMoneyReviewAlert).toHaveBeenCalledTimes(1)
    expect(alerts.sendAdminMoneyReviewAlert).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'evt_1:retry:session_not_persisted_expired' }))
    expect(audit.recordAdminAudit).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[PAID-RETRY-PENDING]', expect.any(String))
  })
  it('session id NOT persisted, event older than the window → 200 + trace (no poison loop)', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    const r = await deliver(supplierPOST, event(session(), { created: NOW_S() - RETRY_WINDOW_SECONDS - 60 }))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ reason: 'session_not_persisted_expired' })
    traced('session_not_persisted_expired')
  })
  it('other session id stored → 200 + trace, no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ reason: 'session_mismatch' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    traced('session_mismatch')
  })
  it('cancelled order → target_not_payable, no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, status: 'cancelled' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ reason: 'target_not_payable' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
  it('refunded payment state → payment_state_not_payable, no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, paymentStatus: 'refunded' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ reason: 'payment_state_not_payable' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
  it('row missing → target_not_found + trace', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(null)
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ reason: 'target_not_found' })
    traced('target_not_found')
  })
  it('no supplyOrderId in metadata → target_not_found, no DB read', async () => {
    const r = await deliver(supplierPOST, event(session({}, { supplyOrderId: '' })))
    expect(r.body).toMatchObject({ reason: 'target_not_found' })
    expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
  })
  it('paid session without payment_intent → missing_payment_intent, no write', async () => {
    const r = await deliver(supplierPOST, event(session({ payment_intent: null })))
    expect(r.body).toMatchObject({ reason: 'missing_payment_intent' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
})

describe('stripe-supplier — amount / currency association', () => {
  it('amount differs from the persisted charged amount → trace, no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    const r = await deliver(supplierPOST, event(session({ amount_total: 100 })))
    expect(r.body).toMatchObject({ reason: 'amount_mismatch' })
    expect(alerts.sendAdminMoneyReviewAlert.mock.calls[0][0].facts).toMatchObject({ amountTotal: 100, expectedCents: 23750 })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
  it('currency other than eur → trace, no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    const r = await deliver(supplierPOST, event(session({ currency: 'usd' })))
    expect(r.body).toMatchObject({ reason: 'currency_mismatch' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })
  it('trace carries ids and cents only (no PII keys)', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    await deliver(supplierPOST, event(session({ amount_total: 1, customer_details: { email: 'x@example.test' } })))
    const facts = alerts.sendAdminMoneyReviewAlert.mock.calls[0][0].facts
    expect(JSON.stringify(facts)).not.toContain('@')
  })
})

describe('stripe-supplier — DB errors & concurrency', () => {
  it('read error, fresh event → 500 (bounded retry), retry alert de-duplicated per event', async () => {
    db.supplyOrder.findUnique.mockRejectedValueOnce(new Error('ECONNRESET'))
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(500)
    expect(alerts.sendAdminMoneyReviewAlert).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'evt_1:retry:persistence_failed_expired' }))
    expect(audit.recordAdminAudit).not.toHaveBeenCalled()
  })
  it('read error, expired event → 200 + trace', async () => {
    db.supplyOrder.findUnique.mockRejectedValueOnce(new Error('ECONNRESET'))
    const r = await deliver(supplierPOST, event(session(), { created: NOW_S() - RETRY_WINDOW_SECONDS - 1 }))
    expect(r.status).toBe(200)
    traced('persistence_failed_expired')
  })
  it('write error, fresh event → 500', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockRejectedValueOnce(new Error('lock wait timeout'))
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(500)
  })
  it('CAS lost to a concurrent twin delivery (same PI now paid) → noop, no trace', async () => {
    db.supplyOrder.findUnique
      .mockResolvedValueOnce(ORDER)
      .mockResolvedValueOnce({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_A' })
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 0 })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toEqual({ received: true, noop: true })
    notTraced()
  })
  it('CAS lost because the order changed (cancelled meanwhile) → trace state_changed_concurrently', async () => {
    db.supplyOrder.findUnique
      .mockResolvedValueOnce(ORDER)
      .mockResolvedValueOnce({ paymentStatus: 'pending', stripePaymentIntentId: null })
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 0 })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ reason: 'state_changed_concurrently' })
    traced('state_changed_concurrently')
  })
  it('two simultaneous deliveries: exactly one write applies, the other is a noop', async () => {
    db.supplyOrder.findUnique.mockImplementation(async (a: { select: Record<string, boolean> }) =>
      a.select.chargedCents ? ORDER : { paymentStatus: 'paid', stripePaymentIntentId: 'pi_A' })
    let applied = 0
    db.supplyOrder.updateMany.mockImplementation(async () => ({ count: applied++ === 0 ? 1 : 0 }))
    stripe.constructEvent.mockReturnValue(event(session()))
    const [a, b] = await Promise.all([supplierPOST(req()), supplierPOST(req())])
    const bodies = [await a.json(), await b.json()]
    expect(bodies).toContainEqual({ received: true, applied: true })
    expect(bodies).toContainEqual({ received: true, noop: true })
    notTraced()
  })
  it('a trace failure never changes the HTTP answer', async () => {
    alerts.sendAdminMoneyReviewAlert.mockRejectedValueOnce(new Error('smtp down'))
    audit.recordAdminAudit.mockRejectedValueOnce(new Error('db down'))
    db.supplyOrder.findUnique.mockResolvedValueOnce(null)
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(200)
  })
})

// ── prestataire: deposit + invoice ────────────────────────────────────────────
const depSession = (over: Record<string, unknown> = {}) => session(
  { amount_total: 3000, ...over },
  { grubano_channel: 'service_deposit', serviceMissionId: 'm1', serviceInvoiceId: 'inv1', supplyOrderId: '' },
)
const invSession = (over: Record<string, unknown> = {}) => session(
  { amount_total: 10000, ...over },
  { grubano_channel: 'service_invoice', serviceInvoiceId: 'inv1', supplyOrderId: '' },
)
const MISSION = {
  status: 'accepted', depositStatus: 'pending', depositStripeSessionId: 'cs_A', depositStripePaymentIntentId: null,
  depositPaidCents: 3000, invoice: { id: 'inv1' },
}
// R99: the starter persists the exact session amount (stripeCheckoutAmountCents) next to the session id.
const INVOICE = { status: 'issued', stripeCheckoutSessionId: 'cs_A', stripeCheckoutAmountCents: 10000, stripePaymentIntentId: null, serviceMission: { status: 'done' } }

describe('stripe-prestataire — deposit', () => {
  it('paid deposit → CAS on mission scalar state → applied', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce(MISSION)
    db.serviceMission.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.body).toEqual({ received: true, applied: true })
    expect(db.serviceMission.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'm1', depositStripeSessionId: 'cs_A', depositStatus: 'pending', status: { in: ['accepted', 'done'] } },
      data:  { depositStatus: 'paid', depositStripePaymentIntentId: 'pi_A' },
    })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
  })
  it('deposit event naming another mission\'s invoice → target_not_found, no write', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, invoice: { id: 'inv_OTHER' } })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.body).toMatchObject({ reason: 'target_not_found' })
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
  })
  it('deposit amount mismatch → trace, no write', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce(MISSION)
    const r = await deliver(prestatairePOST, event(depSession({ amount_total: 2999 })))
    expect(r.body).toMatchObject({ reason: 'amount_mismatch' })
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
  })
  it('deposit already paid by another PI → trace, no write', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, depositStatus: 'paid', depositStripePaymentIntentId: 'pi_OTHER' })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.body).toMatchObject({ reason: 'already_paid_other_payment_intent' })
  })
  it('deposit replay (same PI) → noop', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, depositStatus: 'paid', depositStripePaymentIntentId: 'pi_A' })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.body).toEqual({ received: true, noop: true })
  })
  it('cancelled mission → target_not_payable, no write', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, status: 'cancelled' })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.body).toMatchObject({ reason: 'target_not_payable' })
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
  })
  it('deposit unpaid (async) → 200, no read', async () => {
    const r = await deliver(prestatairePOST, event(depSession({ payment_status: 'unpaid' })))
    expect(r.status).toBe(200)
    expect(db.serviceMission.findUnique).not.toHaveBeenCalled()
  })
  it('deposit session NOT persisted, fresh event → 500 + retry alert, no write', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, depositStripeSessionId: null })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.status).toBe(500)
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
    expect(alerts.sendAdminMoneyReviewAlert).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'evt_1:retry:session_not_persisted_expired' }))
  })
  it('deposit DB error fresh → 500', async () => {
    db.serviceMission.findUnique.mockRejectedValueOnce(new Error('x'))
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.status).toBe(500)
  })
})

describe('stripe-prestataire — invoice', () => {
  it('paid invoice → CAS on invoice own state → applied', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce(INVOICE)
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toEqual({ received: true, applied: true })
    const arg = db.serviceInvoice.updateMany.mock.calls[0][0]
    expect(arg.where).toEqual({ id: 'inv1', stripeCheckoutSessionId: 'cs_A', status: 'issued' })
    expect(arg.data).toMatchObject({ status: 'paid', stripePaymentIntentId: 'pi_A' })
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
  })
  // R99: an invoice with no recorded checkout amount can no longer be applied (previously: no amount check).
  it('invoice without stripeCheckoutAmountCents → amount_unknown, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, stripeCheckoutAmountCents: null })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toMatchObject({ reason: 'amount_unknown' })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
    traced('amount_unknown')
  })
  it('R99: invoice amount differs from stripeCheckoutAmountCents → amount_mismatch, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce(INVOICE)
    const r = await deliver(prestatairePOST, event(invSession({ amount_total: 9999 })))
    expect(r.body).toMatchObject({ reason: 'amount_mismatch' })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
    traced('amount_mismatch')
  })
  it('cancelled mission → target_not_payable, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, serviceMission: { status: 'cancelled' } })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toMatchObject({ reason: 'target_not_payable' })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
  })
  it('void invoice → payment_state_not_payable, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, status: 'void' })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toMatchObject({ reason: 'payment_state_not_payable' })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
  })
  it('session mismatch → trace, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, stripeCheckoutSessionId: 'cs_OTHER' })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toMatchObject({ reason: 'session_mismatch' })
    traced('session_mismatch')
  })
  it('session not persisted + expired → 200 + trace', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, stripeCheckoutSessionId: null })
    const r = await deliver(prestatairePOST, event(invSession(), { created: NOW_S() - RETRY_WINDOW_SECONDS - 5 }))
    expect(r.status).toBe(200)
    traced('session_not_persisted_expired')
  })
  it('flag OFF → 404', async () => {
    gates.prestataire.mockReturnValue(false)
    const res = await prestatairePOST(req())
    expect(res.status).toBe(404)
  })
})

// ── checkout starters: a paid row is never rewritten to 'pending' (R90A paid → pending) ─────
describe('checkout starters — paid → pending race', () => {
  beforeEach(() => stripe.create.mockResolvedValue({ id: 'cs_NEW', url: 'https://checkout.stripe.test/cs_NEW' }))

  it('supply: conditional write excludes paid; count 0 → CheckoutAlreadyPaidError', async () => {
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(startSupplyOrderCheckout({ order: { id: 'o1', totalCents: 25000 }, supplierAccountId: 'acct_s', origin: 'https://app.test' }))
      .rejects.toBeInstanceOf(CheckoutAlreadyPaidError)
    expect(db.supplyOrder.updateMany.mock.calls[0][0].where).toEqual({ id: 'o1', paymentStatus: { not: 'paid' } })
    expect(db.supplyOrder.update).not.toHaveBeenCalled()
  })
  it('supply: unpaid row → pending written, URL returned', async () => {
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await startSupplyOrderCheckout({ order: { id: 'o1', totalCents: 25000 }, supplierAccountId: 'acct_s', origin: 'https://app.test' })
    expect(r.sessionId).toBe('cs_NEW')
  })
  it('deposit: NULL-safe condition (null OR not paid); count 0 → CheckoutAlreadyPaidError', async () => {
    db.serviceMission.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(startServiceDepositCheckout({
      missionId: 'm1', invoice: { id: 'inv1', number: 'F-1' }, depositCents: 3000, depositFeeCents: 100, prestataireAccountId: 'acct_p', origin: 'https://app.test',
    } as Parameters<typeof startServiceDepositCheckout>[0])).rejects.toBeInstanceOf(CheckoutAlreadyPaidError)
    expect(db.serviceMission.updateMany.mock.calls[0][0].where).toEqual({ id: 'm1', OR: [{ depositStatus: null }, { depositStatus: { not: 'paid' } }] })
  })
  it('invoice: paid invoice is never re-pointed at a new session', async () => {
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(startServiceInvoiceCheckout({
      invoice: { id: 'inv1', number: 'F-1', amountCents: 10000 }, prestataireAccountId: 'acct_p', origin: 'https://app.test',
    } as Parameters<typeof startServiceInvoiceCheckout>[0])).rejects.toBeInstanceOf(CheckoutAlreadyPaidError)
    expect(db.serviceInvoice.updateMany.mock.calls[0][0].where).toEqual({ id: 'inv1', status: { not: 'paid' } })
  })
  it('balance: paid invoice is never re-pointed at a new session', async () => {
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(startServiceBalanceCheckout({
      invoice: { id: 'inv1', number: 'F-1' }, balanceCents: 7000, balanceFeeCents: 200, prestataireAccountId: 'acct_p', origin: 'https://app.test',
    })).rejects.toBeInstanceOf(CheckoutAlreadyPaidError)
    expect(db.serviceInvoice.updateMany.mock.calls[0][0].where).toEqual({ id: 'inv1', status: { not: 'paid' } })
    expect(db.serviceInvoice.update).not.toHaveBeenCalled()
  })
})
