import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { getStripe, mapAccountStatus } from '@/lib/stripe'
import { applySupplierAccountStatus, isSupplierConnectLive } from '@/lib/supplier-connect'
import { SUPPLY_PAY_CHANNEL } from '@/lib/supply-payment'
import { prisma } from '@/lib/prisma'
import {
  PAID_CHECKOUT_EVENTS, readPaidCheckout, resolveRetryingExceptions, tracePaidNotApplied, traceTransientRetry, withinRetryWindow,
  type PaidNotAppliedReason,
} from '@/lib/webhook-payment-trace'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── POST /api/webhooks/stripe-supplier — SEPARATE B2B webhook (5b + 5c) ───────
// 5b: account.updated → supplier KYB status. 5c: a PAID Checkout session
// (checkout.session.completed with payment_status 'paid', or
// checkout.session.async_payment_succeeded) → mark the supply order PAID (CAS, idempotent).
// R96 — retry / trace policy documented in lib/webhook-payment-trace.ts. SUPPLIER Express accounts / B2B supply
// payments ONLY, verified with its OWN secret (STRIPE_SUPPLIER_WEBHOOK_SECRET — a
// distinct Stripe endpoint). It NEVER touches the B2C webhook (/api/webhooks/stripe).
// No-ops for non-supplier accounts / non-B2B sessions / any other event type.
export async function POST(req: Request) {
  // P0-06 — double-flag gate (patron stripe-prestataire, défaut FERMÉ) : rôle masqué →
  // l'endpoint n'existe pas. 404 AVANT la lecture du secret et avant tout travail.
  if (!isSupplierConnectLive()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const secret = process.env.STRIPE_SUPPLIER_WEBHOOK_SECRET
  if (!secret) return NextResponse.json({ error: 'webhook_not_configured' }, { status: 400 })

  const sig = req.headers.get('stripe-signature')
  if (!sig) return NextResponse.json({ error: 'missing signature' }, { status: 400 })

  let event: Stripe.Event
  try {
    const raw = await req.text()
    event = getStripe().webhooks.constructEvent(raw, sig, secret)
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  if (event.type === 'account.updated') {
    try {
      const account = event.data.object as Stripe.Account
      await applySupplierAccountStatus(account.id, mapAccountStatus(account))
    } catch (err) {
      // KYB status is re-sent by Stripe on the next account change; unchanged best-effort semantics.
      console.error('[stripe-supplier webhook] account.updated', err instanceof Error ? err.message : err)
    }
    return NextResponse.json({ received: true })
  }

  if (PAID_CHECKOUT_EVENTS.has(event.type)) return handleSupplyCheckout(event)
  return NextResponse.json({ received: true })
}

const PAYABLE_ORDER_STATUSES = ['confirmed', 'preparing', 'delivered']
const PAYABLE_PAYMENT_STATUSES = ['unpaid', 'pending']

async function handleSupplyCheckout(event: Stripe.Event): Promise<NextResponse> {
  const raw = event.data.object as { metadata?: Record<string, unknown> | null }
  // Not ours (other channel) → nothing to do. Checked before the paid test so foreign sessions stay silent.
  if (raw?.metadata?.grubano_channel !== SUPPLY_PAY_CHANNEL) return NextResponse.json({ received: true })
  const paid = readPaidCheckout(event.data.object)
  // Not (yet) paid: delayed method → async_payment_succeeded will follow. No write.
  if (!paid) return NextResponse.json({ received: true })

  const orderId = paid.metadata.supplyOrderId || null
  const base = {
    channel: SUPPLY_PAY_CHANNEL, eventId: event.id, eventType: event.type, sessionId: paid.id,
    paymentIntentId: paid.paymentIntentId, targetType: 'supply_order' as const, targetId: orderId,
    amountTotal: paid.amountTotal, currency: paid.currency,
  }
  // R99 — a definitive 200 only once the exception is DURABLY recorded; otherwise 500 → redelivery.
  const skip = async (reason: PaidNotAppliedReason, extra: { expectedCents?: number | null } = {}) => {
    const durable = await tracePaidNotApplied({ ...base, ...extra, reason })
    if (!durable) return NextResponse.json({ error: 'payment_trace_not_durable' }, { status: 500 })
    return NextResponse.json({ received: true, applied: false, reason })
  }
  const done = async (body: Record<string, unknown>) => {
    await resolveRetryingExceptions(paid.id, body.applied ? 'applied_on_retry' : 'already_applied')
    return NextResponse.json(body)
  }
  const transient = async (reason: PaidNotAppliedReason) => {
    if (withinRetryWindow(event.created)) {
      await traceTransientRetry({ ...base, reason })
      return NextResponse.json({ error: 'payment_persistence_retry' }, { status: 500 })
    }
    return skip(reason)
  }

  if (!orderId) return skip('target_not_found')
  if (!paid.paymentIntentId) return skip('missing_payment_intent')

  let order: { status: string; paymentStatus: string; stripeCheckoutSessionId: string | null; stripePaymentIntentId: string | null; chargedCents: number } | null
  try {
    order = await prisma.supplyOrder.findUnique({
      where:  { id: orderId },
      select: { status: true, paymentStatus: true, stripeCheckoutSessionId: true, stripePaymentIntentId: true, chargedCents: true },
    })
  } catch (err) {
    console.error('[stripe-supplier webhook] read failed', err instanceof Error ? err.name : 'unknown')
    return transient('persistence_failed_expired')
  }
  if (!order) return skip('target_not_found')

  if (order.paymentStatus === 'paid') {
    // Replay of the SAME payment → idempotent. A DIFFERENT PaymentIntent means a second charge.
    if (order.stripePaymentIntentId !== paid.paymentIntentId) { // R99 review: a NULL stored PI is not a replay
      return skip('already_paid_other_payment_intent')
    }
    return done({ received: true, noop: true })
  }
  // The checkout starter persists the session id AFTER Stripe created it: a fast webhook can
  // win that race → retry (bounded), never guess.
  if (!order.stripeCheckoutSessionId) return transient('session_not_persisted_expired')
  if (order.stripeCheckoutSessionId !== paid.id) return skip('session_mismatch')
  if (!PAYABLE_ORDER_STATUSES.includes(order.status)) return skip('target_not_payable')
  if (!PAYABLE_PAYMENT_STATUSES.includes(order.paymentStatus)) return skip('payment_state_not_payable')
  // R99 — currency and amount are REQUIRED to match (a missing value is a mismatch, never a pass).
  if (paid.currency !== 'eur') return skip('currency_mismatch')
  if (!(order.chargedCents > 0)) return skip('amount_unknown')
  if (paid.amountTotal !== order.chargedCents) return skip('amount_mismatch', { expectedCents: order.chargedCents })

  let count = 0
  try {
    // CAS on the row's OWN scalar state (no relational filter): exactly one writer wins.
    const res = await prisma.supplyOrder.updateMany({
      where: {
        id: orderId, stripeCheckoutSessionId: paid.id,
        status: { in: PAYABLE_ORDER_STATUSES }, paymentStatus: { in: PAYABLE_PAYMENT_STATUSES },
      },
      data: { paymentStatus: 'paid', paidAt: new Date(), stripePaymentIntentId: paid.paymentIntentId },
    })
    count = res.count
  } catch (err) {
    console.error('[stripe-supplier webhook] write failed', err instanceof Error ? err.name : 'unknown')
    return transient('persistence_failed_expired')
  }
  if (count === 1) return done({ received: true, applied: true })

  // Lost the CAS: a concurrent delivery applied it (fine) or the order changed under us (trace).
  try {
    const now = await prisma.supplyOrder.findUnique({
      where: { id: orderId }, select: { paymentStatus: true, stripePaymentIntentId: true },
    })
    if (now?.paymentStatus === 'paid' && now.stripePaymentIntentId === paid.paymentIntentId) {
      return done({ received: true, noop: true })
    }
  } catch {
    return transient('persistence_failed_expired')
  }
  return skip('state_changed_concurrently')
}
