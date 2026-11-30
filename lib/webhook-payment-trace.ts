import { recordAdminAudit } from '@/lib/admin-audit'
import { prisma } from '@/lib/prisma'
import { sendAdminMoneyReviewAlert } from '@/lib/admin-alerts'

// ── R96 — B2B Checkout webhooks: retry policy + "paid but not applied" trace ──────────────
// Supplier (b2b_supply) and prestataire (service_invoice / service_deposit) payments are
// destination charges: once Stripe says the Checkout session is PAID, the money has moved.
// The handlers therefore follow ONE documented policy:
//
//   • Applied (CAS on the row's own payment state)            → 200
//   • Replay of an already-applied payment (same PI)           → 200, no write
//   • Session not paid yet (async method)                      → 200, no write — Stripe sends
//                                                                 checkout.session.async_payment_succeeded later
//   • TRANSIENT failure (DB error, session id not yet persisted by the checkout starter)
//       – event younger than RETRY_WINDOW_SECONDS            → 500 → Stripe redelivers (≈3 days, backoff)
//       – event older                                         → 200 + trace (stop the poison loop: the same
//                                                                 endpoint carries account.updated, and a
//                                                                 sustained failure rate can get it disabled)
//   • PERMANENT mismatch (order cancelled, other session, amount/currency differs, row missing,
//     a second PI on an already-paid row …)                  → 200 + trace, NO write
//
// "Trace" = (R99) a DURABLE StripePaymentException row — REQUIRED before any 200: if it cannot be
// written the handler answers 500 whatever the event age — + a [PAID-NOT-APPLIED] console.error line
// (always) + a MONEY REVIEW admin alert
// (console line + de-duplicated internal alert e-mail when ALERT_EMAIL is set — never a
// customer e-mail) + an AdminAuditLog row (when ADMIN_AUDIT_ENABLED). Ids and cents only: no
// personal data. Never throws — a trace failure must not change the HTTP answer.

export const RETRY_WINDOW_SECONDS = 24 * 60 * 60

export const WEBHOOK_ACTOR_ID = 'stripe-webhook'

/** true while Stripe should still be asked to redeliver (event.created is in seconds). */
export function withinRetryWindow(eventCreatedSeconds: unknown, nowMs: number = Date.now()): boolean {
  if (typeof eventCreatedSeconds !== 'number' || !Number.isFinite(eventCreatedSeconds)) return false
  const ageSeconds = nowMs / 1000 - eventCreatedSeconds
  // A clock skew that puts the event in the future is treated as fresh (retry is the safe side).
  return ageSeconds <= RETRY_WINDOW_SECONDS
}

export type PaidNotAppliedReason =
  | 'target_not_found'
  | 'target_not_payable'
  | 'payment_state_not_payable'
  | 'session_mismatch'
  | 'session_not_persisted_expired'
  | 'already_paid_other_payment_intent'
  | 'amount_mismatch'
  | 'currency_mismatch'
  | 'missing_payment_intent'
  | 'state_changed_concurrently'
  | 'persistence_failed_expired'
  | 'amount_unknown'
  // R102 — a consumer card order was PAID with a loyalty discount whose points could not be debited (hold
  // released by the 24 h expiry and the balance no longer covers them, or no LoyaltyCustomer). The money is
  // applied; the DISCOUNT is uncovered and needs a human reconciliation. See lib/loyalty-uncovered.ts.
  | 'loyalty_points_uncovered'

export interface PaidNotAppliedTrace {
  channel:         string
  reason:          PaidNotAppliedReason
  eventId:         string
  eventType:       string
  sessionId:       string | null
  paymentIntentId: string | null
  targetType:      'supply_order' | 'service_invoice' | 'service_mission' | 'order'
  targetId:        string | null
  amountTotal?:    number | null
  expectedCents?:  number | null
  currency?:       string | null
}

// ── R99 — DURABLE exception ledger (StripePaymentException) ─────────────────────────────────
// A console line or an e-mail is not a durable, recoverable record. A webhook may answer a
// DEFINITIVE 200 for a collected-but-not-applied payment ONLY after a StripePaymentException row
// exists for that event. If the row cannot be written (DB down, table missing before the
// migration), the handler answers 500 so Stripe redelivers — whatever the event age.
//
// Idempotent per Stripe event id: create, or on the unique-key collision (redelivery, or two
// concurrent deliveries racing the insert) bump attempts / lastSeenAt / reason on a row still
// in 'retrying' | 'open'. A row already 'applied' | 'resolved' | 'dismissed' is never reopened
// (the record exists → durable → true).
export type ExceptionState = 'retrying' | 'open'

