import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── R99 — B2B Stripe webhooks: DURABLE "collected but not applied" ledger + strict amount checks ──
// FICTITIOUS events only; Stripe and prisma are mocked. No network, no real money.
// Rule under test: a webhook may answer a DEFINITIVE 200 for a paid-but-not-applied event ONLY once a
// StripePaymentException row is durably written; otherwise 500 (Stripe redelivers), whatever the age.

const { db, stripe, alerts, audit, gates, ledger } = vi.hoisted(() => {
  // In-memory StripePaymentException table with a UNIQUE eventId (P2002 on duplicate insert).
  const rows = new Map<string, Record<string, unknown>>()
  const P2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
  const ledger = {
    rows,
    fail: null as null | 'create' | 'all',
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (ledger.fail) throw new Error('db down')
      if (rows.has(data.eventId as string)) throw P2002()
      const row = { ...data, state: data.state ?? 'open', attempts: data.attempts ?? 1 }
      rows.set(data.eventId as string, row)
      return row
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (ledger.fail === 'all') throw new Error('db down')
      let count = 0
      for (const row of rows.values()) {
        if (where.eventId && row.eventId !== where.eventId) continue
        if (where.sessionId && row.sessionId !== where.sessionId) continue
        const st = where.state as unknown
        if (typeof st === 'string' && row.state !== st) continue
        if (st && typeof st === 'object' && !(st as { in: string[] }).in.includes(row.state as string)) continue
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in (v as object)) row[k] = (row[k] as number) + (v as { increment: number }).increment
          else row[k] = v
        }
        count++
      }
      return { count }
    }),
  }
  return {
    ledger,
    db: {
      supplyOrder:            { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
      serviceMission:         { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
      serviceInvoice:         { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
      stripePaymentException: { create: ledger.create, updateMany: ledger.updateMany },
    },
    stripe: { getStripe: vi.fn(), constructEvent: vi.fn(), create: vi.fn() },
    alerts: { sendAdminMoneyReviewAlert: vi.fn() },
    audit:  { recordAdminAudit: vi.fn() },
    gates:  { supplier: vi.fn(() => true), prestataire: vi.fn(() => true) },
  }
})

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
import { RETRY_WINDOW_SECONDS, persistPaymentException } from '@/lib/webhook-payment-trace'
import { startServiceInvoiceCheckout, startServiceBalanceCheckout } from '@/lib/service-payment'

const NOW_S = () => Math.floor(Date.now() / 1000)
const OLD_S = () => NOW_S() - RETRY_WINDOW_SECONDS - 3600

function session(over: Record<string, unknown> = {}, meta: Record<string, string> = {}) {
  return {
    id: 'cs_A', object: 'checkout.session', mode: 'payment', status: 'complete', payment_status: 'paid',
    payment_intent: 'pi_A', amount_total: 23750, currency: 'eur',
    metadata: { grubano_channel: 'b2b_supply', supplyOrderId: 'o1', ...meta },
    ...over,
  }
}
const depSession = (over: Record<string, unknown> = {}) => session(
  { amount_total: 3000, ...over },
  { grubano_channel: 'service_deposit', serviceMissionId: 'm1', serviceInvoiceId: 'inv1', supplyOrderId: '' },
)
const invSession = (over: Record<string, unknown> = {}) => session(
  { amount_total: 10000, ...over },
  { grubano_channel: 'service_invoice', serviceInvoiceId: 'inv1', supplyOrderId: '' },
)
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

const ORDER   = { status: 'confirmed', paymentStatus: 'pending', stripeCheckoutSessionId: 'cs_A', stripePaymentIntentId: null, chargedCents: 23750 }
const MISSION = {
  status: 'accepted', depositStatus: 'pending', depositStripeSessionId: 'cs_A', depositStripePaymentIntentId: null,
  depositPaidCents: 3000, invoice: { id: 'inv1' },
}
const INVOICE = {
  status: 'issued', stripeCheckoutSessionId: 'cs_A', stripePaymentIntentId: null, stripeCheckoutAmountCents: 10000,
  serviceMission: { status: 'done' },
}

beforeEach(() => {
  vi.clearAllMocks()
  ledger.rows.clear()
  ledger.fail = null
  process.env.STRIPE_SUPPLIER_WEBHOOK_SECRET = 'whsec_test_fake'
  process.env.STRIPE_PRESTATAIRE_WEBHOOK_SECRET = 'whsec_test_fake'
  stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: stripe.constructEvent }, checkout: { sessions: { create: stripe.create } } })
  gates.supplier.mockReturnValue(true)
  gates.prestataire.mockReturnValue(true)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const row = (id = 'evt_1') => ledger.rows.get(id)

