import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── WP-MONEY-01 · ghost-order expiry reconciliation ───────────────────────────
// A card order lazily expired (>24h) then its payment_intent.succeeded lands. The
// money was captured — never mark it paid-and-dead. Explicit paymentStatus sentinel
// ('reconcile_manual' / 'refunded'), admin alert, NEVER a silent money-out.
// P0-04 (vague 1) : l'auto-refund est gouverné par GHOST_ORDER_AUTO_REFUND_ENABLED
// (défaut OFF, SÉPARÉ de REFUNDS_ENABLED qui ne gouverne plus que l'outil admin) —
// REFUNDS_ENABLED=true seul ne déclenche AUCUN remboursement automatique. The
// nominal awaiting_payment→received path stays byte-identical (last test).

const { db, stripe, refund, emails, guard } = vi.hoisted(() => ({
  db: {
    order:              { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    loyaltyTransaction: { findFirst: vi.fn() },
    operator:           { findUnique: vi.fn() },
    loyaltyCustomer:    { findUnique: vi.fn() },
    reservation:        { findFirst: vi.fn() },
    ledgerEntry:        { create: vi.fn() },
    $transaction:       vi.fn(),
  },
  stripe: { getStripe: vi.fn(), retrieveChargeFacts: vi.fn(), mapAccountStatus: vi.fn(), constructEvent: vi.fn() },
  refund: { isRefundsEnabled: vi.fn(), isGhostOrderAutoRefundEnabled: vi.fn(), executeRefund: vi.fn() },
  emails: { sendAdminGhostOrderAlert: vi.fn() },
  guard: { assertChargeNotDisputed: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/stripe', () => ({ getStripe: stripe.getStripe, retrieveChargeFacts: stripe.retrieveChargeFacts, mapAccountStatus: stripe.mapAccountStatus }))
vi.mock('@/lib/refund', () => ({ isRefundsEnabled: refund.isRefundsEnabled, isGhostOrderAutoRefundEnabled: refund.isGhostOrderAutoRefundEnabled, executeRefund: refund.executeRefund }))
// PRE-MODE-B V1 — garde litige : neutre par défaut ici, pilotée par le cas « charge contestée ».
vi.mock('@/lib/refund-dispute-guard', () => ({ assertChargeNotDisputed: guard.assertChargeNotDisputed }))
vi.mock('@/lib/refund-preflight', () => ({ preflightRefundFunding: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/admin-alerts', () => ({ sendAdminGhostOrderAlert: emails.sendAdminGhostOrderAlert, sendAdminStalePiAlert: vi.fn(async () => ({ status: 'sent' })) }))

import { POST } from '@/app/api/webhooks/stripe/route'

const PI = {
  id: 'pi_1', amount_received: 10500, amount: 10500, application_fee_amount: 1200,
  transfer_data: { destination: 'acct_x' }, currency: 'eur', latest_charge: 'ch_1',
  metadata: { restaurantId: 'r1', orderId: 'o1', grubano_channel: 'delivery' },
}
const fire = (pi: any = PI) => { stripe.constructEvent.mockReturnValue({ type: 'payment_intent.succeeded', data: { object: pi } }); return POST(new Request('http://x/api/webhooks/stripe', { method: 'POST', body: 'raw', headers: { 'stripe-signature': 'sig' } })) }
const expiredOrder = (paymentStatus = 'pending') => ({ id: 'o1', status: 'expired', total: 105, paymentStatus, stripePaymentIntentId: 'pi_1' })
const updates = () => db.order.update.mock.calls.map((c: any) => c[0].data)

beforeEach(() => {
  vi.clearAllMocks()
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
  stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: stripe.constructEvent } })
  stripe.retrieveChargeFacts.mockResolvedValue({ chargeId: 'ch_1', stripeFeeCents: 250, transferId: 'tr_1' })
  db.ledgerEntry.create.mockResolvedValue({ id: 'le1' })
  db.order.update.mockResolvedValue({})
  db.order.updateMany.mockResolvedValue({ count: 1 })
  db.loyaltyTransaction.findFirst.mockResolvedValue(null)
  db.reservation.findFirst.mockResolvedValue(null)
  refund.isRefundsEnabled.mockReturnValue(false)
  refund.isGhostOrderAutoRefundEnabled.mockReturnValue(false)
  refund.executeRefund.mockResolvedValue({ ok: true })
  emails.sendAdminGhostOrderAlert.mockResolvedValue({ status: 'sent' })
  guard.assertChargeNotDisputed.mockResolvedValue({ ok: true })
})
afterEach(() => { delete process.env.STRIPE_WEBHOOK_SECRET })

describe('after expiry · AUTO-REFUND ON (GHOST_ORDER_AUTO_REFUND_ENABLED — P0-04)', () => {
  it('auto-refunds via lib/refund, marks refunded, never reveals to resto', async () => {
    refund.isGhostOrderAutoRefundEnabled.mockReturnValue(true)
    // T-48 (batch 2): an AUTOMATIC refund now also needs a live refund authorization —
    // a standing flag can no longer move money while the refund rail is closed.
    refund.isRefundsEnabled.mockReturnValue(true)
    db.order.findUnique.mockResolvedValue(expiredOrder())
    const res = await fire()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ order: 'expired_reconciled', refunded: true })
    expect(emails.sendAdminGhostOrderAlert).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'o1', paymentIntentId: 'pi_1', amountCents: 10500, refundsOn: true }))
    expect(refund.executeRefund).toHaveBeenCalledWith({ orderId: 'o1', reason: 'ghost_order_expired' })
    expect(updates()).toEqual([{ paymentStatus: 'paid', stripePaymentIntentId: 'pi_1' }, { paymentStatus: 'refunded' }])
    expect(db.order.updateMany).not.toHaveBeenCalled() // never flipped expired→received
  })

  // PRE-MODE-B V1 — un chargeback sort déjà l'argent sans toucher amount_refunded : rembourser
  // par-dessus paierait DEUX fois. Le refus arrive AVANT le moteur, donc avant la ligne Refund
  // 'pending' que le moteur écrit avant d'appeler Stripe (ligne fantôme que rien ne sait effacer).
  it('charge CONTESTÉE → le moteur n’est jamais appelé et la commande part en reconcile_manual', async () => {
    refund.isGhostOrderAutoRefundEnabled.mockReturnValue(true)
    refund.isRefundsEnabled.mockReturnValue(true)
    guard.assertChargeNotDisputed.mockResolvedValue({ ok: false, status: 409, error: 'Paiement contesté chez Stripe' })
    db.order.findUnique.mockResolvedValue(expiredOrder())
    const res = await fire()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ order: 'expired_reconciled', refunded: false })
    expect(guard.assertChargeNotDisputed).toHaveBeenCalledWith('pi_1')
    expect(refund.executeRefund).not.toHaveBeenCalled()
    expect(updates()).toEqual([{ paymentStatus: 'paid', stripePaymentIntentId: 'pi_1' }, { paymentStatus: 'reconcile_manual' }])
  })

  it('refund returns not-ok → marks reconcile_manual (never final paid)', async () => {
    refund.isGhostOrderAutoRefundEnabled.mockReturnValue(true)
    // T-48 (batch 2): an AUTOMATIC refund now also needs a live refund authorization —
    // a standing flag can no longer move money while the refund rail is closed.
    refund.isRefundsEnabled.mockReturnValue(true)
    refund.executeRefund.mockResolvedValue({ ok: false, status: 502, error: 'stripe down' })
    db.order.findUnique.mockResolvedValue(expiredOrder())
    const res = await fire()
    expect(await res.json()).toMatchObject({ order: 'expired_reconciled', refunded: false })
    expect(updates().at(-1)).toEqual({ paymentStatus: 'reconcile_manual' })
  })

  it('executeRefund THROWS → caught, marks reconcile_manual, webhook still 200', async () => {
    refund.isGhostOrderAutoRefundEnabled.mockReturnValue(true)
    // T-48 (batch 2): an AUTOMATIC refund now also needs a live refund authorization —
    // a standing flag can no longer move money while the refund rail is closed.
    refund.isRefundsEnabled.mockReturnValue(true)
    refund.executeRefund.mockRejectedValue(new Error('boom'))
    db.order.findUnique.mockResolvedValue(expiredOrder())
    const res = await fire()
    expect(res.status).toBe(200)
    expect(updates().at(-1)).toEqual({ paymentStatus: 'reconcile_manual' })
  })
})

