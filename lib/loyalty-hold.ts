import { Prisma, type PrismaClient } from '@prisma/client'

// ── R101 — atomic loyalty-points RESERVATION ("hold") for a card order ─────────────────────────────────
//
// THE PROBLEM. A discounted card order used to be created WITHOUT touching the balance; the points were
// debited at payment_intent.succeeded (unconditional decrement). So several unpaid orders could reserve the
// SAME points, a late/ghost payment never debited, and the refund of such an order restored points that were
// never spent.
//
// THE MODEL. ONE ledger row per order, keyed `redeem:<orderId>` — the same key through its whole life, only
// its `type` moves, and every move is a compare-and-set on that row (`updateMany WHERE type = <from>`), so
// each transition happens EXACTLY ONCE whatever the interleaving:
//
//     (none) ──reserve──▶ redeem_hold ──consume──▶ redeem                 (payment confirmed)
//                              └──────release──▶ redeem_hold_released     (expiry / cancel; points returned)
//     redeem_hold_released ──re-consume──▶ + a NEW `redeem` row           (money captured after the release)
//
//  • reserve  : guarded decrement (`WHERE pointsBalance >= n`) + hold row + the order's credit columns in ONE
//               interactive transaction — they commit together or not at all. The balance can never go
//               below what is available.
//  • consume  : flips the hold to `redeem`. The balance was already decremented at reservation, so nothing
//               else is written. A hold already released (ghost payment) or a LEGACY order created before
//               R101 (no hold row) is re-consumed with a guarded decrement; an insufficient balance writes
//               nothing and is reported (MONEY REVIEW) — a balance is never driven negative.
//  • release  : flips the hold to `redeem_hold_released` and returns the points, in one transaction. It can
//               never run after a consume (the row is no longer `redeem_hold`), and a consume can never
//               flip a released row.
//  • sweep    : returns the holds of orders that can no longer be paid (expired / cancelled, or still
//               awaiting payment past the SAME 24 h as the lazy expiry).
//
// This module moves POINTS only. It never touches an amount, a rate or a cap: the credit itself is still
// resolved by lib/loyalty.resolveLoyaltyCredit, unchanged.

type Db = PrismaClient
type Tx = Prisma.TransactionClient

export const REDEEM_HOLD_TYPE = 'redeem_hold'
export const REDEEM_HOLD_RELEASED_TYPE = 'redeem_hold_released'
export const REDEEM_TYPE = 'redeem'

/** The single idempotency key of an order's redemption, shared by hold / consume / release. */
export const redeemKey = (orderId: string): string => `redeem:${orderId}`

/**
 * How long a card order may sit in 'awaiting_payment' before it is considered abandoned. SHARED by the lazy
 * expiry of the restaurant orders page and by the hold sweep, so the two can never disagree.
 */
export const AWAITING_PAYMENT_EXPIRY_MS = 24 * 60 * 60 * 1000

/** The instant before which an 'awaiting_payment' order is abandoned. */
export const awaitingPaymentCutoff = (now: Date = new Date()): Date =>
  new Date(now.getTime() - AWAITING_PAYMENT_EXPIRY_MS)

/** Thrown (and rolled back) when the balance cannot cover the reservation: the caller applies NO credit. */
export class HoldRefused extends Error {
  constructor(message = 'insufficient loyalty points for the reservation') {
    super(message)
    this.name = 'HoldRefused'
  }
}

const isP2002 = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 'P2002'

// ── Transaction runner ─────────────────────────────────────────────────────────────────────────────────
// MariaDB >= 11.6 enables innodb_snapshot_isolation under REPEATABLE READ: a concurrent interactive
// transaction that touches a row changed since its snapshot fails with error 1020 (Prisma P2034). Every
// interactive transaction here therefore runs READ COMMITTED, so the guarded updateMany
// (WHERE pointsBalance >= n / WHERE type = 'redeem_hold') re-evaluates against the LATEST committed row —
// exactly the compare-and-set semantics the model needs. Residual transient conflicts (1020 / 1213 deadlock /
// P2034) are retried a bounded number of times; nothing else is ever retried.
export const TX_MAX_ATTEMPTS = 10