// ══ A. Durable persistence ════════════════════════════════════════════════════════
describe('R99 A — a non-applied paid event gets a durable, recoverable row', () => {
  it('session mismatch → 200 ONLY with a StripePaymentException row carrying every reconciliation fact', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r).toEqual({ status: 200, body: { received: true, applied: false, reason: 'session_mismatch' } })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    expect(row()).toMatchObject({
      eventId: 'evt_1', eventType: 'checkout.session.completed', channel: 'b2b_supply', sessionId: 'cs_A',
      paymentIntentId: 'pi_A', targetType: 'supply_order', targetId: 'o1', reason: 'session_mismatch',
      amountTotal: 23750, currency: 'eur', state: 'open', attempts: 1,
    })
  })

  it('ledger write FAILS → 500 (Stripe redelivers), even for a permanent mismatch, no money write', async () => {
    ledger.fail = 'create'
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(500)
    expect(r.body).toEqual({ error: 'payment_trace_not_durable' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })

  it('ledger write FAILS on an OLD event → still 500 (no definitive 200 without a durable record)', async () => {
    ledger.fail = 'create'
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    const r = await deliver(supplierPOST, event(session(), { created: OLD_S() }))
    expect(r.status).toBe(500)
  })

  it('audit / alert unavailable do NOT change the answer when the ledger row exists', async () => {
    alerts.sendAdminMoneyReviewAlert.mockRejectedValueOnce(new Error('smtp down'))
    audit.recordAdminAudit.mockRejectedValueOnce(new Error('audit down'))
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(200)
    expect(row()?.state).toBe('open')
  })

  it('redelivery after restart → same row, attempts incremented, never a second row', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    await deliver(supplierPOST, event(session()))
    await deliver(supplierPOST, event(session()))
    await deliver(supplierPOST, event(session()))
    expect(ledger.rows.size).toBe(1)
    expect(row()?.attempts).toBe(3)
  })

  it('two CONCURRENT deliveries of the same event → one row (P2002 path), both answered 200', async () => {
    db.supplyOrder.findUnique.mockResolvedValue({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    stripe.constructEvent.mockReturnValue(event(session()))
    const [a, b] = await Promise.all([supplierPOST(req()), supplierPOST(req())])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(ledger.rows.size).toBe(1)
    expect(row()?.attempts).toBe(2)
  })

  it('a resolved row is never reopened by a late redelivery (still durable → 200)', async () => {
    ledger.rows.set('evt_1', { eventId: 'evt_1', state: 'resolved', attempts: 1, sessionId: 'cs_A' })
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(200)
    expect(row()?.state).toBe('resolved')
  })

  it('P2002 then a failing bump is still durable (the row exists)', async () => {
    ledger.rows.set('evt_1', { eventId: 'evt_1', state: 'open', attempts: 1 })
    ledger.updateMany.mockRejectedValueOnce(new Error('lock wait timeout'))
    const ok = await persistPaymentException({
      channel: 'b2b_supply', reason: 'session_mismatch', eventId: 'evt_1', eventType: 'checkout.session.completed',
      sessionId: 'cs_A', paymentIntentId: 'pi_A', targetType: 'supply_order', targetId: 'o1',
    }, 'open')
    expect(ok).toBe(true)
  })

  it('no event id → never claimed durable', async () => {
    const ok = await persistPaymentException({
      channel: 'b2b_supply', reason: 'session_mismatch', eventId: '', eventType: 'x',
      sessionId: null, paymentIntentId: null, targetType: 'supply_order', targetId: null,
    }, 'open')
    expect(ok).toBe(false)
    expect(ledger.create).not.toHaveBeenCalled()
  })
})

// ══ Transient → retry → applied ═══════════════════════════════════════════════════
describe('R99 A — transient failure, retry, then applied', () => {
  it('fresh event, session not yet persisted → 500 + a durable "retrying" row', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(500)
    expect(row()).toMatchObject({ state: 'retrying', reason: 'session_not_persisted_expired', sessionId: 'cs_A' })
  })

  it('database unavailable (read throws) → 500, no money write, retry row best-effort', async () => {
    ledger.fail = 'all'
    db.supplyOrder.findUnique.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    const r = await deliver(supplierPOST, event(session()))
    expect(r.status).toBe(500)
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })

  it('redelivery applies the payment → the retrying row is closed as applied_on_retry', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    await deliver(supplierPOST, event(session()))
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toEqual({ received: true, applied: true })
    expect(row()).toMatchObject({ state: 'applied', resolution: 'applied_on_retry', resolvedBy: 'stripe-webhook' })
  })

  it('old event (> retry window) with the session still not persisted → 200 only with an "open" row', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    const r = await deliver(supplierPOST, event(session(), { created: OLD_S() }))
    expect(r.status).toBe(200)
    expect(row()?.state).toBe('open')
  })
})

