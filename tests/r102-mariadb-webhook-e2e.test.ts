/**
 * R102 — REAL MariaDB + REAL webhook route + REAL Stripe signature verification, Stripe API OFFLINE (opt-in).
 *
 * Skipped unless R102_MARIADB_URL points at a DISPOSABLE database whose schema was pushed from this commit's
 * prisma/schema.prisma. Never point it at a real database: every test deletes the fixture rows it uses.
 *
 * What is real here: the InnoDB engine, Prisma, lib/loyalty-hold, lib/loyalty-refund-apply, the whole
 * app/api/webhooks/stripe route, and the Stripe SDK (events are SIGNED with a local secret and verified by
 * `stripe.webhooks.constructEvent`). What is simulated: the Stripe HTTP API — the SDK is built with an in-memory
 * fetch that answers /v1/refunds and /v1/payment_intents only and REFUSES any other host, so no request can
 * leave the machine. Admin alerts are captured (no e-mail).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import Stripe from 'stripe'
import type { PrismaClient } from '@prisma/client'

const URL_DB = process.env.R102_MARIADB_URL
const run = describe.skipIf(!URL_DB)

// ── Offline Stripe ─────────────────────────────────────────────────────────────────────────────────────
const { net, alerts } = vi.hoisted(() => ({
  net: { calls: [] as string[], refundsByPi: new Map<string, unknown[]>(), blocked: [] as string[] },
  alerts: { moneyReview: [] as unknown[], ghost: [] as unknown[], stale: [] as unknown[] },
}))
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_offline' } })
const offlineFetch = async (input: unknown, init?: { method?: string }): Promise<Response> => {
  const u = new URL(String(input))
  const line = `${init?.method ?? 'GET'} ${u.host}${u.pathname}`
  net.calls.push(line)
  if (u.host !== 'api.stripe.com') { net.blocked.push(line); throw new Error(`offline: host ${u.host} blocked`) }
  if (u.pathname === '/v1/refunds') {
    const piId = u.searchParams.get('payment_intent') ?? ''
    return json({ object: 'list', data: net.refundsByPi.get(piId) ?? [], has_more: false, url: '/v1/refunds' })
  }
  net.blocked.push(line)
  return json({ error: { type: 'invalid_request_error', message: 'offline stub: endpoint not simulated' } }, 404)
}
const offline = new Stripe('sk_test_offline_r102', {
  httpClient: Stripe.createFetchHttpClient(offlineFetch as unknown as typeof fetch),
  maxNetworkRetries: 0,
})
vi.mock('@/lib/stripe', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/stripe')>()
  return {
    ...real,
    getStripe: () => offline,
    retrieveChargeFacts: async () => ({ chargeId: null, stripeFeeCents: null, transferId: null }),
  }
})
vi.mock('@/lib/admin-alerts', () => ({
  sendAdminMoneyReviewAlert: async (a: unknown) => { alerts.moneyReview.push(a); return { status: 'sent' } },
  sendAdminGhostOrderAlert:  async (a: unknown) => { alerts.ghost.push(a); return { status: 'sent' } },
  sendAdminStalePiAlert:     async (a: unknown) => { alerts.stale.push(a); return { status: 'sent' } },
}))

const WHSEC = 'whsec_r102_offline_local_only'
let seq = 0
const evtId = (tag: string) => `evt_r102_${tag}_${Date.now()}_${++seq}`

run('R102 — webhook E2E on real MariaDB (signed events, offline Stripe API)', () => {
  const TAG = 'r102e2e'
  let prisma: PrismaClient
  let POST: (req: Request) => Promise<Response>
  let hold: typeof import('@/lib/loyalty-hold')
  let consumerId = '', restaurantId = '', customerId = ''

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_DB
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET
    delete process.env.STRIPE_SECRET_KEY            // any un-mocked real client throws 'stripe_not_configured'
    delete process.env.GHOST_ORDER_AUTO_REFUND_ENABLED
    delete process.env.REFUNDS_ENABLED
    prisma = (await import('@/lib/prisma')).prisma
    POST = (await import('@/app/api/webhooks/stripe/route')).POST
    hold = await import('@/lib/loyalty-hold')
    const consumer = await prisma.operator.upsert({
      where: { email: `${TAG}-consumer@fixture.test` }, update: {}, create: { email: `${TAG}-consumer@fixture.test`, name: 'R102 consumer', role: 'consumer' },
    })
    const owner = await prisma.operator.upsert({
      where: { email: `${TAG}-owner@fixture.test` }, update: {}, create: { email: `${TAG}-owner@fixture.test`, name: 'R102 owner', role: 'restaurant' },
    })
    consumerId = consumer.id
    const resto = (await prisma.restaurant.findFirst({ where: { operatorId: owner.id } }))
      ?? await prisma.restaurant.create({ data: { operatorId: owner.id, name: 'R102 fixture', city: 'Fixture', address: 'fixture' } })
    restaurantId = resto.id
    const lc = await prisma.loyaltyCustomer.upsert({
      where: { email: consumer.email }, update: {}, create: { email: consumer.email, name: 'R102 fixture', pointsBalance: 0, referralCode: `${TAG}-ref` },
    })
    customerId = lc.id
  })
  afterAll(async () => {
    // Network hygiene is asserted once for the whole file: nothing but the two simulated endpoints was ever called.
    expect(net.blocked).toEqual([])
    await prisma.$disconnect()
  })

  beforeEach(async () => {
    net.calls.length = 0; net.blocked.length = 0; net.refundsByPi.clear()
    alerts.moneyReview.length = 0; alerts.ghost.length = 0; alerts.stale.length = 0
    const orders = await prisma.order.findMany({ where: { restaurantId }, select: { id: true } })
    const ids = orders.map(o => o.id)
    await prisma.loyaltyTransaction.deleteMany({ where: { customerId } })
    await prisma.stripePaymentException.deleteMany({ where: { OR: [{ targetId: { in: ids } }, { eventId: { startsWith: 'loyalty_uncovered:' } }] } })
    await prisma.ledgerEntry.deleteMany({ where: { restaurantId } })
    await prisma.refund.deleteMany({ where: { orderId: { in: ids } } })
    await prisma.order.deleteMany({ where: { restaurantId } })
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0, recoveryOffsetPoints: 0 } })
  })

  // ── helpers ──────────────────────────────────────────────────────────────────────────────────────────
  const balance = async () => (await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { id: customerId } })).pointsBalance
  const types = async (orderId: string) =>
    (await prisma.loyaltyTransaction.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })).map(r => `${r.type}:${r.points}`)
  const setBalance = (n: number) => prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: n } })

  /** A discounted card order created exactly like POST /api/orders does it: order row, then the atomic reservation. */
  async function heldOrder(points: number, opts: { total?: number; creditCents?: number } = {}) {
    const total = opts.total ?? 18
    const o = await prisma.order.create({
      data: {
        consumerId, restaurantId, items: [], subtotal: 20, total: 20, deliveryAddress: 'fixture',
        status: 'awaiting_payment', paymentStatus: 'pending', fulfillmentType: 'pickup',
      },
    })
    await hold.reservePointsForOrder(prisma, {
      customerId, orderId: o.id, points,
      data: { total, pointsRedeemed: points, loyaltyCreditCents: opts.creditCents ?? Math.round((20 - total) * 100) },
    })
    const piId = `pi_r102_${o.id}`
    await prisma.order.update({ where: { id: o.id }, data: { stripePaymentIntentId: piId } })
    return { id: o.id, piId, totalCents: Math.round(total * 100) }
  }

  function piObject(o: { id: string; piId: string; totalCents: number }, over: Record<string, unknown> = {}) {
    return {
      id: o.piId, object: 'payment_intent', amount: o.totalCents, amount_received: o.totalCents, currency: 'eur',
      status: 'succeeded', application_fee_amount: null, transfer_data: null, latest_charge: `ch_${o.piId}`,
      metadata: { orderId: o.id, restaurantId, grubano_channel: 'pickup' }, ...over,
    }
  }
  function chargeObject(o: { id: string; piId: string; totalCents: number }, refundedCents: number) {
    return {
      id: `ch_${o.piId}`, object: 'charge', amount: o.totalCents, amount_refunded: refundedCents, currency: 'eur',
      payment_intent: o.piId, refunded: refundedCents >= o.totalCents, application_fee_amount: null, transfer: null,
      metadata: { orderId: o.id, restaurantId, grubano_channel: 'pickup' }, refunds: { object: 'list', data: [], has_more: false },
    }
  }
  function stripeRefunds(o: { piId: string }, amounts: number[]) {
    net.refundsByPi.set(o.piId, amounts.map((a, i) => ({
      id: `re_${o.piId}_${i}`, object: 'refund', amount: a, currency: 'eur', status: 'succeeded',
      created: 1_800_000_000 + i, charge: `ch_${o.piId}`, payment_intent: o.piId, metadata: {}, transfer_reversal: null,
    })))
  }

  /** Signs the event with the local secret and posts it through the REAL route (constructEvent verifies it). */
  async function deliver(type: string, object: unknown, id = evtId(type.replace(/\W/g, ''))) {
    const payload = JSON.stringify({
      id, object: 'event', type, api_version: '2024-06-20', created: Math.floor(Date.now() / 1000),
      data: { object }, livemode: false, pending_webhooks: 1, request: { id: null, idempotency_key: null },
    })
    const header = offline.webhooks.generateTestHeaderString({ payload, secret: WHSEC })
    const res = await POST(new Request('http://localhost/api/webhooks/stripe', {
      method: 'POST', body: payload, headers: { 'stripe-signature': header, 'content-type': 'application/json' },
    }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════════════
  it('signature is really verified: a payload signed with another secret is rejected, nothing written', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    const payload = JSON.stringify({ id: evtId('forged'), object: 'event', type: 'payment_intent.succeeded', data: { object: piObject(o) } })
    const header = offline.webhooks.generateTestHeaderString({ payload, secret: 'whsec_attacker' })
    const res = await POST(new Request('http://localhost/api/webhooks/stripe', { method: 'POST', body: payload, headers: { 'stripe-signature': header } }))
    expect(res.status).toBe(400)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).paymentStatus).toBe('pending')
    expect(await types(o.id)).toEqual(['redeem_hold:-40'])
  })

  it('paid: hold consumed once, ONE ledger payment line; 5 CONCURRENT duplicate deliveries change nothing', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    expect(await balance()).toBe(60)
    const first = await deliver('payment_intent.succeeded', piObject(o), 'evt_r102_dup_main')
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ order: 'paid' })
    const dups = await Promise.all(Array.from({ length: 5 }, () => deliver('payment_intent.succeeded', piObject(o), 'evt_r102_dup_main')))
    expect(dups.every(d => d.status === 200)).toBe(true)
    const order = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    expect(order).toMatchObject({ paymentStatus: 'paid', status: 'received' })
    expect(await types(o.id)).toEqual(['redeem:-40'])
    expect(await balance()).toBe(60)
    expect(await prisma.ledgerEntry.count({ where: { sourceEventId: o.piId } })).toBe(1)
  })

  it('stale / foreign PI for the order → NOT confirmed, hold kept, admin alerted', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    const r = await deliver('payment_intent.succeeded', piObject({ ...o, piId: 'pi_r102_other' }))
    expect(r.body).toMatchObject({ accounted: false, reason: 'stale_pi' })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).paymentStatus).toBe('pending')
    expect(await types(o.id)).toEqual(['redeem_hold:-40'])
    expect(alerts.stale).toHaveLength(1)
  })

  it('partial refund (50 %) then full refund: spent points restored pro rata, each delivery idempotent', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    await deliver('payment_intent.succeeded', piObject(o))
    expect(await balance()).toBe(60)
    stripeRefunds(o, [900])
    const p1 = await deliver('charge.refunded', chargeObject(o, 900))
    expect(p1.status).toBe(200)
    expect(await balance()).toBe(80) // 50 % of 40 spent points back
    await deliver('charge.refunded', chargeObject(o, 900)) // redelivery
    expect(await balance()).toBe(80)
    stripeRefunds(o, [900, 900])
    await deliver('charge.refunded', chargeObject(o, 1800))
    expect(await balance()).toBe(100) // all 40 back, never more
    await Promise.all(Array.from({ length: 4 }, () => deliver('charge.refunded', chargeObject(o, 1800))))
    expect(await balance()).toBe(100)
  })

  it('OUT OF ORDER: full refund delivered BEFORE payment_intent.succeeded → after both, points restored exactly once', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    stripeRefunds(o, [1800])
    const early = await deliver('charge.refunded', chargeObject(o, 1800))
    expect(early.status).toBe(200)
    expect(await balance()).toBe(60) // nothing consumed yet → nothing to restore (no inflation)
    await deliver('payment_intent.succeeded', piObject(o))
    expect(await balance()).toBe(100) // consumption, then the DB-known refund replay gives the 40 back
    await deliver('payment_intent.succeeded', piObject(o))
    await deliver('charge.refunded', chargeObject(o, 1800))
    expect(await balance()).toBe(100)
  })

  it('LATE payment after the 24 h release, balance still covers it → ghost path re-consumes ONCE, order to reconciliation', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    const swept = await hold.sweepStaleHolds(prisma, { all: true }, new Date(Date.now() + 25 * 3_600_000))
    expect(swept).toMatchObject({ released: 1, expired: 1 })
    expect(await balance()).toBe(100)
    const r = await deliver('payment_intent.succeeded', piObject(o))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ order: 'expired_needs_reconciliation' })
    expect(await balance()).toBe(60)
    expect(await types(o.id)).toEqual(['redeem_hold_released:-40', 'redeem:-40'])
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).paymentStatus).toBe('reconcile_manual')
    await deliver('payment_intent.succeeded', piObject(o))
    expect(await balance()).toBe(60)
  })

  it('R102 · LATE payment after release with the points SPENT ELSEWHERE → uncovered discount is DURABLY recorded (ghost path), never negative', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    await hold.sweepStaleHolds(prisma, { all: true }, new Date(Date.now() + 25 * 3_600_000))
    await setBalance(10) // the customer spent the returned points on another order meanwhile
    const r = await deliver('payment_intent.succeeded', piObject(o))
    expect(r.status).toBe(200)
    expect(await balance()).toBe(10)
    expect(await types(o.id)).toEqual(['redeem_hold_released:-40'])
    const exc = await prisma.stripePaymentException.findMany({ where: { targetId: o.id } })
    expect(exc).toHaveLength(1)
    expect(exc[0]).toMatchObject({
      eventId: `loyalty_uncovered:${o.id}`, reason: 'loyalty_points_uncovered', targetType: 'order', state: 'open',
      paymentIntentId: o.piId, expectedCents: 200, currency: 'eur',
    })
    // replay → still ONE row, the observation is counted
    await deliver('payment_intent.succeeded', piObject(o))
    const again = await prisma.stripePaymentException.findMany({ where: { targetId: o.id } })
    expect(again).toHaveLength(1)
    expect(again[0].attempts).toBeGreaterThanOrEqual(1)
    expect(await balance()).toBe(10)
  })

  it('R102 · paid on the MAIN path (order cancelled-unpaid, hold released) with an insufficient balance → durable record, 200', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    await prisma.order.update({ where: { id: o.id }, data: { status: 'cancelled' } })
    await hold.sweepStaleHolds(prisma, { all: true })
    expect(await balance()).toBe(100)
    await setBalance(5)
    const r = await deliver('payment_intent.succeeded', piObject(o))
    expect(r.status).toBe(200)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).paymentStatus).toBe('paid')
    expect(await balance()).toBe(5)
    const exc = await prisma.stripePaymentException.findUnique({ where: { eventId: `loyalty_uncovered:${o.id}` } })
    expect(exc).toMatchObject({ reason: 'loyalty_points_uncovered', state: 'open', targetType: 'order', targetId: o.id })
  })

  it('R102 review P3-1 · the uncovered record is CLOSED automatically when a later delivery does consume the points', async () => {
    await setBalance(100)
    const o = await heldOrder(40)
    await prisma.order.update({ where: { id: o.id }, data: { status: 'cancelled' } })
    await hold.sweepStaleHolds(prisma, { all: true })
    await setBalance(5)
    await deliver('payment_intent.succeeded', piObject(o))
    expect((await prisma.stripePaymentException.findUnique({ where: { eventId: `loyalty_uncovered:${o.id}` } }))?.state).toBe('open')
    expect(alerts.moneyReview.some((a) => String((a as { title?: string }).title).startsWith('Remise fidélité non couverte'))).toBe(true)
    await setBalance(60)                                   // the customer earned points again
    await deliver('payment_intent.succeeded', piObject(o)) // Stripe redelivery → heal-on-replay re-consumes
    expect(await balance()).toBe(20)
    expect(await types(o.id)).toEqual(['redeem_hold_released:-40', 'redeem:-40'])
    expect(await prisma.stripePaymentException.findUnique({ where: { eventId: `loyalty_uncovered:${o.id}` } })).toMatchObject({ state: 'applied', resolution: 'applied_on_retry' })
  })

  it('R102 · ROLLBACK to R100 after R101/R102 states: rollback SQL leaves no state the R100 webhook could debit twice', async () => {
    await setBalance(500)
    const paid = await heldOrder(40)                                  // hold → consumed
    await deliver('payment_intent.succeeded', piObject(paid))
    const unpaid = await heldOrder(30)                                // live hold, never paid
    const ghost = await heldOrder(20)                                 // released by expiry, then paid late (re-consumed)
    const uncovered = await heldOrder(25)                             // released, points spent, paid late (uncovered)
    await prisma.order.update({ where: { id: uncovered.id }, data: { status: 'cancelled' } })
    await hold.sweepStaleHolds(prisma, { all: true })                // releases `uncovered`
    await prisma.order.update({ where: { id: ghost.id }, data: { createdAt: new Date(Date.now() - 30 * 3_600_000) } })
    await hold.sweepStaleHolds(prisma, { all: true })                // expires + releases `ghost`
    await deliver('payment_intent.succeeded', piObject(ghost))
    const before = await balance()
    await setBalance(0)                                               // spent elsewhere
    await deliver('payment_intent.succeeded', piObject(uncovered))
    await setBalance(before)
    const balBefore = await balance()
    // ── the documented rollback SQL (docs/security/r101-points-reservation.md §5), app stopped ──
    const fs = await import('node:fs')
    const sql = fs.readFileSync('docs/security/r101-points-reservation.md', 'utf8').split('```sql')[1].split('```')[0]
    const statements = sql.split(';').map(x => x.replace(/--.*$/gm, '').trim()).filter(Boolean).filter(x => !/^(START TRANSACTION|COMMIT)$/i.test(x))
    await prisma.$transaction(async (tx) => { for (const st of statements) await tx.$executeRawUnsafe(st) })
    expect(await prisma.loyaltyTransaction.count({ where: { type: 'redeem_hold', customerId } })).toBe(0)
    expect(await balance()).toBe(balBefore + 30)                      // only the never-paid hold is returned
    // R100's debit predicate: debit ONLY when the order is NOT yet paid AND has no `redeem` row.
    const r100WouldDebit = async (orderId: string) => {
      const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      const redeem = await prisma.loyaltyTransaction.count({ where: { orderId, type: 'redeem' } })
      return o.paymentStatus !== 'paid' && o.status !== 'expired' && o.pointsRedeemed > 0 && redeem === 0
    }
    expect(await r100WouldDebit(paid.id)).toBe(false)                // consumed: redeem row, paid
    expect(await r100WouldDebit(uncovered.id)).toBe(false)           // paid (replay = noop); discount on durable record
    expect(await prisma.stripePaymentException.count({ where: { eventId: `loyalty_uncovered:${uncovered.id}` } })).toBe(1)
    expect(await r100WouldDebit(ghost.id)).toBe(false)               // expired ghost: R100 ghost path never debits
    expect(await r100WouldDebit(unpaid.id)).toBe(true)               // a FUTURE payment debits ONCE — its points were just returned
    expect(await types(unpaid.id)).toEqual(['redeem_hold_released:-30'])
  })

  it('R102 · payment ∥ sweep RACE at the 24 h boundary on 20 orders: every order ends with its points debited exactly once, never negative', async () => {
    await setBalance(20 * 10)
    const orders = []
    for (let i = 0; i < 20; i++) orders.push(await heldOrder(10))
    expect(await balance()).toBe(0)
    const later = new Date(Date.now() + 25 * 3_600_000)
    // Stripe's real contract: a non-2xx answer is redelivered. Model it (bounded) so a transient 500 under contention
    // (MariaDB 1020, or the R102 "expired concurrently" CAS) converges like it would in production.
    const deliverUntil2xx = async (o: { id: string; piId: string; totalCents: number }) => {
      const id = evtId('race')
      for (let i = 0; i < 8; i++) {
        const r = await deliver('payment_intent.succeeded', piObject(o), id)
        if (r.status < 300) return r
      }
      throw new Error(`order ${o.id}: never acknowledged`)
    }
    await Promise.all([
      ...orders.map(o => deliverUntil2xx(o)),
      hold.sweepStaleHolds(prisma, { all: true }, later),
      hold.sweepStaleHolds(prisma, { all: true }, later),
    ])
    expect(await balance()).toBeGreaterThanOrEqual(0)
    let debited = 0
    for (const o of orders) {
      const t = await types(o.id)
      const consumed = t.filter(x => x.startsWith('redeem:')).length
      const live = t.filter(x => x.startsWith('redeem_hold:')).length
      expect(consumed + live).toBeLessThanOrEqual(1)
      if (consumed === 1) debited++
      const ord = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
      // money captured on every order: either confirmed, or a ghost routed to reconciliation — never silently dropped
      expect(['paid', 'reconcile_manual']).toContain(ord.paymentStatus)
      // R102 — a PAID order is never left EXPIRED (= never shown to the restaurant, never reconciled)
      if (ord.paymentStatus === 'paid') expect(ord.status).toBe('received')
      if (ord.status === 'expired') expect(ord.paymentStatus).toBe('reconcile_manual')
      if (consumed === 0) {
        // not debited ⇒ the uncovered discount MUST be on record
        expect(await prisma.stripePaymentException.count({ where: { eventId: `loyalty_uncovered:${o.id}` } })).toBe(1)
      }
    }
    // conservation: 200 initial = balance + 10 × debited
    expect(await balance()).toBe(200 - 10 * debited)
  })
})