/** Jittered exponential backoff: 10 ms x 2^(attempt-1), capped at 200 ms, plus 0-20 ms of jitter. */
export const txBackoffMs = (attempt: number): number =>
  Math.min(200, 10 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 21)

export function isTransientWriteConflict(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown; meta?: unknown } | null
  if (!err || typeof err !== 'object') return false
  if (err.code === 'P2034') return true
  let text = typeof err.message === 'string' ? err.message : ''
  try { text += ' ' + JSON.stringify(err.meta ?? '') } catch { /* unserialisable meta: ignore */ }
  return /\b(1020|1213)\b/.test(text) || /deadlock/i.test(text)
}

async function runTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    } catch (e) {
      if (attempt >= TX_MAX_ATTEMPTS || !isTransientWriteConflict(e)) throw e
      await new Promise((r) => setTimeout(r, txBackoffMs(attempt)))
    }
  }
}

// ── 1. reserve ────────────────────────────────────────────────────────────────────────────────────────
export async function reservePointsForOrder(
  db: Db,
  args: {
    customerId: string
    orderId: string
    points: number
    /** The order's credit columns (total, pointsRedeemed, loyaltyCreditCents), written in the same transaction. */
    data: Prisma.OrderUpdateInput | Prisma.OrderUncheckedUpdateInput
  },
): Promise<void> {
  const points = Math.floor(args.points)
  if (!Number.isFinite(points) || points <= 0) throw new HoldRefused('nothing to reserve')
  await runTx(db, async (tx) => {
    // (a) THE GUARD: never exceeds the balance. Two concurrent orders on a balance that covers one: exactly
    //     one UPDATE matches the row condition; the other counts 0 and the whole transaction is refused.
    const dec = await tx.loyaltyCustomer.updateMany({
      where: { id: args.customerId, pointsBalance: { gte: points } },
      data:  { pointsBalance: { decrement: points } },
    })
    if (dec.count !== 1) throw new HoldRefused()
    // (b) the hold row: the order's one key.
    await tx.loyaltyTransaction.create({
      data: {
        customerId: args.customerId, orderId: args.orderId,
        type: REDEEM_HOLD_TYPE, points: -points, sourceEventId: redeemKey(args.orderId),
      },
    })
    // (c) the credit itself, so credit + hold + decrement are ONE commit.
    await tx.order.update({ where: { id: args.orderId }, data: args.data })
  })
}

// ── 2. consume ────────────────────────────────────────────────────────────────────────────────────────
export type ConsumeOutcome = 'consumed' | 'reconsumed' | 'already' | 'insufficient' | 'none'

/**
 * Called once the payment is CONFIRMED (amount + currency checked, paymentStatus 'paid' written) — and in the
 * ghost branch where the money was captured on an expired order. Idempotent: every replay answers 'already'.
 */