function isUniqueViolation(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002'
}

export async function persistPaymentException(t: PaidNotAppliedTrace, state: ExceptionState): Promise<boolean> {
  if (typeof t.eventId !== 'string' || !t.eventId) return false
  const data = {
    eventType:       t.eventType,
    channel:         t.channel,
    sessionId:       t.sessionId,
    paymentIntentId: t.paymentIntentId,
    targetType:      t.targetType,
    targetId:        t.targetId,
    reason:          t.reason,
    amountTotal:     t.amountTotal ?? null,
    expectedCents:   t.expectedCents ?? null,
    currency:        t.currency ?? null,
  }
  try {
    await prisma.stripePaymentException.create({ data: { eventId: t.eventId, ...data, state, attempts: 1 } })
    return true
  } catch (err) {
    if (!isUniqueViolation(err)) {
      console.error('[PAYMENT-EXCEPTION-NOT-PERSISTED]', t.eventId, t.reason, err instanceof Error ? err.name : 'unknown')
      return false
    }
  }
  // Redelivery / concurrent insert of the SAME event: the row exists.
  // R99 review — states only ESCALATE: retrying → open. An 'open' row (permanent mismatch, waiting
  // for a human) is never downgraded to 'retrying' by a later transient failure, so it can never be
  // auto-closed by resolveRetryingExceptions().
  try {
    const now = new Date()
    const res = state === 'open'
      ? await prisma.stripePaymentException.updateMany({
          where: { eventId: t.eventId, state: { in: ['retrying', 'open'] } },
          data:  { attempts: { increment: 1 }, lastSeenAt: now, reason: t.reason, state: 'open' },
        })
      : await prisma.stripePaymentException.updateMany({
          where: { eventId: t.eventId, state: 'retrying' },
          data:  { attempts: { increment: 1 }, lastSeenAt: now, reason: t.reason },
        })
    if (res.count === 0 && state === 'retrying') {
      // An 'open' row: count the observation without touching its state.
      const bumped = await prisma.stripePaymentException.updateMany({
        where: { eventId: t.eventId, state: 'open' },
        data:  { attempts: { increment: 1 }, lastSeenAt: now },
      })
      if (bumped.count === 0) console.error('[PAYMENT-EXCEPTION-ALREADY-CLOSED]', t.eventId, t.reason)
    } else if (res.count === 0) {
      // Already applied / resolved / dismissed: never reopened, but the new observation is logged.
      console.error('[PAYMENT-EXCEPTION-ALREADY-CLOSED]', t.eventId, t.reason)
    }
    return true
  } catch (err) {
    // The row exists (P2002 proved it) — durable even if the counter could not be bumped.
    console.error('[PAYMENT-EXCEPTION-BUMP-FAILED]', t.eventId, err instanceof Error ? err.name : 'unknown')
    return true
  }
}

/** Close the 'retrying' rows of a Checkout session once its payment IS applied (on a redelivery,
 *  or via another event of the same session). Rows in 'open' (permanent mismatch) stay open for a
 *  human. Best-effort: the money state is already correct, a failure only leaves a stale row. */
export async function resolveRetryingExceptions(sessionId: string, resolution: 'applied_on_retry' | 'already_applied'): Promise<void> {
  if (!sessionId) return
  try {
    await prisma.stripePaymentException.updateMany({
      where: { sessionId, state: 'retrying' },
      data:  { state: 'applied', resolution, resolvedAt: new Date(), resolvedBy: WEBHOOK_ACTOR_ID },
    })
  } catch (err) {
    console.error('[PAYMENT-EXCEPTION-RESOLVE-FAILED]', sessionId, err instanceof Error ? err.name : 'unknown')
  }
}

/**
 * Trace a collected-but-NOT-applied payment. Returns TRUE only when the durable
 * StripePaymentException row exists — the caller may then answer 200. FALSE → the caller MUST
 * answer 500 (Stripe redelivers). The console line, the money-review alert and the
 * AdminAuditLog row stay best-effort and never change the answer.
 */