// ══ C. Coherence checks before any write ═════════════════════════════════════════
describe('R99 C — supplier amount / currency are REQUIRED to match', () => {
  it.each([
    ['amount differs',      session({ amount_total: 1 }),       'amount_mismatch'],
    ['amount missing',      session({ amount_total: null }),    'amount_mismatch'],
    ['currency differs',    session({ currency: 'usd' }),       'currency_mismatch'],
    ['currency missing',    session({ currency: null }),        'currency_mismatch'],
  ])('%s → not applied, durably traced', async (_l, s, reason) => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    const r = await deliver(supplierPOST, event(s))
    expect(r.body).toMatchObject({ applied: false, reason })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    expect(row()?.reason).toBe(reason)
  })

  it('expected amount unknown (chargedCents 0) → amount_unknown, no write', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, chargedCents: 0 })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ applied: false, reason: 'amount_unknown' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
  })

  it('missing PaymentIntent → not applied, durably traced', async () => {
    const r = await deliver(supplierPOST, event(session({ payment_intent: null })))
    expect(r.body).toMatchObject({ applied: false, reason: 'missing_payment_intent' })
    expect(row()?.reason).toBe('missing_payment_intent')
  })

  it('paid with a second PaymentIntent on an already-paid order → no write, durable row (no double billing)', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, paymentStatus: 'paid', stripePaymentIntentId: 'pi_FIRST' })
    const r = await deliver(supplierPOST, event(session()))
    expect(r.body).toMatchObject({ reason: 'already_paid_other_payment_intent' })
    expect(db.supplyOrder.updateMany).not.toHaveBeenCalled()
    expect(row()?.state).toBe('open')
  })

  it('legit payment applied exactly once; replay = noop; the row is never written back to pending', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    expect((await deliver(supplierPOST, event(session()))).body).toEqual({ received: true, applied: true })
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, paymentStatus: 'paid', stripePaymentIntentId: 'pi_A' })
    expect((await deliver(supplierPOST, event(session()))).body).toEqual({ received: true, noop: true })
    expect(db.supplyOrder.updateMany).toHaveBeenCalledTimes(1)
    for (const [a] of db.supplyOrder.updateMany.mock.calls) expect(a.data.paymentStatus).toBe('paid')
    expect(ledger.rows.size).toBe(0)
  })

  it('async payment FAILED → no read, no write, no row', async () => {
    const r = await deliver(supplierPOST, event(session({ payment_status: 'unpaid' }), { type: 'checkout.session.async_payment_failed' }))
    expect(r.status).toBe(200)
    expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
    expect(ledger.rows.size).toBe(0)
  })

  it('async payment SUCCEEDED → applied by CAS', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(supplierPOST, event(session(), { type: 'checkout.session.async_payment_succeeded' }))
    expect(r.body).toEqual({ received: true, applied: true })
  })
})

