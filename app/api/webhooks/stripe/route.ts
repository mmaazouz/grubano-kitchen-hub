import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { getStripe, mapAccountStatus, retrieveChargeFacts, type DepositStatus } from '@/lib/stripe'
import { releaseHold } from '@/lib/deposit'
import { recordLedgerEntry, type LedgerEntryInput } from '@/lib/ledger'
import { reconcileLoyaltyOnRefund } from '@/lib/loyalty-refund-apply'
import { consumeHeldPoints, releaseHeldPoints, type ConsumeOutcome } from '@/lib/loyalty-hold'
import { replayLoyaltyProrata } from '@/lib/loyalty-prorata'
import { resolveLoyaltyUncovered, traceLoyaltyUncovered } from '@/lib/loyalty-uncovered'
import { isChargebacksEnabled, handleDisputeEvent, recordDisputeObservation } from '@/lib/dispute'
import { isGhostOrderAutoRefundEnabled, isRefundsEnabled, executeRefund, computeRefundSplit, finalizeRefundRowFromStripe, markRefundRowFailed } from '@/lib/refund'
import { assertChargeNotDisputed } from '@/lib/refund-dispute-guard'
import { preflightRefundFunding } from '@/lib/refund-preflight'
import { isReleasedRow } from '@/lib/refund-void-state'
import { recomputeRoyaltyRefundedCents } from '@/lib/royalty-refunded'
import { reconcileClaimForRefund, markClaimsForRevertedRefundRow } from '@/lib/claims'
import { matchFeeRefunds, predictFeeRefund, refundLedgerLine } from '@/lib/refund-fee-truth'
import { clawbackCourierTip } from '@/lib/courier-accrual'
import { sendAdminGhostOrderAlert, sendAdminStalePiAlert, sendAdminMoneyReviewAlert } from '@/lib/admin-alerts'

// ── POST /api/webhooks/stripe ─────────────────────────────────────────────────
// Stripe pushes PaymentIntent lifecycle events here so payment state is synced
// RELIABLY in the DB. Two distinct flows share this endpoint, told apart by the
// PaymentIntent metadata:
//
//   • RESERVATION EMPREINTE (manual-capture hold) — metadata.reservationId, NO
//     ticketId. Maps amount_capturable_updated→authorized, canceled→released,
//     succeeded→captured. (Removes the root cause of the "Mourad" bug where
//     depositStatus stayed 'none' after the card was confirmed.)
//   • BILL PAYMENT (automatic-capture real charge, Brique 2) — metadata.ticketId.
//     On succeeded → mark the TableTicket paid AND auto-release the linked
//     reservation's empreinte (Mohammed's rule: never charge the meal AND keep
//     the guarantee held).
//
// PREMIUM-TABLE CYCLE (étape 2): the empreinte now stays ACTIVE from arrival
// until the bill is paid — PATCH status='arrived' no longer releases it. The
// release below (bill paid → releaseHold) is therefore the SOLE normal release
// moment. On an unpaid walk-out the operator settles the hold explicitly at
// POST /api/tickets/[id]/close (capture or release).
//
// SECURITY: a webhook MUST be public (Stripe calls it with no session). Trust comes
// from VERIFYING THE SIGNATURE, not from auth. /api/* is excluded from the
// middleware matcher, so this route is public by default. Node runtime + RAW body
// are REQUIRED for signature verification (never JSON-parse before constructEvent).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Terminal deposit states: once a hold is settled (captured, or released with
// nothing charged), a late/duplicated event must NEVER regress it to 'authorized'.
const TERMINAL = new Set<DepositStatus>(['captured', 'released'])

// Empreinte (manual-capture) PaymentIntent events → coarse depositStatus.
const EVENT_TO_STATUS: Record<string, DepositStatus> = {
  'payment_intent.amount_capturable_updated': 'authorized', // card authorised (hold is live)
  'payment_intent.canceled':                  'released',    // hold cancelled — nothing charged
  'payment_intent.succeeded':                 'captured',    // captured (no-show penalty taken)
}

