import { recordAdminAudit } from '@/lib/admin-audit'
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
// "Trace" = a [PAID-NOT-APPLIED] console.error line (always) + a MONEY REVIEW admin alert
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

export interface PaidNotAppliedTrace {
  channel:         string
  reason:          PaidNotAppliedReason
  eventId:         string
  eventType:       string
  sessionId:       string | null
  paymentIntentId: string | null
  targetType:      'supply_order' | 'service_invoice' | 'service_mission'
  targetId:        string | null
  amountTotal?:    number | null
  expectedCents?:  number | null
  currency?:       string | null
}

export async function tracePaidNotApplied(t: PaidNotAppliedTrace): Promise<void> {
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
  try {
    await sendAdminMoneyReviewAlert({
      kind:      'payment_not_applied',
      // One alert per (event, reason): a Stripe redelivery of the same event is not re-alerted.
      dedupeKey: `${t.eventId}:${t.reason}`,
      title:     `Paiement Stripe encaissé mais non appliqué (${t.reason})`,
      facts,
    })
  } catch {
    /* best-effort */
  }
  try {
    await recordAdminAudit({
      actorId:    WEBHOOK_ACTOR_ID,
      actorEmail: null,
      action:     'payment.not_applied',
      targetType: t.targetType,
      targetId:   t.targetId,
      metadata:   facts,
    })
  } catch {
    /* best-effort */
  }
}

/**
 * R96 review — a TRANSIENT failure answered with 500 inside the retry window. Stripe TEST mode
 * retries only a few times over hours, so an event may never reach the "> window → 200 + trace"
 * branch: log every occurrence and raise ONE money-review alert per (event, reason) on the first
 * one. No AdminAuditLog row (the final outcome is traced by tracePaidNotApplied). Never throws.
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