describe('after expiry · AUTO-REFUND OFF (défaut) → manual queue, no money-out', () => {
  it('marks reconcile_manual, alerts admin, does NOT refund or reveal', async () => {
    refund.isGhostOrderAutoRefundEnabled.mockReturnValue(false)
    db.order.findUnique.mockResolvedValue(expiredOrder())
    const res = await fire()
    expect(await res.json()).toMatchObject({ order: 'expired_needs_reconciliation', autoRefund: 'gated' })
    expect(refund.executeRefund).not.toHaveBeenCalled()
    expect(emails.sendAdminGhostOrderAlert).toHaveBeenCalledWith(expect.objectContaining({ refundsOn: false }))
    expect(updates()).toEqual([{ paymentStatus: 'reconcile_manual', stripePaymentIntentId: 'pi_1' }])
    expect(db.order.updateMany).not.toHaveBeenCalled()
  })

  // ⭐ P0-04 — CRITÈRE D'ACCEPTATION Q3 : l'outil admin actif (REFUNDS_ENABLED=true,
  // le réglage bêta) ne déclenche AUCUN remboursement automatique au webhook.
  it("REFUNDS_ENABLED=true (outil admin actif) + auto-refund OFF → AUCUN refund auto, file manuelle", async () => {
    refund.isRefundsEnabled.mockReturnValue(true)          // outil admin actif (bêta)
    refund.isGhostOrderAutoRefundEnabled.mockReturnValue(false) // chemin webhook inactif
    db.order.findUnique.mockResolvedValue(expiredOrder())
    const res = await fire()
    expect(await res.json()).toMatchObject({ order: 'expired_needs_reconciliation', autoRefund: 'gated' })
    expect(refund.executeRefund).not.toHaveBeenCalled()    // aucune automatisation d'argent
    expect(updates()).toEqual([{ paymentStatus: 'reconcile_manual', stripePaymentIntentId: 'pi_1' }])
  })
})