export async function POST(req: Request) {
  // 1) RAW body + signature header — both mandatory for constructEvent. Read the
  //    untouched text; do NOT req.json() first or the signature won't match.
  const rawBody   = await req.text()
  const signature = req.headers.get('stripe-signature')
  if (!signature) {
    return NextResponse.json({ error: 'Missing stripe-signature' }, { status: 400 })
  }

  // Two signing secrets may be in play: the original endpoint ("Your account" —
  // PI events) and the Connect endpoint ("Connected accounts" — account.updated),
  // each with its OWN whsec in the Stripe dashboard. Verification tries each
  // configured secret; one match is enough (A1).
  const secrets = [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_CONNECT_WEBHOOK_SECRET]
    .filter((s): s is string => !!s)
  if (secrets.length === 0) {
    console.error('[stripe webhook] STRIPE_WEBHOOK_SECRET missing')
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 })
  }

  // 2) Verify the signature — proves the call really came from Stripe. Tampered /
  //    forged payloads match no secret → 400 (rejected).
  let event: Stripe.Event | null = null
  for (const secret of secrets) {
    try {
      event = getStripe().webhooks.constructEvent(rawBody, signature, secret)
      break
    } catch {
      // try the next configured secret
    }
  }
  if (!event) {
    console.error('[stripe webhook] signature verification failed (no configured secret matched)')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  // 3-pre) CONNECT branch — account.updated carries a Stripe Account (not a PI):
  //        sync the establishment's onboarding status (rail financier A1).
  if (event.type === 'account.updated') {
    return handleAccountUpdated(event.data.object as Stripe.Account)
  }

  // 3-refund) REFUND branch (rail A5) — charge.refunded carries a Charge. One
  //        compensating NEGATIVE ledger line per refund (append-only: nothing
  //        is ever modified). Chosen over refund.updated because: (a) it fires
  //        exactly when money actually went back; (b) the Charge payload carries
  //        the full context the line needs (PI id, application fee, transfer
  //        data, metadata) in one object; (c) iterating the charge's refunds
  //        list + per-refund unique keys makes every event self-healing for any
  //        previously missed refund — refund.updated only fires on UPDATES (an
  //        immediately-succeeded card refund may never emit one) and its Refund
  //        payload lacks the charge context.
  if (event.type === 'charge.refunded') {
    return handleChargeRefunded(event.data.object as Stripe.Charge)
  }

  // 3-refund-status) PHASE 2 (REFUND-FINANCIAL-CONTRACT §8 / §16 B1) — refund.updated /
  //        refund.failed carry a Refund: the STATUS ORACLE. charge.refunded fires at refund
  //        CREATION and never re-fires, so a refund that is `pending` at creation and
  //        succeeds later is reconciled HERE (full charge.refunded reconciliation re-run,
  //        idempotent by construction), and a refund that FAILS is made truthful (Refund
  //        row 'failed', cursor released, MONEY REVIEW). charge.refund.updated is the
  //        deprecated alias — accepted for safety.
  if (event.type === 'refund.updated' || event.type === 'refund.failed' || event.type === 'charge.refund.updated') {
    return handleRefundStatusEvent(event.data.object as Stripe.Refund)
  }

  // 3-dispute) CHARGEBACK / DISPUTE branch (rail P4.5-B, Agent 51) — charge.dispute.*
  //        carries a Dispute (not a PI). GATED by CHARGEBACKS_ENABLED: OFF → the event
  //        is ACKNOWLEDGED without any processing — byte-identical IN BEHAVIOUR to today,
  //        where a dispute event already falls through to the EVENT_TO_STATUS lookup and
  //        returns {received:true, ignored}. This branch is ADDITIVE: it matches ONLY
  //        charge.dispute.* (which no existing handler touches), so EVERY other event
  //        takes the exact same path as before. ON → record the dispute lifecycle and,
  //        on a LOST dispute, UNWIND the sale (reverse the resto's net + clawback the
  //        franchise royalty, NO refund_application_fee — see lib/dispute).
  if (event.type.startsWith('charge.dispute.')) {
    /* T-107 (founder arbitration) — THE FLAG STOPS THE UNWIND, NOT THE RECORD. With CHARGEBACKS_ENABLED
       closed this branch used to answer `{gated:true}` and do NOTHING: no Dispute row, no alert. Stripe had
       already pulled the funds from the platform balance, the restaurant was still invoiced for the order,
       and nothing in our books knew. Same principle as a `refund.updated → succeeded` delivery: a flag must
       prevent INITIATING a financial operation, never prevent recording an external reality that has already
       happened. `recordDisputeObservation` makes NO Stripe call of any kind — everything it writes comes from
       the signed event and from our own database — so this path cannot move money even in principle. */
    if (!isChargebacksEnabled()) {
      try {
        const recorded = await recordDisputeObservation(event)
        if (recorded.retryable) {
          // The record itself failed. Stripe redelivers; the fact is worth more than a tidy 200.
          return NextResponse.json({ received: false, ...recorded }, { status: 503 })
        }
        return NextResponse.json({ received: true, ...recorded, gated: true })
      } catch (err) {
        console.error('[stripe webhook] dispute RECORD-ONLY failed:', err instanceof Error ? err.message : err)
        return NextResponse.json({ error: 'Dispute record failed — retry' }, { status: 503 })
      }
    }
    try {
      const result = await handleDisputeEvent(event)
      /* T-106 — NO MISLEADING 200. A `retryable` outcome means money moved (or may have) at Stripe while our
         internal state is NOT finalized: no coherent ledger line, `splitReversed` still false. Answering 200
         would tell Stripe everything is settled and it would never ask again — the exact shape that let a
         restaurant be debited with nothing in our books. 503 asks for the redelivery that completes it, and
         the redelivery ADOPTS the existing reversals rather than making new ones. */
      if (result.retryable) {
        console.error(`[stripe webhook] dispute ${event.id} NOT finalized (${result.reason}) — answering 503 so Stripe redelivers`)
        return NextResponse.json({ received: false, ...result }, { status: 503 })
      }
      return NextResponse.json({ received: true, ...result })
    } catch (err) {
      console.error('[stripe webhook] dispute handler error:', err instanceof Error ? err.message : err)
      return NextResponse.json({ error: 'Handler error' }, { status: 500 })
    }
  }

  const pi = event.data.object as Stripe.PaymentIntent

  // 3-ledger) LEDGER (rail A3) — every succeeded PI is money that ACTUALLY moved:
  //     write the immutable line FIRST, before ANY application logic, so the
  //     ledger records the fact even when downstream treats it as partial /
  //     stale / unknown. Best-effort traced: a ledger failure NEVER blocks the
  //     payment processing below (the webhook still answers 200).
  if (event.type === 'payment_intent.succeeded') {
    await recordSucceededPaymentLedger(pi)
  }

  // 3a) BILL PAYMENT branch — a succeeded PI carrying a ticketId is a real bill
  //     charge (NOT an empreinte). Checked FIRST so it never falls into the
  //     deposit mapping below (a bill PI may also carry reservationId).
  if (event.type === 'payment_intent.succeeded' && pi.metadata?.ticketId) {
    return handleTicketPaid(pi)
  }

  // 3a-bis) CHECKOUT ORDER branch (C1) — a succeeded PI carrying an orderId is a
  //     pickup/delivery order charge: confirm the order paid (at-cent guard).
  if (event.type === 'payment_intent.succeeded' && pi.metadata?.orderId) {
    return handleOrderPaid(pi)
  }

  // 3b) EMPREINTE branch — only the three deposit-lifecycle events are actioned;
  //     anything else is acknowledged with 200 so Stripe stops retrying.
  const target = EVENT_TO_STATUS[event.type]
  if (!target) {
    return NextResponse.json({ received: true, ignored: event.type })
  }

  // ── M6-03 / M1-01 — CROSS-TALK GUARD ─────────────────────────────────────────
  // Un PI d'ADDITION (tickets/pay) porte AUSSI metadata.reservationId quand le
  // ticket est lié à une résa — et /pay l'ANNULE en cancel+recreate. Sans ce
  // filtre, son payment_intent.canceled tombait ici et basculait depositStatus
  // en 'released' alors que le VRAI hold restait requires_capture : état menteur
  // + toutes les libérations légitimes sautées ensuite (gardes !=='released').
  // Un PI d'addition/commande ne pilote JAMAIS le cycle empreinte.
  // R101 — NO points release from here, on purpose. (1) payment_intent.payment_failed is NON-terminal in Stripe
  // (the same PI can be retried and succeed), so it must never give the points back. (2) payment_intent.canceled
  // of an order PI is NOT a safe "order abandoned" signal either: /api/orders/[id]/pay cancels the order's CURRENT
  // PI (cancelIntent(existing.id)) when it recreates one on a retry, and the order row only points to the new PI
  // afterwards — a release here could return the points of an order that is about to be paid. The hold is returned
  // by the expiry sweep (lib/loyalty-hold.sweepStaleHolds); a payment landing afterwards is re-consumed.
  if (pi.metadata?.ticketId || pi.metadata?.orderId) {
    return NextResponse.json({ received: true, ignored: 'bill_or_order_pi' })
  }

  const reservationId = pi.metadata?.reservationId || null

  try {
    // Find the reservation by the reliable metadata id (set at hold creation by
    // /api/reservations/[id]/deposit), falling back to the stored PaymentIntent id.
    const reservation = reservationId
      ? await prisma.reservation.findUnique({
          where:  { id: reservationId },
          select: { id: true, depositStatus: true, stripePaymentIntentId: true },
        })
      : await prisma.reservation.findFirst({
          where:  { stripePaymentIntentId: pi.id },
          select: { id: true, depositStatus: true, stripePaymentIntentId: true },
        })

    // Out-of-scope PaymentIntent (no matching reservation) → 200 + log. NEVER
    // fail the webhook for a PI we don't own.
    if (!reservation) {
      console.warn(`[stripe webhook] ${event.type} for ${pi.id} — no matching reservation (reservationId=${reservationId ?? 'none'})`)
      return NextResponse.json({ received: true, matched: false })
    }

    // ── Garde stale-PI (symétrique aux branches ticket/order) ────────────────
    // Un PI d'empreinte ORPHELIN (prédécesseur d'un cancel+recreate) ne doit pas
    // écraser l'état du hold COURANT de la réservation.
    if (reservation.stripePaymentIntentId && reservation.stripePaymentIntentId !== pi.id) {
      console.warn(`[stripe webhook] ${event.type}: stale deposit PI ${pi.id} for reservation ${reservation.id} (current ${reservation.stripePaymentIntentId}) — skipped`)
      return NextResponse.json({ received: true, skipped: 'stale_deposit_pi' })
    }

    const current = reservation.depositStatus as DepositStatus

    // Idempotence + ordering guards (replayed / late events).
    if (current === target) {
      return NextResponse.json({ received: true, status: current, noop: true })
    }
    if (target === 'authorized' && TERMINAL.has(current)) {
      return NextResponse.json({ received: true, status: current, skipped: 'already_settled' })
    }
    if (TERMINAL.has(target) && TERMINAL.has(current)) {
      console.warn(`[stripe webhook] ${event.type}: refusing ${current}→${target} on reservation ${reservation.id}`)
      return NextResponse.json({ received: true, status: current, skipped: 'terminal_conflict' })
    }

    // Apply. 'captured' also sets depositPaid (a real charge happened). Backfill
    // stripePaymentIntentId if the row never stored it.
    const data: Prisma.ReservationUpdateInput = { depositStatus: target }
    if (target === 'captured')              data.depositPaid = true
    if (!reservation.stripePaymentIntentId) data.stripePaymentIntentId = pi.id

    await prisma.reservation.update({ where: { id: reservation.id }, data })

    return NextResponse.json({ received: true, status: target })
  } catch (err) {
    console.error('[stripe webhook] handler error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Handler error' }, { status: 500 })
  }
}