export async function consumeHeldPoints(db: Db, args: { orderId: string }): Promise<ConsumeOutcome> {
  const { orderId } = args
  const key = redeemKey(orderId)

  // (a) The normal path: the hold becomes the consumption. Exactly once, by compare-and-set on the row.
  // One-statement READ COMMITTED transaction so the flip gets the same isolation + bounded retry as the others
  // (10 concurrent confirmations of one order otherwise hit P2034 under snapshot isolation).
  const flipped = await runTx(db, (tx) => tx.loyaltyTransaction.updateMany({
    where: { orderId, type: REDEEM_HOLD_TYPE, sourceEventId: key },
    data:  { type: REDEEM_TYPE },
  }))
  if (flipped.count === 1) return 'consumed'

  // (b) Already consumed (replayed webhook, or a legacy `redeem` row with a NULL key): no write.
  const done = await db.loyaltyTransaction.findFirst({ where: { orderId, type: REDEEM_TYPE }, select: { id: true } })
  if (done) return 'already'

  // (c) No live hold: either it was RELEASED (payment landed after expiry) or the order is LEGACY (created
  //     before R101: discounted, points never debited, no hold row). Re-consume with a guarded decrement.
  const order = await db.order.findUnique({ where: { id: orderId }, select: { pointsRedeemed: true, consumerId: true } })
  const n = Math.max(0, Math.floor(order?.pointsRedeemed ?? 0))
  if (!order || n <= 0) return 'none'

  const released = await db.loyaltyTransaction.findFirst({
    where: { orderId, type: REDEEM_HOLD_RELEASED_TYPE, sourceEventId: key }, select: { customerId: true },
  })
  let customerId: string | null = released?.customerId ?? null
  if (!customerId) {
    const operator = await db.operator.findUnique({ where: { id: order.consumerId }, select: { email: true } })
    const lc = operator?.email
      ? await db.loyaltyCustomer.findUnique({ where: { email: operator.email }, select: { id: true } })
      : null
    customerId = lc?.id ?? null
  }
  if (!customerId) {
    console.warn(`[loyalty-hold] consume: no LoyaltyCustomer for order ${orderId} — points NOT debited`)
    return 'none'
  }
  const cid = customerId

  try {
    const outcome = await runTx(db, async (tx) => {
      const dec = await tx.loyaltyCustomer.updateMany({
        where: { id: cid, pointsBalance: { gte: n } },
        data:  { pointsBalance: { decrement: n } },
      })
      if (dec.count !== 1) return 'insufficient' as const
      await tx.loyaltyTransaction.create({
        data: { customerId: cid, orderId, type: REDEEM_TYPE, points: -n, sourceEventId: key },
      })
      return 'reconsumed' as const
    })
    if (outcome === 'insufficient') {
      console.error(`[stripe webhook] MONEY REVIEW: order ${orderId} was paid with ${n} loyalty points but the balance no longer covers them — points NOT debited (never negative), decision required`)
    }
    return outcome
  } catch (e) {
    if (isP2002(e)) return 'already' // a concurrent consume took the key
    console.error(`[LOYALTY MISS] re-consume of ${n} points failed for order ${orderId} (customer ${cid}) — points NOT debited, reconcile manually:`,
      e instanceof Error ? e.message : e)
    throw e
  }
}

// ── 3. release ────────────────────────────────────────────────────────────────────────────────────────
export type ReleaseOutcome = 'released' | 'not_held'

/** Returns an unpaid order's points. Exactly once; never after a consume. */
export async function releaseHeldPoints(db: Db, args: { orderId: string }): Promise<ReleaseOutcome> {
  const { orderId } = args
  const key = redeemKey(orderId)
  return runTx<ReleaseOutcome>(db, async (tx) => {
    const flipped = await tx.loyaltyTransaction.updateMany({
      where: { orderId, type: REDEEM_HOLD_TYPE, sourceEventId: key },
      data:  { type: REDEEM_HOLD_RELEASED_TYPE },
    })
    if (flipped.count !== 1) return 'not_held'
    const row = await tx.loyaltyTransaction.findFirst({
      where: { orderId, type: REDEEM_HOLD_RELEASED_TYPE, sourceEventId: key }, select: { customerId: true, points: true },
    })
    // The flip and the give-back are the same commit: a missing row here rolls the flip back too.
    if (!row) throw new Error(`[loyalty-hold] released hold row of ${orderId} unreadable`)
    const give = await tx.loyaltyCustomer.updateMany({
      where: { id: row.customerId },
      data:  { pointsBalance: { increment: Math.abs(Math.floor(row.points)) } },
    })
    if (give.count !== 1) {
      // The customer row is gone: nothing to give back. The hold stays flipped to released (otherwise this
      // would throw forever on every sweep) and the anomaly is logged ONCE, naming the order.
      console.error(`[LOYALTY MISS] release of order ${orderId}: customer ${row.customerId} not found — hold released, nothing to give back`)
    }
    return 'released'
  })
}