describe('idempotent replay — condition (1)', () => {
  it('paymentStatus already reconcile_manual → no-op, no re-mark / no refund / no alert', async () => {
    db.order.findUnique.mockResolvedValue(expiredOrder('reconcile_manual'))
    const res = await fire()
    expect(await res.json()).toMatchObject({ noop: true, order: 'reconcile_manual' })
    expect(db.order.update).not.toHaveBeenCalled()
    expect(refund.executeRefund).not.toHaveBeenCalled()
    expect(emails.sendAdminGhostOrderAlert).not.toHaveBeenCalled()
  })
  it('paymentStatus already refunded → no-op', async () => {
    db.order.findUnique.mockResolvedValue(expiredOrder('refunded'))
    expect(await (await fire()).json()).toMatchObject({ noop: true, order: 'refunded' })
    expect(db.order.update).not.toHaveBeenCalled()
  })
})

describe('nominal path (not expired) — byte-identical', () => {
  it('R102 — the order expired between the read and the paid write (CAS count 0) → 500, never PAID+EXPIRED', async () => {
    db.order.findUnique.mockResolvedValue({ id: 'o1', status: 'awaiting_payment', total: 105, paymentStatus: 'pending', stripePaymentIntentId: 'pi_1' })
    db.order.updateMany.mockResolvedValueOnce({ count: 0 })
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await fire()
    expect(res.status).toBe(500)
    expect(db.order.update).not.toHaveBeenCalled()
    expect(db.order.updateMany).toHaveBeenCalledTimes(1) // no reveal attempted
    expect(err.mock.calls.some((c) => String(c[0]).includes('not confirmed by the conditional write'))).toBe(true)
    err.mockRestore()
  })

  it('awaiting_payment order → paid + reveal flip, no reconcile branch touched', async () => {
    db.order.findUnique.mockResolvedValue({ id: 'o1', status: 'awaiting_payment', total: 105, paymentStatus: 'pending', stripePaymentIntentId: 'pi_1' })
    const res = await fire()
    expect(await res.json()).toMatchObject({ order: 'paid' })
    // R102 — the paid write is a compare-and-set on "not expired" (an expiry landing between the read and the write
    // must never leave a PAID + EXPIRED order); the data written is unchanged.
    expect(db.order.updateMany).toHaveBeenCalledWith({ where: { id: 'o1', status: { not: 'expired' } }, data: { paymentStatus: 'paid', stripePaymentIntentId: 'pi_1' } })
    expect(db.order.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ paymentStatus: 'paid' }) }))
    expect(db.order.updateMany).toHaveBeenCalledWith({ where: { id: 'o1', status: 'awaiting_payment' }, data: { status: 'received' } })
    expect(refund.executeRefund).not.toHaveBeenCalled()
    expect(emails.sendAdminGhostOrderAlert).not.toHaveBeenCalled()
  })
})