// ── Bill paid → mark ticket paid + auto-release the reservation empreinte ──────
async function handleTicketPaid(pi: Stripe.PaymentIntent) {
  const ticketId = pi.metadata?.ticketId
  if (!ticketId) return NextResponse.json({ received: true }) // defensive (checked by caller)

  try {
    const ticket = await prisma.tableTicket.findUnique({
      where:  { id: ticketId },
      select: {
        id: true, status: true, reservationId: true,
        subtotal: true, amountPaid: true, stripePaymentIntentId: true,
      },
    })
    if (!ticket) {
      console.warn(`[stripe webhook] bill paid for ${pi.id} — ticket ${ticketId} not found`)
      return NextResponse.json({ received: true, matched: false })
    }

    // 1) Account the payment — AT-CENT GUARD (money safety net). The bill is a
    //    live document: a PI can succeed for LESS than the current subtotal (it
    //    was created before more lines landed). NEVER mark such a ticket fully
    //    paid in silence: record what was really collected, keep the ticket OPEN
    //    (the remainder stays due and /pay charges it), and log loudly. The
    //    empreinte release + reservation completion below are reserved for FULL
    //    payment. All maths in integer cents.
    if (ticket.status !== 'paid') {
      // Anti-replay / stale-PI guard: only the CURRENT PI (the one /pay last
      // persisted) is accounted. A replayed success from an older, superseded PI
      // must not double-count — surface it for manual review instead.
      if (ticket.stripePaymentIntentId && ticket.stripePaymentIntentId !== pi.id) {
        console.error(`[stripe webhook] MONEY REVIEW: succeeded PI ${pi.id} is not ticket ${ticket.id}'s current PI (${ticket.stripePaymentIntentId}) — NOT accounted`)
        // M2-03/M6-01 — argent réel capturé sur un PI périmé : alerte admin
        // idempotente (best-effort) au lieu d'un simple console.error.
        await sendAdminStalePiAlert({ kind: 'ticket', entityId: ticket.id, paymentIntentId: pi.id, currentPiId: ticket.stripePaymentIntentId, amountCents: pi.amount_received ?? pi.amount ?? 0 })
        return NextResponse.json({ received: true, accounted: false, reason: 'stale_pi' })
      }

      const receivedCents = pi.amount_received ?? pi.amount ?? 0
      const subtotalCents = Math.round(ticket.subtotal * 100)
      // G1: the bill TOTAL the customer owes = food subtotal + the dine-in service
      // that was CHARGED. The charged service is the immutable amount /pay stamped
      // on the PI (dinein_service_cents) — NOT a re-read of the rate (which may
      // have changed) — so the at-cent guard compares collected against the TRUE
      // bill total. Absent metadata (flag off / no service / pre-G1 PIs) → 0 →
      // billTotalCents === subtotalCents → byte-identical to pre-G1.
      const serviceCents   = Number(pi.metadata?.dinein_service_cents ?? 0) || 0
      const billTotalCents = subtotalCents + Math.max(0, serviceCents)
      /* T-102 (PRE-L11 hardening, found by the adversarial review). A REDELIVERY OF THE SAME EVENT USED TO
         DOUBLE-COUNT THE CASH. Stripe delivers at least once, and a dashboard resend is a click; the old
         expression was `stored + receivedCents`, unconditionally. On a bill of 2000 c paid 1000 c: delivery
         one stored amountPaid=10.00 and stamped this PI; delivery two then passed the stale-PI guard
         (because the PI now MATCHES) and computed 1000 + 1000 = 2000 — the bill was marked SETTLED on half
         the money, the table freed and the customer's empreinte released. Reachable with every product flag
         closed, because the dine-in money-IN rail is deliberately live.
         `amount_received` is the PaymentIntent's OWN cumulative figure, so when this event's PI is already
         the recorded one, the collected total FOR THAT PI is `receivedCents` — never `stored + received`.
         `Math.max` preserves what a PREVIOUS, superseded PI had contributed: PI_A 500 then PI_B 1500 gives
         2000, and a redelivery of PI_B still gives max(2000, 1500) = 2000.
         If `amount_received` ever GREW between deliveries (an incremental authorization this rail does not
         perform), the max would under-count — which keeps the ticket OPEN and the remainder collectable.
         That is the safe direction: under-collecting is recoverable, declaring a bill paid is not. */
      const samePi         = ticket.stripePaymentIntentId === pi.id
      const priorCents     = Math.round((ticket.amountPaid ?? 0) * 100)
      const totalCents     = samePi ? Math.max(priorCents, receivedCents) : priorCents + receivedCents
      if (samePi && priorCents >= receivedCents && priorCents > 0) {
        console.warn(`[stripe webhook] ticket ${ticket.id}: REDELIVERY of PI ${pi.id} — ${receivedCents}c already accounted, not counted twice (stored ${priorCents}c)`)
      }

      if (totalCents < billTotalCents) {
        // PARTIAL PAYMENT — the safety net fires. Ticket stays OPEN with the
        // collected amount recorded; /pay now computes the remainder from
        // (subtotal + service) − amountPaid, so the rest stays collectable.
        await prisma.tableTicket.update({
          where: { id: ticket.id },
          data:  { amountPaid: totalCents / 100, stripePaymentIntentId: pi.id },
        })
        console.error(`[stripe webhook] MONEY PARTIAL: ticket ${ticket.id} collected ${totalCents}c of ${billTotalCents}c — kept OPEN, ${billTotalCents - totalCents}c still due (PI ${pi.id})`)
        return NextResponse.json({
          received: true, ticket: 'partial',
          collected: totalCents, due: billTotalCents - totalCents,
        })
      }

      if (totalCents > billTotalCents) {
        // Over-collection (e.g. a line was cancelled after the PI synced) — the
        // bill IS settled; surface the excess for a manual gesture/refund.
        console.warn(`[stripe webhook] MONEY OVERPAID: ticket ${ticket.id} collected ${totalCents}c for ${billTotalCents}c (PI ${pi.id})`)
      }

      await prisma.tableTicket.update({
        where: { id: ticket.id },
        data:  {
          status:                'paid',
          paidAt:                new Date(),
          amountPaid:            totalCents / 100,
          stripePaymentIntentId: pi.id,
        },
      })
    }

    // 2) CRITICAL (Mohammed): paying the bill AUTO-releases the reservation's
    //    guarantee empreinte. The empreinte PI (manual capture) is
    //    reservation.stripePaymentIntentId — DISTINCT from this bill PI (pi.id).
    //    releaseHold reads the live empreinte PI and cancels it (nothing charged).
    //    Idempotent: skip when already released/captured (don't regress).
    let depositReleased: string | null = null
    if (ticket.reservationId) {
      const reservation = await prisma.reservation.findUnique({
        where:  { id: ticket.reservationId },
        select: { id: true, depositStatus: true, stripePaymentIntentId: true },
      })
      if (
        reservation?.stripePaymentIntentId &&
        reservation.depositStatus !== 'released' &&
        reservation.depositStatus !== 'captured'
      ) {
        const settle = await releaseHold(reservation.stripePaymentIntentId)
        if (settle.ok) {
          await prisma.reservation.update({
            where: { id: reservation.id },
            data:  { depositStatus: settle.depositStatus ?? 'released' },
          })
          depositReleased = settle.depositStatus ?? 'released'
        } else {
          // e.g. already captured (shouldn't happen if they paid) — log, never fail.
          console.warn(`[stripe webhook] ticket ${ticket.id}: empreinte release skipped (${settle.status}: ${settle.error})`)
        }
      }
    }

    // 3) Terminal reservation transition (fix "session collée"): once the bill is
    //    paid the table session is OVER, so move the reservation arrived→completed
    //    — otherwise it stays 'arrived' forever and keeps resurfacing as the
    //    consumer's "current session" (GET /api/eat/my-session). updateMany with a
    //    status:'arrived' guard is atomic + idempotent: it NEVER overwrites
    //    noshow/cancelled/confirmed, and a replayed event matches 0 rows.
    //    Best-effort: a failure here must never fail the webhook.
    if (ticket.reservationId) {
      try {
        await prisma.reservation.updateMany({
          where: { id: ticket.reservationId, status: 'arrived' },
          data:  { status: 'completed' },
        })
      } catch (e) {
        console.error('[stripe webhook] reservation complete failed', e instanceof Error ? e.message : e)
      }
    }

    return NextResponse.json({ received: true, ticket: 'paid', depositReleased })
  } catch (err) {
    console.error('[stripe webhook] bill paid handler error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Handler error' }, { status: 500 })
  }
}

// R101 — consumption of an order's loyalty points (see lib/loyalty-hold). A hold only ever exists next to
// Order.pointsRedeemed > 0, so an order without points costs no query.
//  • strict (main paid path + paid replay): a failure is LOGGED and RETHROWN so the handler answers 500 and Stripe
//    redelivers — paymentStatus is already 'paid', so the redelivery goes through heal-on-replay, which re-runs this
//    idempotent consumption. Swallowing it would leave the customer with points spent but never recorded as such.
//  • non-strict (ghost branch): logged only; the reconcile / refund handling must still run.
// After a consumption that actually happened, the DB-known refund reconciliation is replayed: a refund that landed
// BEFORE the consumption could not restore points that were not yet consumed (the spent base is bounded by the
// consumed rows). It reads Refund rows + ledger lines only (no Stripe call), is idempotent (cumulative target) and
// best-effort.
// R102 — 'insufficient' / 'none' on an order that HAS points means the discount was granted but its points could
// not be debited (late payment after the 24 h release, points spent elsewhere meanwhile; or no LoyaltyCustomer).
// That is never silent any more: a DURABLE StripePaymentException row (lib/loyalty-uncovered) is written, one per
// order, idempotent. strict: if the row cannot be written the call throws → 500 → Stripe redelivers (the replay
// re-runs the idempotent consumption and the record). non-strict (ghost branch): logged, the reconcile continues —
// the order is routed to 'reconcile_manual' / refunded right after, which is itself a durable reconciliation state.
async function consumeOrderPoints(
  orderId: string,
  pointsRedeemed: number | null | undefined,
  opts: { strict: boolean; pi: Stripe.PaymentIntent; loyaltyCreditCents?: number | null },
): Promise<ConsumeOutcome | null> {
  if (!(typeof pointsRedeemed === 'number' && pointsRedeemed > 0)) return null
  let outcome: ConsumeOutcome
  try {
    outcome = await consumeHeldPoints(prisma, { orderId })
    if (outcome === 'consumed' || outcome === 'reconsumed') {
      try {
        await replayLoyaltyProrata(prisma, orderId, { via: 'redeem_consumed' })
      } catch (e) {
        console.error('[LOYALTY MISS] refund reconciliation after consumption failed:', orderId, e instanceof Error ? e.message : e)
      }
    }
    if (outcome === 'consumed' || outcome === 'reconsumed') await resolveLoyaltyUncovered(orderId)
  } catch (e) {
    console.error('[LOYALTY MISS] redeem consumption failed (table/columns missing?):', orderId, e instanceof Error ? e.message : e)
    if (opts.strict) throw e
    return null
  }
  if (outcome === 'insufficient' || outcome === 'none') {
    const durable = await traceLoyaltyUncovered({
      orderId,
      paymentIntentId:    opts.pi.id ?? null,
      capturedCents:      opts.pi.amount_received ?? opts.pi.amount ?? null,
      currency:           opts.pi.currency ?? null,
      loyaltyCreditCents: opts.loyaltyCreditCents ?? null,
      outcome,
    })
    if (!durable) {
      console.error(`[LOYALTY MISS] uncovered discount of order ${orderId} NOT durably recorded${opts.strict ? ' — 500 so Stripe redelivers' : ''}`)
      if (opts.strict) throw new Error(`loyalty uncovered record not persisted for order ${orderId}`)
    }
  }
  return outcome
}