export async function tracePaidNotApplied(t: PaidNotAppliedTrace): Promise<boolean> {
  const facts = {
    channel:         t.channel,
    reason:          t.reason,
    eventId:         t.eventId,
    eventType:       t.eventType,
    sessionId:       t.sessionId,
    paymentIntentId: t.paymentIntentId,
    targetType:      t.targetType,
    targetId:        t.targetId,
    amountTotal:     t.amountTotal ?? null,
    expectedCents:   t.expectedCents ?? null,
    currency:        t.currency ?? null,
  }
  try {
    console.error('[PAID-NOT-APPLIED]', JSON.stringify(facts))
  } catch {
    /* never throw */
  }
  const durable = await persistPaymentException(t, 'open')
  try {
    await sendAdminMoneyReviewAlert({
      kind:      'payment_not_applied',
      // One alert per (event, reason): a Stripe redelivery of the same event is not re-alerted.
      dedupeKey: `${t.eventId}:${t.reason}`,
      // R102 review P2-2 — a loyalty-uncovered record is NOT an unapplied payment (the order IS paid): its own wording,
      // so nobody re-applies or refunds a valid order on the strength of the generic title.
      title:     t.reason === 'loyalty_points_uncovered'
        ? `Remise fidélité non couverte — commande PAYÉE et confirmée, points non débités (${t.targetId ?? '?'})`
        : `Paiement Stripe encaissé mais non appliqué (${t.reason})`,
      facts:     { ...facts, durable },
    })
  } catch {
    /* best-effort */
  }
  try {
    await recordAdminAudit({
      actorId:    WEBHOOK_ACTOR_ID,
      actorEmail: null,
      action:     t.reason === 'loyalty_points_uncovered' ? 'loyalty.discount_uncovered' : 'payment.not_applied',
      targetType: t.targetType,
      targetId:   t.targetId,
      metadata:   { ...facts, durable },
    })
  } catch {
    /* best-effort */
  }
  return durable
}

/**
 * R96 review — a TRANSIENT failure answered with 500 inside the retry window. Stripe TEST mode
 * retries only a few times over hours, so an event may never reach the "> window → 200 + trace"
 * branch: log every occurrence and raise ONE money-review alert per (event, reason) on the first
 * one, and (R99) a best-effort StripePaymentException row in state 'retrying'. No AdminAuditLog
 * row (the final outcome is traced by tracePaidNotApplied). Never throws.
 */
export async function traceTransientRetry(t: PaidNotAppliedTrace): Promise<void> {
  const facts = {
    channel: t.channel, reason: t.reason, eventId: t.eventId, eventType: t.eventType, sessionId: t.sessionId,
    paymentIntentId: t.paymentIntentId, targetType: t.targetType, targetId: t.targetId,
    amountTotal: t.amountTotal ?? null, currency: t.currency ?? null,
  }
  try {
    console.error('[PAID-RETRY-PENDING]', JSON.stringify(facts))
  } catch {
    /* never throw */
  }
  // R99 — durable 'retrying' row (best-effort: the DB is often what failed; the answer is 500 anyway).
  await persistPaymentException(t, 'retrying')
  try {
    await sendAdminMoneyReviewAlert({
      kind:      'payment_not_applied',
      dedupeKey: `${t.eventId}:retry:${t.reason}`,
      title:     `Paiement Stripe encaissé, application en attente de nouvel essai (${t.reason})`,
      facts,
    })
  } catch {
    /* best-effort */
  }
}

/** Checkout session fields the handlers rely on, read defensively from an untyped event object. */
export interface PaidCheckout {
  id:              string
  paymentIntentId: string | null
  amountTotal:     number | null
  currency:        string | null
  metadata:        Record<string, string>
}

/**
 * The ONLY shape that proves money was collected: a payment-mode session, complete AND paid.
 * `checkout.session.completed` arrives with payment_status 'unpaid' for delayed methods (SEPA…)
 * and must not be applied; `checkout.session.async_payment_succeeded` carries 'paid' later.
 */
export function readPaidCheckout(obj: unknown): PaidCheckout | null {
  const s = obj as {
    id?: unknown; mode?: unknown; status?: unknown; payment_status?: unknown
    payment_intent?: unknown; amount_total?: unknown; currency?: unknown; metadata?: unknown
  } | null
  if (!s || typeof s.id !== 'string' || !s.id) return null
  if (s.mode !== 'payment' || s.status !== 'complete' || s.payment_status !== 'paid') return null
  const pi = s.payment_intent
  const paymentIntentId =
    typeof pi === 'string' && pi ? pi
    : pi && typeof (pi as { id?: unknown }).id === 'string' ? (pi as { id: string }).id
    : null
  const metadata: Record<string, string> = {}
  if (s.metadata && typeof s.metadata === 'object') {
    for (const [k, v] of Object.entries(s.metadata as Record<string, unknown>)) if (typeof v === 'string') metadata[k] = v
  }
  return {
    id: s.id,
    paymentIntentId,
    amountTotal: typeof s.amount_total === 'number' ? s.amount_total : null,
    currency:    typeof s.currency === 'string' ? s.currency.toLowerCase() : null,
    metadata,
  }
}

export const PAID_CHECKOUT_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])
