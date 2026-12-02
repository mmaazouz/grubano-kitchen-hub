/**
 * R111 — OLD (rolled-back-to) code, reproduced for the opt-in rollback proof. TEST-ONLY, never imported by the app.
 *
 * SOURCE COMMIT : cd44232e (the commit currently served by staging)
 *  1. app/api/webhooks/stripe/route.ts  lines 574-607  (loyalty redeem DEBIT inside handleOrderPaid)
 *     sha256 of the extracted original text = 87b8cf824e88d27e9ab5f924f3a9f9c7ebca7f5b595d250c42db838bc47b5bfd
 *     (`git show cd44232e:app/api/webhooks/stripe/route.ts | sed -n 574,607p | sha256sum`)
 *  2. app/[locale]/orders/page.tsx      lines 72-87   (lazy expiry awaiting_payment > 24 h -> expired)
 *     sha256 of the extracted original text = afe844818aa356605b6a7e7316c5e33c50657b40d4c5ae46b1906b17dc36355f
 *     (`git show cd44232e:"app/[locale]/orders/page.tsx" | sed -n 72,87p | sha256sum`)
 * The two blocks below are those lines VERBATIM (only wrapped in a function so they can be called; the only
 * added code is the function signature and the `order` / `restaurantId` bindings that the original had in scope).
 * oldHandleOrderPaid() additionally condenses the guards of lines 440-573 of the same handler (paid-replay noop,
 * expired -> ghost branch with GHOST_ORDER_AUTO_REFUND_ENABLED OFF, paid update, reveal) — NOT verbatim, labelled.
 */
import type { PrismaClient } from '@prisma/client'

type PI = { id: string }

/** Lines 574-607 of cd44232e route.ts, verbatim. Worst case entry point: no paid-replay guard in front of it. */
export async function oldRedeemDebitBlock(prisma: PrismaClient, order: { id: string }): Promise<void> {
    // ── Loyalty redemption DEBIT (chantier fidélité L1, D6) ─────────────────────
    // Points are debited ONLY at the confirmed payment (here) — never on the
    // browser return — so an abandoned checkout loses no points. Idempotent (one
    // 'redeem' LoyaltyTransaction per order). The balance decrement + the ledger
    // row are in the SAME DB transaction. Best-effort + column/table-tolerant: a
    // failure never fails the webhook (the money is already 'paid' above).
    try {
      const lo = await prisma.order.findUnique({
        where:  { id: order.id },
        select: { pointsRedeemed: true, consumerId: true },
      })
      if (lo && lo.pointsRedeemed > 0) {
        const already = await prisma.loyaltyTransaction.findFirst({
          where: { orderId: order.id, type: 'redeem' }, select: { id: true },
        })
        if (!already) {
          const operator = await prisma.operator.findUnique({ where: { id: lo.consumerId }, select: { email: true } })
          const lc = operator?.email
            ? await prisma.loyaltyCustomer.findUnique({ where: { email: operator.email }, select: { id: true } })
            : null
          if (lc) {
            await prisma.$transaction([
              prisma.loyaltyCustomer.update({ where: { id: lc.id }, data: { pointsBalance: { decrement: lo.pointsRedeemed } } }),
              prisma.loyaltyTransaction.create({ data: { customerId: lc.id, orderId: order.id, type: 'redeem', points: -lo.pointsRedeemed } }),
            ])
          } else {
            console.warn(`[stripe webhook] loyalty redeem: no LoyaltyCustomer for order ${order.id} — points NOT debited`)
          }
        }
      }
    } catch (e) {
      console.error('[LOYALTY MISS] redeem debit failed (table/columns missing? order stays paid):',
        order.id, e instanceof Error ? e.message : e)
    }
}

/** Lines 72-87 of cd44232e app/[locale]/orders/page.tsx, verbatim (lazy expiry of one restaurant's orders). */
export async function oldLazyExpiry(prisma: PrismaClient, restaurantId: string): Promise<void> {
  // Ghost-orders fix — lazy expiry (zero cron, waitlist pattern): a card order
  // stuck in 'awaiting_payment' for > 24 h is an abandoned checkout → marked
  // 'expired' in passing since this read renders the resto screen anyway.
  // Best-effort: a hiccup here never blocks the page.
  try {
    await prisma.order.updateMany({
      where: {
        restaurantId,
        status:    'awaiting_payment',
        createdAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      data: { status: 'expired' },
    })
  } catch (err) {
    console.error('[orders page] lazy expiry failed (page proceeds):', err)
  }
}

/**
 * CONDENSED (not verbatim) model of cd44232e handleOrderPaid, lines 440-573, flags OFF, correct PI, full amount:
 *  - paid replay            -> heal reveal + noop (returns BEFORE the debit block)
 *  - status 'expired'       -> ghost branch: reconcile_manual, no debit
 *  - otherwise              -> paymentStatus 'paid', reveal, then the verbatim debit block
 */
export async function oldHandleOrderPaid(prisma: PrismaClient, orderId: string, pi: PI = { id: 'pi_r111_' + orderId }): Promise<string> {
  const order = await prisma.order.findUnique({
    where:  { id: orderId },
    select: { id: true, status: true, total: true, paymentStatus: true, stripePaymentIntentId: true },
  })
  if (!order) return 'order_not_found'
  if (order.paymentStatus === 'paid') {
    await prisma.order.updateMany({ where: { id: order.id, status: 'awaiting_payment' }, data: { status: 'received' } })
    return 'noop_paid_replay'
  }
  if (order.status === 'expired') {
    await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'reconcile_manual', stripePaymentIntentId: pi.id } })
    return 'expired_needs_reconciliation'
  }
  await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'paid', stripePaymentIntentId: pi.id } })
  await prisma.order.updateMany({ where: { id: order.id, status: 'awaiting_payment' }, data: { status: 'received' } })
  await oldRedeemDebitBlock(prisma, order)
  return 'paid'
}