// ── Checkout order paid (C1) — confirm the order, at-cent guard ────────────────
// A pickup/delivery order's amount is FIXED at creation (not a live document), so
// a mismatch is near-impossible — the guard is the money safety net all the same:
// an under-collection NEVER silently confirms the order. The ledger line (with
// channel) was already written by the ledger-first writer above; here we only
// flip the order's payment state. The kitchen state machine (status) is untouched.
async function handleOrderPaid(pi: Stripe.PaymentIntent) {
  const orderId = pi.metadata?.orderId
  if (!orderId) return NextResponse.json({ received: true }) // defensive (checked by caller)

  try {
    const order = await prisma.order.findUnique({
      where:  { id: orderId },
      select: { id: true, status: true, total: true, paymentStatus: true, stripePaymentIntentId: true, pointsRedeemed: true, loyaltyCreditCents: true },
    })
    if (!order) {
      console.warn(`[stripe webhook] order paid for ${pi.id} — order ${orderId} not found`)
      return NextResponse.json({ received: true, matched: false })
    }
    if (order.paymentStatus === 'paid') {
      // M2-04 — HEAL-ON-REPLAY : un crash entre paymentStatus='paid' et le
      // reveal laissait la commande payée mais JAMAIS révélée (awaiting_payment,
      // invisible du resto) — le retry Stripe prenait cette sortie noop AVANT le
      // reveal. On rejoue l'updateMany de reveal (idempotent par construction :
      // 0 ligne touchée sur une commande déjà révélée) avant de répondre noop.
      const healed = await prisma.order.updateMany({
        where: { id: order.id, status: 'awaiting_payment' },
        data:  { status: 'received' },
      })
      if (healed.count > 0) console.warn(`[stripe webhook] heal-on-replay: order ${order.id} revealed on retry (was paid+awaiting_payment)`)
      // R101 — heal-on-replay for the points too: a crash between paymentStatus='paid' and the consumption left the
      // hold un-flipped. consumeHeldPoints is idempotent (CAS on the hold row), so replaying it is always safe.
      await consumeOrderPoints(order.id, order.pointsRedeemed, { strict: true, pi, loyaltyCreditCents: order.loyaltyCreditCents })
      return NextResponse.json({ received: true, noop: true, ...(healed.count > 0 ? { healed: true } : {}) }) // replay — idempotent
    }

    // Anti-replay / stale-PI guard: only the CURRENT PI confirms the order.
    if (order.stripePaymentIntentId && order.stripePaymentIntentId !== pi.id) {
      console.error(`[stripe webhook] MONEY REVIEW: succeeded PI ${pi.id} is not order ${order.id}'s current PI (${order.stripePaymentIntentId}) — NOT confirmed`)
      // M2-03/M6-01 — argent réel capturé sur un PI périmé : alerte admin
      // idempotente (best-effort) — le client a pu payer DEUX fois.
      await sendAdminStalePiAlert({ kind: 'order', entityId: order.id, paymentIntentId: pi.id, currentPiId: order.stripePaymentIntentId, amountCents: pi.amount_received ?? pi.amount ?? 0 })
      return NextResponse.json({ received: true, accounted: false, reason: 'stale_pi' })
    }

    // ── WP-MONEY-01 — ghost-order expiry race ──────────────────────────────────
    // A card order lazily expired (>24h) BEFORE its payment_intent.succeeded landed.
    // The money WAS captured; the immutable 'payment' ledger line is already written
    // (ledger-first, above). We must NOT silently mark it paid-and-dead. Mark the
    // order EXPLICITLY via a paymentStatus SENTINEL — NO migration (paymentStatus is a
    // free String; a future admin reconciliation queue [WP-ADMIN-RECON] filters on it):
    //   'reconcile_manual' = captured, awaiting a manual admin decision;
    //   'refunded'         = auto-refunded via the royalty-aware engine.
    // The kitchen status STAYS 'expired' (never revealed to the resto).
    // P0-04 (vague 1) : l'auto-refund est gouverné par GHOST_ORDER_AUTO_REFUND_ENABLED
    // (défaut OFF, SÉPARÉ de REFUNDS_ENABLED qui ne gouverne plus que l'outil admin) —
    // « aucune automatisation à impact financier sans validation humaine ». OFF → the
    // money stays captured but flagged for manual reconciliation (NEVER a silent
    // money-out); the admin then decides via /api/admin/refunds/run.
    if (order.status === 'expired') {
      // (1) Idempotence — a replayed webhook after we already reconciled is a no-op.
      if (order.paymentStatus === 'refunded' || order.paymentStatus === 'reconcile_manual') {
        return NextResponse.json({ received: true, noop: true, order: order.paymentStatus })
      }
      const capturedCents = pi.amount_received ?? pi.amount ?? 0
      // R101 — the money WAS captured on a discounted order whose hold the expiry already returned: consume the
      // points ONCE (guarded re-consume) BEFORE the reconcile/refund handling, so a later refund restores exactly
      // what was consumed. Only a full eur capture counts as a payment of the discounted price.
      let ghostConsumed: ConsumeOutcome | null = null
      if (pi.currency === 'eur' && capturedCents >= Math.round(order.total * 100)) {
        ghostConsumed = await consumeOrderPoints(order.id, order.pointsRedeemed, { strict: false, pi, loyaltyCreditCents: order.loyaltyCreditCents })
      }
      // A settled ghost order must never keep a LIVE hold: when the points were NOT consumed (partial / non-EUR capture,
      // or the consumption failed) give the hold back BEFORE the order is marked reconcile_manual / refunded.
      // Best-effort; releaseHeldPoints is a no-op ('not_held') when there is no live hold.
      if (order.pointsRedeemed > 0 && ghostConsumed !== 'consumed' && ghostConsumed !== 'reconsumed' && ghostConsumed !== 'already') {
        try {
          await releaseHeldPoints(prisma, { orderId: order.id })
        } catch (e) {
          console.error('[LOYALTY MISS] ghost order hold release failed:', order.id, e instanceof Error ? e.message : e)
        }
      }
      // T-48 (batch 2): the ghost-order auto-refund used to reach executeRefund on its OWN
      // standing flag alone — a permanent, never-expiring authorization to move money that
      // completely bypassed the refund window and its expiring lease. An automatic refund must
      // never be able to pay out while the refund rail is closed, so it now requires BOTH its
      // own flag AND a currently-valid refund authorization. Fail-closed: with no live lease
      // the money simply stays captured and the order goes to the manual reconciliation queue,
      // which is exactly what happens today with the flag off.
      const refundsOn = isGhostOrderAutoRefundEnabled() && isRefundsEnabled()
      // Admin alert (both cases) — best-effort, idempotent (never blocks).
      try {
        await sendAdminGhostOrderAlert({ orderId: order.id, paymentIntentId: pi.id, amountCents: capturedCents, refundsOn })
      } catch (e) {
        console.error('[stripe webhook] ghost-order admin alert failed (non-fatal):', order.id, e instanceof Error ? e.message : e)
      }

      if (refundsOn) {
        // executeRefund requires paymentStatus 'paid' (the money truth — the charge
        // succeeded). Set it, then auto-refund via the royalty-aware engine.
        await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'paid', stripePaymentIntentId: pi.id } })
        // (2) Any throw / non-ok outcome → mark 'reconcile_manual' (manual queue).
        // NEVER leave an expired order at a final 'paid'.
        let refunded = false
        try {
          // PRE-MODE-B V1 — charge CONTESTÉE : on ne rembourse pas par-dessus le débit du litige.
          // Refus AVANT le moteur ⇒ la commande part en 'reconcile_manual' comme tout échec ici.
          // MODE B commit A — litige PUIS financement : les deux refus arrivent avant la première
          // écriture du moteur (une ligne 'pending' rejetée par Stripe est irrécupérable).
          const notDisputed = await assertChargeNotDisputed(pi.id)
          const funded = notDisputed.ok ? await preflightRefundFunding({ paymentIntentId: pi.id }) : null
          const blocked = !notDisputed.ok ? notDisputed : (funded && !funded.ok ? funded : null)
          const res = blocked
            ? { ok: false as const, error: blocked.error }
            : await executeRefund({ orderId: order.id, reason: 'ghost_order_expired' })
          refunded = res.ok
          if (!res.ok) {
            console.error(`[stripe webhook] MONEY REVIEW: ghost-order auto-refund not ok for ${order.id}: ${res.error}`)
          }
        } catch (e) {
          console.error('[stripe webhook] MONEY REVIEW: ghost-order auto-refund threw for', order.id, e instanceof Error ? e.message : e)
        }
        await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: refunded ? 'refunded' : 'reconcile_manual' } })
        return NextResponse.json({ received: true, order: 'expired_reconciled', refunded })
      }

      // AUTO-REFUND OFF (défaut — P0-04) → manual admin queue. Explicit marking
      // (NOT 'paid'); the money stays captured but flagged — NEVER a silent
      // money-out. Distinctly traced: gated marker + explicit log line.
      console.warn(`[stripe webhook] [P0-04] ghost-order ${order.id}: auto-refund gated OFF (GHOST_ORDER_AUTO_REFUND_ENABLED) → reconcile_manual (${capturedCents}c capturés, décision admin requise)`)
      await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'reconcile_manual', stripePaymentIntentId: pi.id } })
      return NextResponse.json({ received: true, order: 'expired_needs_reconciliation', autoRefund: 'gated' })
    }

    // R101 — the price actually charged must be in EUR: the order total is in euros, so a PI in another currency
    // can never be compared to it. Not confirmed, nothing consumed; the ledger line above already records the fact.
    if (pi.currency !== 'eur') {
      console.error(`[stripe webhook] MONEY REVIEW: order ${order.id} PI ${pi.id} charged in '${pi.currency}', not eur — NOT confirmed paid`)
      return NextResponse.json({ received: true, order: 'currency_mismatch', currency: pi.currency })
    }

    const receivedCents = pi.amount_received ?? pi.amount ?? 0
    const totalCents    = Math.round(order.total * 100)
    if (receivedCents < totalCents) {
      console.error(`[stripe webhook] MONEY PARTIAL: order ${order.id} collected ${receivedCents}c of ${totalCents}c — NOT confirmed paid (PI ${pi.id})`)
      return NextResponse.json({ received: true, order: 'partial', collected: receivedCents, due: totalCents - receivedCents })
    }
    if (receivedCents > totalCents) {
      console.warn(`[stripe webhook] MONEY OVERPAID: order ${order.id} collected ${receivedCents}c for ${totalCents}c (PI ${pi.id})`)
    }

    // R102 — the confirmation is a COMPARE-AND-SET on "not expired". The expiry (lazy page expiry or the hold sweep)
    // can CAS the order to 'expired' between the read above and this write; an unconditional update then produced a
    // PAID + EXPIRED order: money captured, never revealed to the restaurant (the reveal below only flips
    // 'awaiting_payment'), no reconcile_manual flag, no ghost alert — silently lost (found by the real-MariaDB race in
    // tests/r102-mariadb-webhook-e2e.test.ts). Now 0 rows => 500: Stripe redelivers, the redelivery reads the order as
    // expired and takes the ghost branch above (reconcile_manual + admin alert + guarded points re-consumption).
    const confirmed = await prisma.order.updateMany({
      where: { id: order.id, status: { not: 'expired' } },
      data:  { paymentStatus: 'paid', stripePaymentIntentId: pi.id },
    })
    // R102 review P2-1 — scope is 'expired' only, on purpose: a paid + 'cancelled' order is already surfaced by the
    // admin queue (lib/admin-reconciliation.listCancelledPaidOrders); 'expired' + 'paid' was listed too
    // (listGhostOrders) but WITHOUT the reconcile_manual flag, the ghost alert and the points re-consumption.
    if (confirmed.count !== 1) {
      // 0 rows: the order expired meanwhile (or, on some engines, a concurrent identical write reported no change —
      // the redelivery then takes heal-on-replay). Either way the redelivery converges.
      console.error(`[stripe webhook] MONEY REVIEW: order ${order.id} not confirmed by the conditional write for PI ${pi.id} (expired or changed concurrently) — 500 so Stripe redelivers`)
      return NextResponse.json({ error: 'order expired concurrently — retry' }, { status: 500 })
    }

    // Ghost-orders fix — THE server-side reveal: a card order is created as
    // 'awaiting_payment' (invisible to the resto); the webhook-confirmed payment
    // flips it to 'received' HERE, and that is the instant it appears in the
    // resto's Orders screen (never the customer's browser return). Guarded
    // updateMany = atomic + idempotent: replays match 0 rows, and a status the
    // kitchen already moved is never overwritten. Best-effort: a failure here
    // never fails the webhook (paymentStatus above is already the money truth).
    try {
      await prisma.order.updateMany({
        where: { id: order.id, status: 'awaiting_payment' },
        data:  { status: 'received' },
      })
    } catch (e) {
      console.error('[stripe webhook] order reveal failed', e instanceof Error ? e.message : e)
    }

    // ── Loyalty redemption CONSUMPTION (chantier fidélité L1 → R101) ────────────────
    // The points were RESERVED at order creation (a 'redeem_hold' row + guarded decrement, lib/loyalty-hold).
    // Only here — after the amount AND currency checks passed and paymentStatus='paid' was written — does the
    // hold become the consumption ('redeem'): a CAS on the one row keyed redeem:<orderId>, so exactly once and
    // nothing is decremented a second time. A hold already returned by the expiry (late payment) and a LEGACY
    // order (no hold row) are re-consumed with a guarded decrement; an insufficient balance is reported, never
    // driven negative. STRICT: a failure is rethrown → 500 → Stripe redelivers (the money is already 'paid' above, so the
    // redelivery goes through heal-on-replay, which re-runs this idempotent consumption).
    await consumeOrderPoints(order.id, order.pointsRedeemed, { strict: true, pi, loyaltyCreditCents: order.loyaltyCreditCents })

    return NextResponse.json({ received: true, order: 'paid' })
  } catch (err) {
    console.error('[stripe webhook] order paid handler error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Handler error' }, { status: 500 })
  }
}

