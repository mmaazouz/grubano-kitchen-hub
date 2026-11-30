import { prisma } from '@/lib/prisma'
import { tracePaidNotApplied, WEBHOOK_ACTOR_ID } from '@/lib/webhook-payment-trace'

// ── R102 — DURABLE record of an UNCOVERED loyalty discount ─────────────────────────────────────────────
//
// A card order discounted with loyalty points reserves them at creation (R101). If the payment lands AFTER
// the 24 h sweep returned the points, the webhook re-consumes them with a guarded decrement — and when the
// customer has spent them elsewhere meanwhile the decrement is refused (a balance is never driven negative).
// The money is captured, the order may even be confirmed, but the DISCOUNT the customer received is no longer
// backed by points: Grubano carries it. Before R102 the only trace was a console line.
//
// Now: ONE StripePaymentException row per order (eventId `loyalty_uncovered:<orderId>`, the R99 durable ledger,
// idempotent on its unique key, state 'open' until a human resolves it), plus the best-effort admin
// money-review alert and AdminAuditLog row that tracePaidNotApplied already writes. Nothing here moves money
// or points: it only RECORDS the fact so the reconciliation can find it (see lib/loyalty-reconcile-report.ts).
//
// Fields: amountTotal = cents captured, expectedCents = the uncovered discount (Order.loyaltyCreditCents),
// paymentIntentId = the PI that paid. `outcome` 'none' = the points could not be attributed to any
// LoyaltyCustomer (same consequence, same record).

export const LOYALTY_UNCOVERED_REASON = 'loyalty_points_uncovered' as const
export const LOYALTY_UNCOVERED_CHANNEL = 'consumer_order_loyalty'

/** The one idempotency key of an order's uncovered-discount record. */
export const loyaltyUncoveredEventId = (orderId: string): string => `loyalty_uncovered:${orderId}`

export interface LoyaltyUncoveredFacts {
  orderId:            string
  paymentIntentId:    string | null
  capturedCents:      number | null
  currency:           string | null
  loyaltyCreditCents: number | null
  outcome:            'insufficient' | 'none'
}

/** Returns true only when the durable row exists (created now or already there). Never throws. */
export async function traceLoyaltyUncovered(f: LoyaltyUncoveredFacts): Promise<boolean> {
  try {
    return await tracePaidNotApplied({
      channel:         LOYALTY_UNCOVERED_CHANNEL,
      reason:          LOYALTY_UNCOVERED_REASON,
      eventId:         loyaltyUncoveredEventId(f.orderId),
      eventType:       `payment_intent.succeeded:${f.outcome}`,
      sessionId:       null,
      paymentIntentId: f.paymentIntentId,
      targetType:      'order',
      targetId:        f.orderId,
      amountTotal:     f.capturedCents,
      expectedCents:   f.loyaltyCreditCents,
      currency:        f.currency,
    })
  } catch (e) {
    console.error('[LOYALTY MISS] uncovered-discount record failed:', f.orderId, e instanceof Error ? e.message : e)
    return false
  }
}

/**
 * R102 review P3-1 — a later delivery DID consume the points (balance grew back, or a concurrent consume won):
 * the open record is no longer true. Close it ('applied', resolvedBy the webhook) so nobody compensates a discount
 * that is now covered. Only rows still 'open' | 'retrying' move; a human resolution is never overwritten.
 * Best-effort, one indexed UPDATE on the unique key (0 rows in the normal case).
 */
export async function resolveLoyaltyUncovered(orderId: string): Promise<void> {
  try {
    await prisma.stripePaymentException.updateMany({
      where: { eventId: loyaltyUncoveredEventId(orderId), state: { in: ['open', 'retrying'] } },
      data:  { state: 'applied', resolution: 'applied_on_retry', resolvedAt: new Date(), resolvedBy: WEBHOOK_ACTOR_ID },
    })
  } catch (e) {
    console.error('[LOYALTY MISS] uncovered-discount record could not be closed:', orderId, e instanceof Error ? e.message : e)
  }
}
