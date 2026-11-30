import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { getStripe, mapAccountStatus } from '@/lib/stripe'
import { isPrestataireConnectLive, applyPrestataireAccountStatus } from '@/lib/prestataire-connect'
import { SERVICE_PAY_CHANNEL, SERVICE_DEPOSIT_CHANNEL } from '@/lib/service-payment'
import { prisma } from '@/lib/prisma'
import {
  PAID_CHECKOUT_EVENTS, readPaidCheckout, resolveRetryingExceptions, tracePaidNotApplied, traceTransientRetry, withinRetryWindow,
  type PaidCheckout, type PaidNotAppliedReason, type PaidNotAppliedTrace,
} from '@/lib/webhook-payment-trace'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── POST /api/webhooks/stripe-prestataire — SEPARATE services webhook (P7 + P8) ─
// CLONE of /api/webhooks/stripe-supplier. P7: account.updated → prestataire KYB status. P8:
// a PAID Checkout session (completed+paid, or async_payment_succeeded) → mark the service invoice
// PAID / the deposit paid (CAS, idempotent). R96 — retry/trace policy: lib/webhook-payment-trace.ts. PRESTATAIRE Express
// accounts / service-invoice payments ONLY, verified with its OWN secret
// (STRIPE_PRESTATAIRE_WEBHOOK_SECRET — a DISTINCT Stripe endpoint). It NEVER touches the B2C
// webhook (/api/webhooks/stripe) nor the supplier webhook (/api/webhooks/stripe-supplier).
// DOUBLE-FLAG gated → 404 when OFF. No-ops for non-prestataire accounts / non-service sessions /
// any other event type.
export async function POST(req: Request) {
  // Double-flag gate (default CLOSED): OFF → the endpoint does not exist, no work done.
  if (!isPrestataireConnectLive()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const secret = process.env.STRIPE_PRESTATAIRE_WEBHOOK_SECRET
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
      await applyPrestataireAccountStatus(account.id, mapAccountStatus(account))
    } catch (err) {
      console.error('[stripe-prestataire webhook] account.updated', err instanceof Error ? err.message : err)
    }
    return NextResponse.json({ received: true })
  }
  if (!PAID_CHECKOUT_EVENTS.has(event.type)) return NextResponse.json({ received: true })

  const channel = (event.data.object as { metadata?: Record<string, unknown> | null })?.metadata?.grubano_channel
  if (channel !== SERVICE_DEPOSIT_CHANNEL && channel !== SERVICE_PAY_CHANNEL) return NextResponse.json({ received: true })
  const paid = readPaidCheckout(event.data.object)
  if (!paid) return NextResponse.json({ received: true }) // not (yet) paid → async_payment_succeeded follows
  return channel === SERVICE_DEPOSIT_CHANNEL ? handleDeposit(event, paid) : handleInvoice(event, paid)
}

// Same payable states the checkout starters require (deposit/route + forfait create 'accepted').
const PAYABLE_MISSION_STATUSES = ['accepted', 'done']

function outcome(event: Stripe.Event, base: Omit<PaidNotAppliedTrace, 'reason'>) {
  // R99 — a definitive 200 only once the exception is DURABLY recorded; otherwise 500 → redelivery.
  const skip = async (reason: PaidNotAppliedReason, extra: { expectedCents?: number | null } = {}) => {
    const durable = await tracePaidNotApplied({ ...base, ...extra, reason })
    if (!durable) return NextResponse.json({ error: 'payment_trace_not_durable' }, { status: 500 })
    return NextResponse.json({ received: true, applied: false, reason })
  }
  const transient = async (reason: PaidNotAppliedReason) => {
    if (!withinRetryWindow(event.created)) return skip(reason)
    await traceTransientRetry({ ...base, reason })
    return NextResponse.json({ error: 'payment_persistence_retry' }, { status: 500 })
  }
  const done = async (body: Record<string, unknown>) => {
    if (base.sessionId) await resolveRetryingExceptions(base.sessionId, body.applied ? 'applied_on_retry' : 'already_applied')
    return NextResponse.json(body)
  }
  return { skip, transient, done }
}