// ── LEDGER (A3): one immutable line per succeeded PaymentIntent ────────────────
// type: metadata.ticketId → 'payment' (bill); else 'deposit_capture' (a captured
// empreinte — its manual-capture PI succeeds on capture). sourceEventId = THE
// PAYMENTINTENT ID: deterministic, so a replayed webhook event AND the backfill
// script land on the same @@unique([sourceEventId, type]) key → never two lines
// for one money movement. Golden equation per line: gross = applicationFee + net.
// Stripe's REAL processing fee comes from the charge's balance transaction
// (extra retrieve) — best-effort: unknown fee = null, never a failure.
async function recordSucceededPaymentLedger(pi: Stripe.PaymentIntent) {
  let payload: LedgerEntryInput | null = null
  try {
    const restaurantId = pi.metadata?.restaurantId
    if (!restaurantId) {
      console.error(`[LEDGER MISS] succeeded PI ${pi.id} carries no metadata.restaurantId — line NOT recorded (manual insert needed)`)
      return
    }

    const gross = pi.amount_received ?? pi.amount ?? 0
    const fee   = pi.application_fee_amount ?? 0
    const dest  = typeof pi.transfer_data?.destination === 'string'
      ? pi.transfer_data.destination
      : (pi.transfer_data?.destination as { id?: string } | null | undefined)?.id ?? null

    // Best-effort charge facts (real Stripe fee, charge + transfer ids).
    let chargeId: string | null = typeof pi.latest_charge === 'string' ? pi.latest_charge : null
    let stripeFeeCents: number | null = null
    let transferId: string | null = null
    try {
      const facts = await retrieveChargeFacts(pi.id)
      chargeId       = facts.chargeId ?? chargeId
      stripeFeeCents = facts.stripeFeeCents
      transferId     = facts.transferId
    } catch {
      // facts unknown — the line is still written with nulls
    }

    // C1: 'payment' covers bills (ticketId) AND checkout orders (orderId); a
    // succeeded PI with neither is a captured empreinte. The channel comes from
    // metadata.grubano_channel (set at PI creation since A2/C1); pre-channel PIs
    // get the honest derivation (bill→dinein, empreinte→reservation).
    const isPayment = !!(pi.metadata?.ticketId || pi.metadata?.orderId)
    const channel =
      pi.metadata?.grubano_channel ||
      (pi.metadata?.ticketId ? 'dinein' : !isPayment ? 'reservation' : null)

    payload = {
      type:                  isPayment ? 'payment' : 'deposit_capture',
      restaurantId,
      ticketId:              pi.metadata?.ticketId || null,
      reservationId:         pi.metadata?.reservationId || null,
      stripePaymentIntentId: pi.id,
      stripeChargeId:        chargeId,
      stripeTransferId:      transferId,
      grossAmount:           gross,
      applicationFeeAmount:  fee,
      stripeFeeAmount:       stripeFeeCents,
      netToRestaurant:       gross - fee,
      routed:                !!dest,
      destinationAccountId:  dest,
      currency:              pi.currency || 'eur',
      channel,
      sourceEventId:         pi.id,
    }

    const res = await recordLedgerEntry(payload)
    if (!res.ok) {
      console.error(`[LEDGER MISS] write failed for PI ${pi.id}: ${res.error} — payload: ${JSON.stringify(payload)}`)
    }
  } catch (err) {
    console.error(
      `[LEDGER MISS] unexpected error for PI ${pi.id}: ${err instanceof Error ? err.message : err}` +
      (payload ? ` — payload: ${JSON.stringify(payload)}` : ''),
    )
  }
}