describe('R99 C — prestataire deposit', () => {
  it('amount / currency missing → not applied, durable row', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce(MISSION)
    const r1 = await deliver(prestatairePOST, event(depSession({ amount_total: null })))
    expect(r1.body).toMatchObject({ applied: false, reason: 'amount_mismatch' })
    db.serviceMission.findUnique.mockResolvedValueOnce(MISSION)
    const r2 = await deliver(prestatairePOST, event(depSession({ currency: null }), { id: 'evt_2' }))
    expect(r2.body).toMatchObject({ applied: false, reason: 'currency_mismatch' })
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
    expect(ledger.rows.size).toBe(2)
  })

  it('expected deposit unknown (0) → amount_unknown, no write', async () => {
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, depositPaidCents: 0 })
    const r = await deliver(prestatairePOST, event(depSession()))
    expect(r.body).toMatchObject({ reason: 'amount_unknown' })
    expect(db.serviceMission.updateMany).not.toHaveBeenCalled()
  })

  it('ledger unavailable on a deposit mismatch → 500', async () => {
    ledger.fail = 'create'
    db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, depositStripeSessionId: 'cs_OTHER' })
    expect((await deliver(prestatairePOST, event(depSession()))).status).toBe(500)
  })
})

describe('R99 C — prestataire invoice: the amount is now CHECKED (previous documented gap)', () => {
  it('amount equal to the persisted checkout amount → applied by CAS', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce(INVOICE)
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 1 })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toEqual({ received: true, applied: true })
    expect(db.serviceInvoice.findUnique.mock.calls[0][0].select.stripeCheckoutAmountCents).toBe(true)
  })

  it('amount DIFFERENT from the persisted checkout amount → not applied, durable row with expectedCents', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce(INVOICE)
    const r = await deliver(prestatairePOST, event(invSession({ amount_total: 9999 })))
    expect(r.body).toMatchObject({ applied: false, reason: 'amount_mismatch' })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ expectedCents: 10000, amountTotal: 9999, targetType: 'service_invoice' })
  })

  it('no persisted amount (legacy session) → amount_unknown, never guessed, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, stripeCheckoutAmountCents: null })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toMatchObject({ reason: 'amount_unknown' })
    expect(db.serviceInvoice.updateMany).not.toHaveBeenCalled()
  })

  it('currency missing → currency_mismatch, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce(INVOICE)
    const r = await deliver(prestatairePOST, event(invSession({ currency: null })))
    expect(r.body).toMatchObject({ reason: 'currency_mismatch' })
  })

  it('paid on a session that has since been REPLACED → session_mismatch, durable row, no write', async () => {
    db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, stripeCheckoutSessionId: 'cs_NEW' })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toMatchObject({ reason: 'session_mismatch' })
    expect(row()).toMatchObject({ sessionId: 'cs_A', state: 'open' })
  })

  it('CAS lost to a concurrent twin of the same payment → noop (one application only)', async () => {
    db.serviceInvoice.findUnique
      .mockResolvedValueOnce(INVOICE)
      .mockResolvedValueOnce({ status: 'paid', stripePaymentIntentId: 'pi_A' })
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 0 })
    const r = await deliver(prestatairePOST, event(invSession()))
    expect(r.body).toEqual({ received: true, noop: true })
  })
})