// ── 4. sweep ──────────────────────────────────────────────────────────────────────────────────────────
/**
 * `{ customerId }` — one customer's holds (checkout). `{ all: true }` — every live hold, whatever the tenant:
 * a release returns no data, so nothing leaks, and a global scope cannot be starved by other tenants' holds
 * (a restaurant-scoped read of a shared table could). Exported so a future cron can call it.
 * `{ restaurantId }` is kept for compatibility: it scans the SAME global keyset window (so it cannot be starved)
 * but only ACTS on that restaurant's orders.
 */
export type SweepScope = { customerId: string } | { all: true } | { restaurantId: string }

const SWEEP_BATCH = 200
/** Upper bound of live-hold rows scanned per call: a sweep is best-effort and must stay cheap. */
export const SWEEP_MAX_SCAN = 1000

/** paymentStatus values that mean "money moved / is being settled": such an order is NEVER expired. */
export const SETTLED_PAYMENT_STATES = ['paid', 'refunded', 'reconcile_manual'] as const

/**
 * Prisma where-fragment for "this order is not settled". The OR-null branch is MANDATORY: in SQL `NULL NOT IN (...)`
 * is never true, so a bare `notIn` would silently exclude every order whose paymentStatus is NULL.
 * Shared by the sweep and by the restaurant orders page lazy expiry.
 */
export const NOT_SETTLED_PAYMENT_WHERE: Prisma.OrderWhereInput = {
  OR: [{ paymentStatus: null }, { paymentStatus: { notIn: [...SETTLED_PAYMENT_STATES] } }],
}

/** Money settled and the points consumed (or about to be): the hold is never touched. */
const isPaid = (paymentStatus: string | null | undefined): boolean => paymentStatus === 'paid'
/** Settled WITHOUT a normal payment (ghost reconcile / refund): its hold may only go if nothing was consumed. */
const isSettledOffline = (paymentStatus: string | null | undefined): boolean =>
  paymentStatus === 'refunded' || paymentStatus === 'reconcile_manual'

/**
 * Releases the holds of orders that can no longer be paid. Best-effort by contract: callers wrap it. Each
 * release is its own CAS, so a double sweep, or two concurrent ones, return the points exactly once.
 * It is driven by the LIVE holds (type 'redeem_hold') read oldest first through a KEYSET cursor on
 * (createdAt, id) — never `skip`: a release removes a row from the set being scanned, which would shift an
 * offset and skip the next row. At most SWEEP_MAX_SCAN rows are scanned per call.
 *   • order row GONE                                      → release
 *   • order 'paid'                                        → left alone
 *   • order 'refunded' / 'reconcile_manual'               → release, unless a `redeem` row exists (consumed)
 *   • order 'expired' / 'cancelled'                       → release
 *   • 'awaiting_payment' older than the shared 24 h       → CAS to 'expired' (never overwrites a paid or
 *                                                           settling order), then release
 *   • anything else (received / …)                        → left alone
 */
/** Keyset position of the sweep: the last live-hold row scanned, ordered by (createdAt, id). */
export type SweepCursor = { createdAt: Date; id: string }

export interface SweepResult {
  released:   number
  expired:    number
  /** live-hold rows read by this call (<= maxScan) */
  scanned:    number
  /** R102 — where to resume when this call stopped on its bound; null when it reached the end of the live holds. */
  nextCursor: SweepCursor | null
}