run('R102 — deterministic interleaving: the expiry lands between the webhook read and its paid write', () => {
  beforeAll(() => {
    process.env.DATABASE_URL = URL_DB
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC
    delete process.env.STRIPE_SECRET_KEY
  })
  it('order expired after the webhook read → never left PAID+EXPIRED; the redelivery routes it to reconciliation', async () => {
    const prisma = (await import('@/lib/prisma')).prisma
    const { POST } = await import('@/app/api/webhooks/stripe/route')
    const hold = await import('@/lib/loyalty-hold')
    const owner = await prisma.operator.findUniqueOrThrow({ where: { email: 'r102e2e-owner@fixture.test' } })
    const consumer = await prisma.operator.findUniqueOrThrow({ where: { email: 'r102e2e-consumer@fixture.test' } })
    const resto = await prisma.restaurant.findFirstOrThrow({ where: { operatorId: owner.id } })
    const lc = await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { email: consumer.email } })
    await prisma.loyaltyTransaction.deleteMany({ where: { customerId: lc.id } })
    await prisma.ledgerEntry.deleteMany({ where: { restaurantId: resto.id } })
    await prisma.order.deleteMany({ where: { restaurantId: resto.id } })
    await prisma.loyaltyCustomer.update({ where: { id: lc.id }, data: { pointsBalance: 100 } })
    const o = await prisma.order.create({ data: {
      consumerId: consumer.id, restaurantId: resto.id, items: [], subtotal: 20, total: 20, deliveryAddress: 'fixture',
      status: 'awaiting_payment', paymentStatus: 'pending', fulfillmentType: 'pickup', stripePaymentIntentId: 'pi_r102_interleave',
    } })
    await hold.reservePointsForOrder(prisma, { customerId: lc.id, orderId: o.id, points: 40, data: { total: 18, pointsRedeemed: 40, loyaltyCreditCents: 200 } })

    // The expiry fires right AFTER the webhook's read of the order (exactly the sweep's CAS + release).
    const delegate = prisma.order
    const realFindUnique = delegate.findUnique.bind(delegate)
    let injected = false
    const spy = vi.spyOn(delegate, 'findUnique').mockImplementation(((args: Parameters<typeof delegate.findUnique>[0]) => {
      const p = realFindUnique(args)
      if (injected || (args as { where: { id?: string } }).where.id !== o.id) return p
      injected = true
      return p.then(async (row: unknown) => {
        await hold.sweepStaleHolds(prisma, { all: true }, new Date(Date.now() + 25 * 3_600_000))
        return row
      })
    }) as unknown as typeof delegate.findUnique)

    const pi = { id: 'pi_r102_interleave', object: 'payment_intent', amount: 1800, amount_received: 1800, currency: 'eur', status: 'succeeded',
      latest_charge: 'ch_r102_interleave', metadata: { orderId: o.id, restaurantId: resto.id, grubano_channel: 'pickup' } }
    const send = async () => {
      const payload = JSON.stringify({ id: 'evt_r102_interleave', object: 'event', type: 'payment_intent.succeeded', created: Math.floor(Date.now() / 1000), data: { object: pi } })
      const header = offline.webhooks.generateTestHeaderString({ payload, secret: WHSEC })
      return POST(new Request('http://localhost/api/webhooks/stripe', { method: 'POST', body: payload, headers: { 'stripe-signature': header } }))
    }
    const first = await send()
    expect(injected).toBe(true)
    spy.mockImplementation(realFindUnique as unknown as typeof delegate.findUnique) // pass-through (mockRestore would drop the Prisma delegate method)
    const afterFirst = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    // THE INVARIANT: never PAID + EXPIRED (= captured money invisible to the restaurant and to the reconciliation).
    expect(afterFirst.paymentStatus === 'paid' && afterFirst.status === 'expired').toBe(false)
    expect(first.status).toBe(500) // Stripe redelivers
    const second = await send()
    expect(second.status).toBe(200)
    const settled = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    expect(settled).toMatchObject({ status: 'expired', paymentStatus: 'reconcile_manual' })
    expect((await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { id: lc.id } })).pointsBalance).toBe(60) // re-consumed once
  })
})
