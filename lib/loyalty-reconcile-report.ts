import type { PrismaClient } from '@prisma/client'
import { REDEEM_HOLD_TYPE } from '@/lib/loyalty-hold'
import { LOYALTY_UNCOVERED_REASON } from '@/lib/loyalty-uncovered'

// ── R102 — READ-ONLY loyalty / payment reconciliation report ───────────────────────────────────────────
//
// Surfaces, for a human, the money-adjacent states the automatic paths deliberately leave to a decision.
// It READS only (never writes, never calls Stripe) and returns order ids + counts — no customer data:
//   • paidWithLiveHold      — PAID orders (created > 1 h ago) whose points are still only RESERVED: the webhook
//                             consumption did not complete (it answers 500 and Stripe redelivers; a row here that
//                             persists means the redeliveries stopped). The sweep NEVER releases these.
//   • uncoveredDiscounts    — open StripePaymentException rows `loyalty_points_uncovered` (lib/loyalty-uncovered):
//                             a discount granted whose points could not be debited.
//   • reconcileManualOrders — ghost orders: money captured on an expired order, awaiting the admin decision.
//   • openPaymentExceptions — every other open/retrying R99 exception (B2B paid-but-not-applied).
// Each id list is capped (LIST_CAP). Counts are exact, except paidWithLiveHold when `capped` (lower bound).

type Db = Pick<PrismaClient, 'loyaltyTransaction' | 'order' | 'stripePaymentException'>

export const PAID_HOLD_GRACE_MS = 60 * 60 * 1000
const LIST_CAP = 50
/** live holds read for the paid-with-live-hold check; beyond it the count is a LOWER bound (`capped: true`). */
const LIVE_HOLD_READ_CAP = 5000

export interface ReconcileReport {
  paidWithLiveHold:      { count: number; orderIds: string[]; capped: boolean }
  uncoveredDiscounts:    { count: number; orderIds: string[] }
  reconcileManualOrders: { count: number; orderIds: string[] }
  openPaymentExceptions: { count: number; eventIds: string[] }
}

export async function buildLoyaltyReconcileReport(db: Db, now: Date = new Date()): Promise<ReconcileReport> {
  const grace = new Date(now.getTime() - PAID_HOLD_GRACE_MS)

  // Live holds joined to their order in two bounded reads (no relation is declared between the two models).
  const liveHolds = await db.loyaltyTransaction.findMany({
    where:  { type: REDEEM_HOLD_TYPE, orderId: { not: null } },
    select:  { orderId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take:    LIVE_HOLD_READ_CAP + 1,
  })
  const holdsCapped = liveHolds.length > LIVE_HOLD_READ_CAP
  if (holdsCapped) liveHolds.length = LIVE_HOLD_READ_CAP
  const holdOrderIds = liveHolds.map(h => h.orderId).filter((id): id is string => !!id)
  const paidHeld = holdOrderIds.length > 0
    ? await db.order.findMany({
        where:   { id: { in: holdOrderIds }, paymentStatus: 'paid', createdAt: { lt: grace } },
        select:  { id: true },
        orderBy: { createdAt: 'asc' },
      })
    : []

  const uncoveredWhere = { reason: LOYALTY_UNCOVERED_REASON, state: { in: ['open', 'retrying'] } }
  const [uncoveredCount, uncovered] = await Promise.all([
    db.stripePaymentException.count({ where: uncoveredWhere }),
    db.stripePaymentException.findMany({ where: uncoveredWhere, select: { targetId: true }, orderBy: { firstSeenAt: 'asc' }, take: LIST_CAP }),
  ])

  const ghostWhere = { paymentStatus: 'reconcile_manual' }
  const [ghostCount, ghosts] = await Promise.all([
    db.order.count({ where: ghostWhere }),
    db.order.findMany({ where: ghostWhere, select: { id: true }, orderBy: { createdAt: 'asc' }, take: LIST_CAP }),
  ])

  const otherWhere = { reason: { not: LOYALTY_UNCOVERED_REASON }, state: { in: ['open', 'retrying'] } }
  const [otherCount, others] = await Promise.all([
    db.stripePaymentException.count({ where: otherWhere }),
    db.stripePaymentException.findMany({ where: otherWhere, select: { eventId: true }, orderBy: { firstSeenAt: 'asc' }, take: LIST_CAP }),
  ])

  return {
    paidWithLiveHold:      { count: paidHeld.length, orderIds: paidHeld.slice(0, LIST_CAP).map(o => o.id), capped: holdsCapped },
    uncoveredDiscounts:    { count: uncoveredCount, orderIds: uncovered.map(u => u.targetId).filter((id): id is string => !!id) },
    reconcileManualOrders: { count: ghostCount, orderIds: ghosts.map(g => g.id) },
    openPaymentExceptions: { count: otherCount, eventIds: others.map(o => o.eventId) },
  }
}