export async function sweepStaleHolds(
  db: Db,
  scope: SweepScope,
  now: Date = new Date(),
  // R102 — the dedicated cron chains bounded calls: `startAfter` resumes after a previous call's `nextCursor`,
  // `maxScan` lowers the per-call bound (never above SWEEP_MAX_SCAN). Omitted ⇒ the R101 behaviour, unchanged.
  // `deadline` (epoch ms): no NEW batch is read once it has passed (the current batch of <= 200 finishes).
  opts: { startAfter?: SweepCursor | null; maxScan?: number; deadline?: number } = {},
): Promise<SweepResult> {
  const cutoff = awaitingPaymentCutoff(now)
  const onlyRestaurant = 'restaurantId' in scope ? scope.restaurantId : null
  const maxScan = Math.max(1, Math.min(SWEEP_MAX_SCAN, Math.floor(opts.maxScan ?? SWEEP_MAX_SCAN)))
  let released = 0
  let expired = 0
  let scanned = 0
  let cursor: SweepCursor | null = opts.startAfter ?? null
  let exhausted = false

  const releaseOne = async (orderId: string): Promise<void> => {
    try {
      if ((await releaseHeldPoints(db, { orderId })) === 'released') released++
    } catch (e) {
      console.error('[loyalty-hold] sweep release failed for order', orderId, e instanceof Error ? e.message : e)
    }
  }

  while (scanned < maxScan && !(opts.deadline !== undefined && Date.now() > opts.deadline)) {
    const holds: Array<{ id: string; orderId: string | null; createdAt: Date }> = await db.loyaltyTransaction.findMany({
      where: {
        type: REDEEM_HOLD_TYPE,
        ...('customerId' in scope ? { customerId: scope.customerId } : {}),
        ...(cursor
          ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] }
          : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select:  { id: true, orderId: true, createdAt: true },
      take:    Math.min(SWEEP_BATCH, maxScan - scanned),
    })
    if (holds.length === 0) { exhausted = true; break }
    scanned += holds.length
    const last = holds[holds.length - 1]
    cursor = { createdAt: last.createdAt, id: last.id }

    const orderIds = holds.map((h) => h.orderId).filter((id): id is string => !!id)
    const orders = orderIds.length > 0
      ? await db.order.findMany({
          where:  { id: { in: orderIds }, ...(onlyRestaurant ? { restaurantId: onlyRestaurant } : {}) },
          select: { id: true, status: true, createdAt: true, paymentStatus: true },
        })
      : []
    const byId = new Map(orders.map((o) => [o.id, o]))

    for (const orderId of orderIds) {
      const o = byId.get(orderId)
      try {
        if (!o) { if (!onlyRestaurant) await releaseOne(orderId); continue } // order row gone (a tenant-scoped call cannot tell it from another tenant's)
        if (isPaid(o.paymentStatus)) continue
        if (isSettledOffline(o.paymentStatus)) {
          const consumed = await db.loyaltyTransaction.findFirst({ where: { orderId, type: REDEEM_TYPE }, select: { id: true } })
          if (!consumed) await releaseOne(orderId)
          continue
        }
        if (o.status === 'awaiting_payment' && o.createdAt < cutoff) {
          const cas = await db.order.updateMany({
            where: { id: o.id, status: 'awaiting_payment', createdAt: { lt: cutoff }, ...NOT_SETTLED_PAYMENT_WHERE },
            data:  { status: 'expired' },
          })
          if (cas.count !== 1) continue // paid / moved meanwhile: leave it
          expired++
        } else if (o.status !== 'expired' && o.status !== 'cancelled') {
          continue
        }
        await releaseOne(orderId)
      } catch (e) {
        console.error('[loyalty-hold] sweep failed for order', orderId, e instanceof Error ? e.message : e)
      }
    }
    if (holds.length < Math.min(SWEEP_BATCH, maxScan - (scanned - holds.length))) { exhausted = true; break }
  }
  // Not exhausted but nothing read yet (deadline already passed): resume from the very start, never report "done".
  return { released, expired, scanned, nextCursor: exhausted ? null : (cursor ?? { createdAt: new Date(0), id: '' }) }
}

// ── 5. refund base ────────────────────────────────────────────────────────────────────────────────────
/** Points of an order that were REALLY consumed: the magnitude of its `redeem` rows. */
export function consumedRedeemPoints(rows: Array<{ points: number }>): number {
  let total = 0
  for (const r of rows) total += Math.abs(Math.floor(Number(r.points) || 0))
  return total
}