// ── REFUNDS (A5): one compensating NEGATIVE ledger line per refund ─────────────
// gross = −refund.amount; applicationFee = −(commission actually taken back,
// read from Stripe's REAL fee refunds — created pro-rata by Stripe when the
// refund was made with refund_application_fee:true); net = gross − fee. The
// golden equation holds with negatives. sourceEventId = the refund id (re_…) →
// @@unique([sourceEventId,'refund']) makes replays silent, and iterating ALL of
// the charge's refunds self-heals previously missed events. stripeFeeAmount = 0
// (deliberate: Stripe does NOT return its processing fee on a refund — a zero
// fee MOVEMENT, affirmed, not an unknown). Failure → [LEDGER MISS] + 200.
async function handleChargeRefunded(charge: Stripe.Charge) {
  try {
    const piId         = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id ?? null
    let restaurantId   = charge.metadata?.restaurantId
    let orderIdMeta    = charge.metadata?.orderId || null
    // PHASE 2 (contract §17 R4-2): a Charge retrieved outside the charge.refunded event
    // may omit inherited metadata — fall back to the PaymentIntent's metadata before
    // giving up (the PI is what /pay stamps with restaurantId + orderId).
    if (!restaurantId && piId) {
      try {
        const pi = await getStripe().paymentIntents.retrieve(piId)
        restaurantId = pi.metadata?.restaurantId
        orderIdMeta  = orderIdMeta || pi.metadata?.orderId || null
      } catch {
        // fall through to the LEDGER MISS below
      }
    }
    if (!restaurantId) {
      console.error(`[LEDGER MISS] charge.refunded ${charge.id} carries no metadata.restaurantId — refund line(s) NOT recorded`)
      return NextResponse.json({ received: true, matched: false })
    }

    // The charge's refunds (chronological). The embedded list covers the 10 most
    // recent — beyond that, fetch the full list (test volumes never hit this).
    // F2 (final hardening): ALWAYS re-list with `transfer_reversal` expanded — the embedded
    // payload carries only ids, and the ledger must book the ACTUAL reversal amount.
    let refunds: Stripe.Refund[] = []
    let listFailed = false
    try {
      refunds = await getStripe().refunds
        .list({ payment_intent: piId ?? undefined, charge: piId ? undefined : charge.id, limit: 100, expand: ['data.transfer_reversal'] })
        .autoPagingToArray({ limit: 100 })
    } catch {
      listFailed = true
      refunds = charge.refunds?.data ? [...charge.refunds.data] : [] // keep whatever the payload carried
    }
    // PHASE 2 (contract §16 B3 / §17 R4-3): an EMPTY list after a failed re-list would be a
    // silent no-op (tip / loyalty / royalty never reconciled) → MONEY REVIEW + 5xx so Stripe
    // retries. A PARTIAL payload (has_more + list failure) proceeds fail-safe, logged.
    if (listFailed) {
      try {
        await sendAdminMoneyReviewAlert({
          kind:      'refund_reconciliation_incomplete',
          dedupeKey: `charge:${charge.id}:${charge.amount_refunded ?? 0}`,
          title:     'Liste des remboursements Stripe indisponible',
          facts:     { chargeId: charge.id, paymentIntent: piId, embedded: refunds.length, amountRefunded: charge.amount_refunded ?? 0, retried: refunds.length === 0 },
        })
      } catch { /* alert is best-effort */ }
      if (refunds.length === 0) {
        return NextResponse.json({ error: 'refund list unavailable — retry' }, { status: 503 })
      }
    }
    refunds.sort((a, b) => a.created - b.created)
    // Only money that actually went back. (charge.refunded fires at refund CREATION and
    // may carry a still-`pending` refund — contract §9.4 — so EVERY downstream decision
    // below is taken on the SUCCEEDED set, never on charge.amount_refunded / charge.refunded.)
    refunds = refunds.filter(r => r.status === 'succeeded')
    const succeededTotalCents = refunds.reduce((s, r) => s + r.amount, 0)

    // Stripe's REAL fee refunds (commission taken back). Attribution to refunds = ONE
    // shared rule (lib/refund-fee-truth, also used by the engine's eager line):
    // Stripe truth when unambiguous, else pro-rata prediction (logged).
    const appFeeId = typeof charge.application_fee === 'string'
      ? charge.application_fee
      : charge.application_fee?.id ?? null
    let feeRefunds: Array<{ amount: number; created: number }> = []
    if (appFeeId && refunds.length > 0) {
      try {
        const list = await getStripe().applicationFees.listRefunds(appFeeId, { limit: 100 })
        if (list.has_more) throw new Error('fee_refund_list_truncated')
        feeRefunds = list.data.map(fr => ({ amount: fr.amount, created: fr.created }))
      } catch (e) {
        // F2 (review #10): an UNKNOWN fee-refund list is not "Stripe refunded no fee" — booking 0
        // would freeze a guess. Fail closed: MONEY REVIEW + 503 so Stripe redelivers.
        try {
          await sendAdminMoneyReviewAlert({
            kind:      'refund_reconciliation_incomplete',
            dedupeKey: `charge:${charge.id}:fees:${succeededTotalCents}`,
            title:     'Liste des remboursements de commission Stripe indisponible',
            facts:     { chargeId: charge.id, applicationFee: appFeeId, succeededRefunds: refunds.length, reason: String(e instanceof Error ? e.message : e).slice(0, 120) },
          })
        } catch { /* alert is best-effort */ }
        return NextResponse.json({ error: 'fee refund list unavailable — retry' }, { status: 503 })
      }
    }
    const totalFee = charge.application_fee_amount ?? 0
    // F2 (final hardening): the ledger books ONLY Stripe's ACTUAL movements. A refund issued
    // without `refund_application_fee` has NO fee refund → 0 fee-back (never a prediction);
    // a refund issued without `reverse_transfer` reversed NOTHING from the restaurant → the
    // platform bore it all. Attribution rule = lib/refund-fee-truth (Σ == Stripe Σ always).
    // The prediction survives only as an EXPECTATION in the MONEY REVIEW log below.
    const feeMatch = matchFeeRefunds(
      refunds.map(r => ({ id: r.id, amount: r.amount, created: r.created })),
      feeRefunds, totalFee, charge.amount,
    )
    if (refunds.length > 0 && feeMatch.mode !== 'stripe') {
      const expected = refunds.map(r => `${r.id}:${predictFeeRefund(totalFee, charge.amount, r.amount)}`).join(',')
      const actual   = refunds.map(r => `${r.id}:${feeMatch.byRefundId.get(r.id) ?? 0}`).join(',')
      console.error(`[MONEY REVIEW] [fee_attribution_${feeMatch.mode}] charge ${charge.id}: fee refunds ${feeRefunds.length} vs succeeded refunds ${refunds.length} — ACTUAL booked {${actual}} · EXPECTED (proration, not booked) {${expected}}${feeMatch.residualCents ? ` · residual ${feeMatch.residualCents}c` : ''}`)
    }

    const dest = typeof charge.transfer_data?.destination === 'string'
      ? charge.transfer_data.destination
      : (charge.transfer_data?.destination as { id?: string } | null | undefined)?.id ?? null

    let recorded = 0
    // T-106 (second instance): lines that SHOULD exist and do not. A duplicate is not a miss.
    let ledgerMissed = 0
    for (let i = 0; i < refunds.length; i++) {
      const r = refunds[i]
      const feeBack = feeMatch.byRefundId.get(r.id) ?? 0
      // ACTUAL transfer reversal for THIS refund: the expanded object carries the amount;
      // an unexpanded id means a reversal exists (Stripe reverses proportionally = the
      // refund amount on a full-amount destination transfer); null = nothing reversed.
      const rev = r.transfer_reversal
      const reversalCents = rev == null ? 0 : (typeof rev === 'object' && typeof rev.amount === 'number' ? rev.amount : r.amount)
      if (typeof rev === 'string') {
        // Unexpanded id (payload fallback): the amount is INFERRED from Stripe's proportional
        // rule on a full-amount destination transfer (transfer_data[amount] is never used in
        // this codebase) — exact here, but visible as an inference (review #3).
        console.error(`[MONEY REVIEW] [reversal_unexpanded] charge ${charge.id} refund ${r.id}: transfer_reversal ${rev} not expanded — reversal inferred = refund amount ${r.amount}c`)
      }
      if (dest && rev == null) {
        console.error(`[MONEY REVIEW] [refund_without_reverse_transfer] charge ${charge.id} refund ${r.id}: ${r.amount}c refunded to the customer with NO transfer reversal — the platform bore it; restaurant give-back booked 0`)
      }
      const line = refundLedgerLine({ amountCents: r.amount, reversalCents, feeRefundCents: feeBack })

      const res = await recordLedgerEntry({
        type:                  'refund',
        restaurantId,
        ticketId:              charge.metadata?.ticketId || null,
        reservationId:         charge.metadata?.reservationId || null,
        stripePaymentIntentId: piId,
        stripeChargeId:        charge.id,
        grossAmount:           line.grossAmount,
        applicationFeeAmount:  line.applicationFeeAmount,
        stripeFeeAmount:       0, // Stripe keeps its processing fee on refunds — zero movement, affirmed
        netToRestaurant:       line.netToRestaurant, // −(reversal − feeRefund): gross = fee + net holds
        routed:                !!dest,
        destinationAccountId:  dest,
        currency:              r.currency || charge.currency || 'eur',
        // C1: the refund inherits the original payment's channel (charge metadata).
        channel:               charge.metadata?.grubano_channel ||
                               (charge.metadata?.ticketId ? 'dinein' :
                                charge.metadata?.orderId ? null : 'reservation'),
        sourceEventId:         r.id,                        // re_… — replay-proof
        createdAt:             new Date(r.created * 1000),  // the refund's real date
      })
      if (!res.ok) {
        console.error(`[LEDGER MISS] refund line failed for ${r.id}: ${res.error} — charge ${charge.id}, amount ${r.amount}, feeBack ${feeBack}`)
        /* T-106, SECOND INSTANCE — found by the final invariant review, on the REFUND side of the same
           defect class. A ledger line that failed to write was a logged shrug and the handler still answered
           200, so Stripe never redelivered: the customer's money was refunded and the books held nothing.
           Exactly what the founder's rule forbids — « une trace ledger cohérente AVANT qu'on considère
           l'événement comme correctement traité ». The miss is counted and the answer becomes 503; the
           redelivery re-attempts the line, which is idempotent on its `re_` (sourceEventId). */
        ledgerMissed++
      } else if (!res.duplicate) {
        recorded++
      }
    }

    // ── Loyalty RECONCILIATION on refund (Phase 1 — D1/D2/D3) ───────────────────
    // Reconciles the loyalty ledger to the CUMULATIVE refund state (the single
    // reconciliation point, whatever the refund's origin — admin rail or Dashboard):
    //   D1 earned points are CLAWED BACK proportionally to the refunded value;
    //   D2 spent points are RESTORED proportionally (no longer 100 % on a partial);
    //   D3 a clawback that would go below 0 floors the balance and spills the
    //      remainder into the customer's recovery offset (repaid by future earnings).
    // L6.1: the reconciliation CONVERGES to the cumulative target of the proven set — it does not apply a
    // per-refund delta any more, so this list's order is irrelevant and a redelivery writes nothing when the
    // target is already reached. POINTS ONLY, never cash.
    // Best-effort + tolerant: a loyalty hiccup never fails the webhook (money is done).
    try {
      const orderId = orderIdMeta
      if (orderId) {
        await reconcileLoyaltyOnRefund(prisma, {
          orderId,
          chargeAmountCents: charge.amount,
          refunds: refunds.map(r => ({ id: r.id, amountCents: r.amount, createdUnix: r.created })),
          // L6.1: this is the ONE caller whose set comes from Stripe's own list of the charge's refunds, so
          // it is the only one allowed to LOWER an applied effect. `!listFailed` and not `true`: on the
          // fallback path the embedded payload carries at most the 10 most recent, and an incomplete list
          // must not be able to hand a customer back points that were rightly clawed.
          // …and NOT on an empty succeeded set. `charge.refunded` fires at refund CREATION (§9.4), so a
          // successful list call can legitimately return zero SUCCEEDED refunds — which proves nothing and
          // must never be read as authority to reverse a clawback that is already applied.
          proofComplete: !listFailed && refunds.length > 0,
        })
      }
    } catch (e) {
      console.error('[LOYALTY MISS] refund reconciliation failed:', e instanceof Error ? e.message : e)
    }

    // ── FRANCHISE ROYALTY reconciliation (PHASE 2 — contract §5, D-B) ──────────────
    // The single reconciliation point for the royalty ACCOUNTING too: whatever the
    // refund's origin (engine rail OR an EXTERNAL Stripe Dashboard refund with no
    // Refund row), FranchiseRoyalty.refundedCents is raised to the cumulative target
    // royCum(Σ succeeded refunds) — monotone, cross-rail (refund rows + lost disputes),
    // capped at royaltyCents — so the settlement pays royaltyCents − refundedCents and
    // the royalty slice returned to the customer is NEVER paid to the franchisor too.
    // NO money moves here. A settled/settling royalty hit by an EXTERNAL refund (no
    // metadata.grubano_refund_row) is flagged for a HUMAN clawback (never automated).
    // Best-effort + tolerant: a royalty hiccup never fails the webhook.
    try {
      const orderId = orderIdMeta
      if (orderId) {
        const royalty = await prisma.franchiseRoyalty.findUnique({
          where:  { orderId },
          select: { royaltyCents: true, refundedCents: true, status: true },
        })
        if (royalty && royalty.royaltyCents > 0) {
          const target = computeRefundSplit({
            chargeTotalCents:     charge.amount,
            applicationFeeCents:  totalFee,
            royaltyChargedCents:  royalty.royaltyCents,
            alreadyRefundedCents: 0,
            refundAmountCents:    succeededTotalCents,
          }).cumulativeRoyaltyRefundedCents
          const cum = await recomputeRoyaltyRefundedCents({
            orderId,
            royaltyCents:          royalty.royaltyCents,
            existingRefundedCents: royalty.refundedCents,
            stripeTargetCents:     target,
          })
          if (cum !== royalty.refundedCents) {
            await prisma.franchiseRoyalty.update({ where: { orderId }, data: { refundedCents: cum } })
          }
          const externalIds = refunds.filter(r => !r.metadata?.grubano_refund_row).map(r => r.id)
          if (externalIds.length > 0 && target > 0 && (royalty.status === 'settled' || royalty.status === 'settling')) {
            await sendAdminMoneyReviewAlert({
              kind:      'external_refund_settled_royalty',
              dedupeKey: `order:${orderId}:${succeededTotalCents}`,
              title:     'Remboursement externe sur royalty franchise déjà réglée',
              facts:     { orderId, royaltyStatus: royalty.status, royaltyCents: royalty.royaltyCents, royaltyRefundedTargetCents: target, succeededRefundedCents: succeededTotalCents, externalRefundIds: externalIds.join(','), action: 'reprise humaine de la royalty auprès du franchiseur (transfer reversal) — aucune action automatique' },
            })
          }
        }
      }
    } catch (e) {
      console.error('[ROYALTY MISS] refund reconciliation failed:', e instanceof Error ? e.message : e)
    }

    // ── Courier TIP clawback on a TOTAL refund (P4.3 ÉTAPE 6) ──────────────────
    // When the WHOLE order is refunded, claw back the courier's TIP earning if it is
    // not yet paid (the COURSE stays acquired — decided). Only on a TOTAL refund —
    // PHASE 2 (§15 A2): total = Σ SUCCEEDED refunds ≥ charge.amount, never
    // charge.refunded / amount_refunded (a pending refund that later fails would have
    // cancelled the courier's tip for nothing). A partial refund leaves the tip (D-E).
    // Best-effort + tolerant + idempotent (no-op when nothing accrued / flags OFF) —
    // NEVER fails the webhook. Mirrors the loyalty re-credit block above.
    try {
      const orderId = orderIdMeta
      const isTotalRefund = succeededTotalCents >= charge.amount && charge.amount > 0
      if (orderId && isTotalRefund) {
        const claw = await clawbackCourierTip(orderId)
        if (claw.status === 'clawed') {
          console.warn(`[courier tip clawback] order ${orderId}: ${claw.count} tip earning(s) cancelled on total refund`)
        }
      }
    } catch (e) {
      console.error('[TIP CLAWBACK MISS] failed (refund unaffected):', e instanceof Error ? e.message : e)
    }

    /* T-106 (second instance) — NO MISLEADING 200 ON THE REFUND SIDE EITHER. The loyalty reconciliation and
       the tip clawback above are deliberately best-effort (money is already done and they are points, not
       cash), so they do NOT make the event retryable. A missing LEDGER line does: it is the record of real
       money, and a 200 would end Stripe's redeliveries with the books incomplete. */
    if (ledgerMissed > 0) {
      console.error(`[stripe webhook] charge.refunded ${charge.id}: ${ledgerMissed} refund ledger line(s) NOT written — answering 503 so Stripe redelivers`)
      try {
        await sendAdminMoneyReviewAlert({
          kind:      'refund_reconciliation_incomplete',
          dedupeKey: `refund_ledger_missed:${charge.id}`,
          title:     'Ligne de ledger de remboursement NON écrite — l’argent est parti, les livres ne le portent pas',
          facts: {
            chargeId: charge.id, restaurantId, missed: ledgerMissed, recorded,
            refunds: refunds.length,
            action: 'AUCUNE action Stripe : la redélivrance réécrit la ligne (idempotente sur le re_). Si le 503 persiste, la cause est côté base.',
          },
        })
      } catch { /* the console.error above is the primary channel */ }
      return NextResponse.json({ received: false, refunds: refunds.length, recorded, ledgerMissed }, { status: 503 })
    }
    return NextResponse.json({ received: true, refunds: refunds.length, recorded })
  } catch (err) {
    console.error('[stripe webhook] charge.refunded handler error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Handler error' }, { status: 500 })
  }
}