async function handleDeposit(event: Stripe.Event, paid: PaidCheckout): Promise<NextResponse> {
  const missionId = paid.metadata.serviceMissionId || null
  const invoiceId = paid.metadata.serviceInvoiceId || null
  const { skip, transient, done } = outcome(event, {
    channel: SERVICE_DEPOSIT_CHANNEL, eventId: event.id, eventType: event.type, sessionId: paid.id,
    paymentIntentId: paid.paymentIntentId, targetType: 'service_mission', targetId: missionId,
    amountTotal: paid.amountTotal, currency: paid.currency,
  })
  if (!missionId || !invoiceId) return skip('target_not_found')
  if (!paid.paymentIntentId) return skip('missing_payment_intent')

  let mission: {
    status: string; depositStatus: string | null; depositStripeSessionId: string | null
    depositStripePaymentIntentId: string | null; depositPaidCents: number; invoice: { id: string } | null
  } | null
  try {
    mission = await prisma.serviceMission.findUnique({
      where:  { id: missionId },
      select: {
        status: true, depositStatus: true, depositStripeSessionId: true, depositStripePaymentIntentId: true,
        depositPaidCents: true, invoice: { select: { id: true } },
      },
    })
  } catch (err) {
    console.error('[stripe-prestataire webhook] deposit read failed', err instanceof Error ? err.name : 'unknown')
    return transient('persistence_failed_expired')
  }
  if (!mission || mission.invoice?.id !== invoiceId) return skip('target_not_found')
  if (mission.depositStatus === 'paid') {
    if (mission.depositStripePaymentIntentId !== paid.paymentIntentId) { // R99 review: a NULL stored PI is not a replay
      return skip('already_paid_other_payment_intent')
    }
    return done({ received: true, noop: true })
  }
  if (!mission.depositStripeSessionId) return transient('session_not_persisted_expired')
  if (mission.depositStripeSessionId !== paid.id) return skip('session_mismatch')
  if (!PAYABLE_MISSION_STATUSES.includes(mission.status)) return skip('target_not_payable')
  if (mission.depositStatus !== 'pending') return skip('payment_state_not_payable')
  // R99 — currency and amount are REQUIRED to match (a missing value is a mismatch, never a pass).
  if (paid.currency !== 'eur') return skip('currency_mismatch')
  if (!(mission.depositPaidCents > 0)) return skip('amount_unknown')
  if (paid.amountTotal !== mission.depositPaidCents) return skip('amount_mismatch', { expectedCents: mission.depositPaidCents })

  let count = 0
  try {
    // CAS on the mission's OWN scalar state (no relational filter): exactly one writer wins.
    const res = await prisma.serviceMission.updateMany({
      where: {
        id: missionId, depositStripeSessionId: paid.id, depositStatus: 'pending',
        status: { in: PAYABLE_MISSION_STATUSES },
      },
      data: { depositStatus: 'paid', depositStripePaymentIntentId: paid.paymentIntentId },
    })
    count = res.count
  } catch (err) {
    console.error('[stripe-prestataire webhook] deposit write failed', err instanceof Error ? err.name : 'unknown')
    return transient('persistence_failed_expired')
  }
  if (count === 1) return done({ received: true, applied: true })
  try {
    const now = await prisma.serviceMission.findUnique({
      where: { id: missionId }, select: { depositStatus: true, depositStripePaymentIntentId: true },
    })
    if (now?.depositStatus === 'paid' && now.depositStripePaymentIntentId === paid.paymentIntentId) {
      return done({ received: true, noop: true })
    }
  } catch {
    return transient('persistence_failed_expired')
  }
  return skip('state_changed_concurrently')
}