describe('R99 — checkout starters persist the exact session amount with the session id', () => {
  it('full invoice: stripeCheckoutAmountCents = the server-derived amount charged', async () => {
    stripe.create.mockResolvedValueOnce({ id: 'cs_X', url: 'https://checkout.test/x' })
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 1 })
    const out = await startServiceInvoiceCheckout({ invoice: { id: 'inv1', number: 'PRS-1', amountCents: 10000 }, prestataireAccountId: 'acct_1', origin: 'https://app.test' })
    const data = db.serviceInvoice.updateMany.mock.calls[0][0].data
    expect(data).toEqual({ stripeCheckoutSessionId: 'cs_X', stripeCheckoutAmountCents: out.chargedCents })
    expect(stripe.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(out.chargedCents)
  })

  it('balance: stripeCheckoutAmountCents = balanceCents (the session amount)', async () => {
    stripe.create.mockResolvedValueOnce({ id: 'cs_B', url: 'https://checkout.test/b' })
    db.serviceInvoice.updateMany.mockResolvedValueOnce({ count: 1 })
    await startServiceBalanceCheckout({ invoice: { id: 'inv1', number: 'PRS-1' }, balanceCents: 7000, balanceFeeCents: 300, prestataireAccountId: 'acct_1', origin: 'https://app.test' })
    expect(db.serviceInvoice.updateMany.mock.calls[0][0].data).toEqual({ stripeCheckoutSessionId: 'cs_B', stripeCheckoutAmountCents: 7000 })
    expect(stripe.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(7000)
  })
})

// ══ R99 review fixes ═════════════════════════════════════════════════════════════
describe('R99 review — exception states only escalate; a NULL stored PI is not a replay', () => {
  it('an OPEN row is never downgraded to retrying, so a later applied payment cannot auto-close it', async () => {
    // E1 recorded open (session mismatch) …
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    expect((await deliver(supplierPOST, event(session()))).status).toBe(200)
    expect(row()?.state).toBe('open')
    // … the same event is redelivered and hits a transient DB error …
    db.supplyOrder.findUnique.mockRejectedValueOnce(new Error('ECONNRESET'))
    expect((await deliver(supplierPOST, event(session()))).status).toBe(500)
    expect(row()).toMatchObject({ state: 'open', attempts: 2, reason: 'session_mismatch' })
    // … then ANOTHER event of the same session is applied: the open row stays open.
    db.supplyOrder.findUnique.mockResolvedValueOnce(ORDER)
    db.supplyOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    expect((await deliver(supplierPOST, event(session(), { id: 'evt_2' }))).body).toEqual({ received: true, applied: true })
    expect(row()?.state).toBe('open')
  })

  it('a retrying row escalates to open when the event later fails permanently', async () => {
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: null })
    await deliver(supplierPOST, event(session()))
    expect(row()?.state).toBe('retrying')
    db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, stripeCheckoutSessionId: 'cs_OTHER' })
    await deliver(supplierPOST, event(session()))
    expect(row()).toMatchObject({ state: 'open', reason: 'session_mismatch', attempts: 2 })
  })

  it.each([
    ['supplier', () => db.supplyOrder.findUnique.mockResolvedValueOnce({ ...ORDER, paymentStatus: 'paid', stripePaymentIntentId: null }), () => deliver(supplierPOST, event(session()))],
    ['deposit',  () => db.serviceMission.findUnique.mockResolvedValueOnce({ ...MISSION, depositStatus: 'paid', depositStripePaymentIntentId: null }), () => deliver(prestatairePOST, event(depSession()))],
    ['invoice',  () => db.serviceInvoice.findUnique.mockResolvedValueOnce({ ...INVOICE, status: 'paid', stripePaymentIntentId: null }), () => deliver(prestatairePOST, event(invSession()))],
  ])('%s: paid row with NULL PaymentIntent → not a noop, durably traced', async (_l, arm, go) => {
    arm()
    const r = await go()
    expect(r.body).toMatchObject({ applied: false, reason: 'already_paid_other_payment_intent' })
    expect(row()?.state).toBe('open')
  })
})