// ── PHASE 2 — refund.updated / refund.failed: the refund STATUS ORACLE ─────────────
// (REFUND-FINANCIAL-CONTRACT §8, §15 A3/A11, §16 B1, §17 R4-1/R4-4)
//   • succeeded → re-run the FULL charge.refunded reconciliation from the live charge
//     (ledger / loyalty / royalty / tip — every sink is idempotent: unique keys, monotone
//     target, guarded updateMany), THEN finalize our matching 'pending' Refund row if any
//     (same code path as RESUME-FIRST). A non-ok finalize answers 5xx so Stripe retries.
//   • failed / canceled → our matching row becomes 'failed' (cursor released, fail-closed
//     lock, MONEY REVIEW). An EXTERNAL failed refund (no row) is MONEY REVIEW only.
//   • anything else (pending, requires_action, null) → acknowledged, nothing to do.
// Row matching: metadata.grubano_refund_row first, stripeRefundId second.
// The Refund's `charge` may be a string, an object or null → the charge is derived from
// the PaymentIntent (expanded latest_charge), whose metadata the handlers rely on.
async function handleRefundStatusEvent(refund: Stripe.Refund) {
  try {
    const status = refund.status ?? 'pending'
    const piId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id ?? null

    const rowId = refund.metadata?.grubano_refund_row || null
    let row = rowId
      ? await prisma.refund.findUnique({ where: { id: rowId }, select: { id: true, status: true, orderId: true, stripeRefundId: true, idempotencyKey: true } })
      : null
    if (!row) {
      row = await prisma.refund.findFirst({ where: { stripeRefundId: refund.id }, select: { id: true, status: true, orderId: true, stripeRefundId: true, idempotencyKey: true } })
    }
    // Security review P2-c: a row named by Stripe metadata must belong to THIS event's
    // PaymentIntent — otherwise it is treated as unrelated (external) and never touched.
    if (row && piId) {
      const rowOrder = await prisma.order.findUnique({ where: { id: row.orderId }, select: { stripePaymentIntentId: true } })
      if (rowOrder?.stripePaymentIntentId && rowOrder.stripePaymentIntentId !== piId) {
        console.error(`[MONEY REVIEW] [refund_row_mismatch] refund ${refund.id} (pi ${piId}) names row ${row.id} of order ${row.orderId} (pi ${rowOrder.stripePaymentIntentId}) — row ignored`)
        row = null
      }
    }

    if (status === 'succeeded') {
      let charge: Stripe.Charge | null = null
      try {
        if (piId) {
          const pi = await getStripe().paymentIntents.retrieve(piId, { expand: ['latest_charge'] })
          charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null
        } else if (typeof refund.charge === 'string') {
          charge = await getStripe().charges.retrieve(refund.charge)
        } else if (refund.charge && typeof refund.charge === 'object') {
          charge = refund.charge
        }
      } catch (e) {
        console.error(`[stripe webhook] refund.updated ${refund.id}: charge retrieval failed —`, e instanceof Error ? e.message : e)
      }
      if (!charge) {
        return NextResponse.json({ error: 'charge unavailable — retry' }, { status: 503 })
      }
      // B1 — full reconciliation from the Stripe truth (idempotent by construction).
      const rec = await handleChargeRefunded(charge)
      if (rec.status >= 500) return rec

      // MODE B commit B — LE SEUL MODE CATASTROPHIQUE de la libération : une ligne déclarée
      // « jamais établie chez Stripe » pour laquelle un remboursement Stripe apparaît quand même.
      // La preuve exigeait une liste complète et l'identité exacte, donc cela ne devrait pas arriver ;
      // s'il arrive, il doit RÉVEILLER un humain. Alerte seule : on ne réécrit rien ici.
      if (row && isReleasedRow(row)) {
        try {
          await sendAdminMoneyReviewAlert({
            kind: 'refund_reconciliation_incomplete',
            dedupeKey: `voided_row_came_alive:${row.id}`,
            title: 'Ligne LIBÉRÉE « revenue à la vie » chez Stripe — revue humaine immédiate',
            facts: { rowId: row.id, orderId: row.orderId, stripeRefundId: refund.id, stripeStatus: refund.status ?? 'inconnu', amountCents: refund.amount ?? null },
          })
        } catch { /* l'alerte ne doit jamais casser le webhook */ }
      }

      let finalized: string | null = null
      if (row && row.status === 'pending') {
        // T-90: the completing path is exempt from the product flags by design, so its caller must NAME
        // itself. The signature was verified at route.ts:83 before this dispatch — that is what makes
        // this claim true, and it is the only place in the repository entitled to make it.
        const out = await finalizeRefundRowFromStripe(row.id, 'stripe_webhook_signed_event')
        if (!out.ok) {
          if (out.pending) {
            // Stripe says succeeded but our retrieve still saw pending — retry later.
            return NextResponse.json({ error: 'refund not yet finalizable — retry' }, { status: 503 })
          }
          if (out.status >= 500) return NextResponse.json({ error: out.error }, { status: 503 })
          // 4xx (already finalized / locked) is terminal — acknowledge.
          finalized = `noop:${out.status}`
        } else {
          finalized = out.refundId
        }
      }
      // CLAIMS batch 1 — reconcile the Claim bound to THIS refund identity. Deliberately
      // NOT gated by CLAIMS_ENABLED: the money moved whatever the feature flag says, so a
      // claim left in 'refunding' would be a lie. Creates no money, retries nothing.
      let claimReconciled: unknown = null
      if (row) {
        try {
          claimReconciled = await reconcileClaimForRefund({ refundRowId: row.id, status: 'succeeded', stripeRefundId: refund.id })
        } catch (e) {
          console.error('[stripe webhook] claim reconciliation (succeeded) failed —', e instanceof Error ? e.message : e)
        }
      }
      return NextResponse.json({ received: true, refund: refund.id, status, finalized, claim: claimReconciled })
    }

    if (status === 'failed' || status === 'canceled') {
      if (row) {
        // Financial review F4: only a PENDING row can become failed. A (rare) Stripe
        // succeeded→failed transition on an already-finalized row is a human matter
        // (ledger line + refundedCents already booked) → MONEY REVIEW, row untouched.
        if (row.status === 'pending') {
          await markRefundRowFailed(row.id, refund)
          // Same ungated reconciliation on the failure edge: the customer did NOT get the
          // money, so the Claim must stop showing "refund in progress". No blind retry.
          let claimReconciled: unknown = null
          try {
            claimReconciled = await reconcileClaimForRefund({ refundRowId: row.id, status: 'failed', stripeRefundId: refund.id })
          } catch (e) {
            console.error('[stripe webhook] claim reconciliation (failed) failed —', e instanceof Error ? e.message : e)
          }
          // ROUND 13 (D12, G11): AFTER the unchanged money writes, the claim-only marking of a SETTLED claim on this row
          // (now failed with its Stripe id). It writes Claim rows only; 503 only when one of its DB calls threw.
          const markedFailedRow = await markClaimsForRevertedRefundRow({ rowId: row.id, evidence: { kind: 'failed_row' } })
          if (markedFailedRow.failed) return NextResponse.json({ received: false }, { status: 503 })
          return NextResponse.json({ received: true, refund: refund.id, status, row: row.id, locked: true, claim: claimReconciled })
        }
        if (row.status === 'succeeded') {
          // ROUND 13 (I-05): the existing alert FIRST; its facts gain the claims bound to the row (best-effort read).
          let claimIds = 'unread'
          try {
            claimIds = (await prisma.claim.findMany({ where: { refundId: row.id }, select: { id: true } })).map((c) => c.id).join(', ')
          } catch { claimIds = 'unread' }
          try {
            await sendAdminMoneyReviewAlert({
              kind:      'refund_failed',
              dedupeKey: `refund:${refund.id}`,
              title:     'Remboursement Stripe passé en échec APRÈS finalisation',
              facts:     { orderId: row.orderId, refundRow: row.id, stripeRefundId: refund.id, amountCents: refund.amount, stripeStatus: status, failureReason: refund.failure_reason ?? null, action: 'ligne ledger + refundedCents déjà comptabilisés — révision humaine requise, aucune action automatique', claimIds },
            })
          } catch { /* best-effort */ }
          // ROUND 13 (D12, G11): then the claim-only marking from the Stripe object this event carries. No Refund row, no
          // ledger entry is written here. 503 only when one of its DB calls threw (E-08: bounded by redelivery).
          const markedSucceededRow = await markClaimsForRevertedRefundRow({ rowId: row.id, evidence: { kind: 'stripe_object', refund }, routed: refund.transfer_reversal ? true : null })
          if (markedSucceededRow.failed) return NextResponse.json({ received: false }, { status: 503 })
        }
        if (row.status === 'failed') {
          // ROUND 13 (D12): a redelivery, or a row an engine resume marked failed — the helper ONLY (never
          // markRefundRowFailed, never reconcileClaimForRefund, whose CAS could overwrite a later error).
          const markedRedelivery = await markClaimsForRevertedRefundRow({ rowId: row.id, evidence: { kind: 'failed_row' } })
          if (markedRedelivery.failed) return NextResponse.json({ received: false }, { status: 503 })
        }
        return NextResponse.json({ received: true, refund: refund.id, status, row: row.id, locked: row.status === 'failed' })
      }
      // External failed refund: no row, no cursor — but on a destination charge the
      // reversed transfer is NOT restored by Stripe → human review.
      try {
        await sendAdminMoneyReviewAlert({
          kind:      'refund_failed',
          dedupeKey: `refund:${refund.id}`,
          title:     'Remboursement externe Stripe en échec',
          facts:     { stripeRefundId: refund.id, paymentIntent: piId, amountCents: refund.amount, stripeStatus: status, failureReason: refund.failure_reason ?? null, action: 'vérifier le transfert inversé côté restaurant (non restauré par Stripe) — aucune action automatique' },
        })
      } catch { /* best-effort */ }
      return NextResponse.json({ received: true, refund: refund.id, status, row: null })
    }

    return NextResponse.json({ received: true, refund: refund.id, status, ignored: true })
  } catch (err) {
    console.error('[stripe webhook] refund status handler error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Handler error' }, { status: 500 })
  }
}