async function handleInvoice(event: Stripe.Event, paid: PaidCheckout): Promise<NextResponse> {
  const invoiceId = paid.metadata.serviceInvoiceId || null
  const { skip, transient, done } = outcome(event, {
    channel: SERVICE_PAY_CHANNEL, eventId: event.id, eventType: event.type, sessionId: paid.id,
    paymentIntentId: paid.paymentIntentId, targetType: 'service_invoice', targetId: invoiceId,
    amountTotal: paid.amountTotal, currency: paid.currency,
  })
  if (!invoiceId) return skip('target_not_found')
  if (!paid.paymentIntentId) return skip('missing_payment_intent')

  let invoice: {
    status: string; stripeCheckoutSessionId: string | null; stripePaymentIntentId: string | null
    stripeCheckoutAmountCents: number | null
    serviceMission: { status: string } | null
  } | null
  try {
    invoice = await prisma.serviceInvoice.findUnique({
      where:  { id: invoiceId },
      select: {
        status: true, stripeCheckoutSessionId: true, stripePaymentIntentId: true, stripeCheckoutAmountCents: true,
        serviceMission: { select: { status: true } },
      },
    })
  } catch (err) {
    console.error('[stripe-prestataire webhook] invoice read failed', err instanceof Error ? err.name : 'unknown')
    return transient('persistence_failed_expired')
  }
  if (!invoice) return skip('target_not_found')
  if (invoice.status === 'paid') {
    if (invoice.stripePaymentIntentId !== paid.paymentIntentId) { // R99 review: a NULL stored PI is not a replay
      return skip('already_paid_other_payment_intent')
    }
    return done({ received: true, noop: true })
  }
  if (!invoice.stripeCheckoutSessionId) return transient('session_not_persisted_expired')
  if (invoice.stripeCheckoutSessionId !== paid.id) return skip('session_mismatch')
  // The mission state is READ, not CAS-guarded: a relational filter in updateMany is not proven to
  // be one atomic UPDATE on MySQL. The CAS below is on the invoice's OWN payment state.
  if (!invoice.serviceMission || !PAYABLE_MISSION_STATUSES.includes(invoice.serviceMission.status)) {
    return skip('target_not_payable')
  }
  if (invoice.status !== 'issued') return skip('payment_state_not_payable')
  // R99 — currency REQUIRED; the amount is compared to the EXACT amount the starter persisted with
  // the session id (full quote or balance-after-deposit). NULL (no recorded amount) → not applied,
  // durably traced for a human: never guessed.
  if (paid.currency !== 'eur') return skip('currency_mismatch')
  if (typeof invoice.stripeCheckoutAmountCents !== 'number' || !(invoice.stripeCheckoutAmountCents > 0)) {
    return skip('amount_unknown')
  }
  if (paid.amountTotal !== invoice.stripeCheckoutAmountCents) {
    return skip('amount_mismatch', { expectedCents: invoice.stripeCheckoutAmountCents })
  }

  let count = 0
  try {
    const res = await prisma.serviceInvoice.updateMany({
      where: { id: invoiceId, stripeCheckoutSessionId: paid.id, status: 'issued' },
      data:  { status: 'paid', paidAt: new Date(), stripePaymentIntentId: paid.paymentIntentId },
    })
    count = res.count
  } catch (err) {
    console.error('[stripe-prestataire webhook] invoice write failed', err instanceof Error ? err.name : 'unknown')
    return transient('persistence_failed_expired')
  }
  if (count === 1) return done({ received: true, applied: true })
  try {
    const now = await prisma.serviceInvoice.findUnique({
      where: { id: invoiceId }, select: { status: true, stripePaymentIntentId: true },
    })
    if (now?.status === 'paid' && now.stripePaymentIntentId === paid.paymentIntentId) {
      return done({ received: true, noop: true })
    }
  } catch {
    return transient('persistence_failed_expired')
  }
  return skip('state_changed_concurrently')
}