// ── Connect: account.updated → sync the establishment's onboarding status ──────
// Stripe pushes this whenever a connected account changes (onboarding finished,
// verification passed/failed, capability toggled…). Same coarse mapping as GET
// /api/restaurants/[id]/connect: pending | active | restricted. Idempotent (same
// status = no-op); unknown account → 200 + log (NEVER fail the webhook).
async function handleAccountUpdated(acct: Stripe.Account) {
  try {
    const restaurant = await prisma.restaurant.findUnique({
      where:  { stripeAccountId: acct.id },
      select: { id: true, stripeAccountStatus: true, stripeOnboardedAt: true },
    })
    if (!restaurant) {
      console.warn(`[stripe webhook] account.updated for ${acct.id} — no matching restaurant`)
      return NextResponse.json({ received: true, matched: false })
    }

    const status = mapAccountStatus(acct)
    if (restaurant.stripeAccountStatus !== status) {
      await prisma.restaurant.update({
        where: { id: restaurant.id },
        data: {
          stripeAccountStatus: status,
          // Stamp the FIRST pass to 'active' (KYC onboarding completed).
          ...(status === 'active' && !restaurant.stripeOnboardedAt ? { stripeOnboardedAt: new Date() } : {}),
        },
      })
    }

    return NextResponse.json({ received: true, account: acct.id, status })
  } catch (err) {
    console.error('[stripe webhook] account.updated handler error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Handler error' }, { status: 500 })
  }
}
