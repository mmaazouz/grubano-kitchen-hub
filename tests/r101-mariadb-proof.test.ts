/**
 * R101 — REAL MariaDB proof (opt-in). Skipped unless R101_MARIADB_URL points at a DISPOSABLE database
 * whose schema was pushed from this commit's prisma/schema.prisma. Never point it at a real database:
 * every test truncates the rows it uses.
 *
 * Proves on a real InnoDB engine (not mocks): unique (sourceEventId,type) and eventId under concurrency,
 * single-winner CAS `updateMany … where pointsBalance >= n`, and the hold → consume / release flips.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { PrismaClient } from '@prisma/client'

const URL = process.env.R101_MARIADB_URL
const run = describe.skipIf(!URL)

let prisma: PrismaClient

run('R101 MariaDB proof — R99 durable exception ledger under concurrency', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = URL
    prisma = (await import('@/lib/prisma')).prisma
    await prisma.stripePaymentException.deleteMany({ where: { eventId: { startsWith: 'evt_r101_' } } })
  })
  afterAll(async () => { await prisma.$disconnect() })

  it('20 concurrent deliveries of ONE event → exactly one durable row, every call reports durable, attempts counted', async () => {
    const { persistPaymentException } = await import('@/lib/webhook-payment-trace')
    const t = {
      eventId: 'evt_r101_concurrent', eventType: 'checkout.session.completed', channel: 'supplier',
      sessionId: 'cs_r101', paymentIntentId: 'pi_r101', targetType: 'supply_order', targetId: 'so_r101',
      reason: 'amount_mismatch', amountTotal: 1000, expectedCents: 1200, currency: 'eur',
    } as Parameters<typeof persistPaymentException>[0]
    const results = await Promise.all(Array.from({ length: 20 }, () => persistPaymentException(t, 'retrying')))
    expect(results.every(r => r === true)).toBe(true)
    const rows = await prisma.stripePaymentException.findMany({ where: { eventId: 'evt_r101_concurrent' } })
    expect(rows).toHaveLength(1)
    expect(rows[0].attempts).toBe(20)
    expect(rows[0].state).toBe('retrying')
  })

  it('escalation retrying → open is monotonic on the real engine (a later retrying never downgrades)', async () => {
    const { persistPaymentException } = await import('@/lib/webhook-payment-trace')
    const base = {
      eventId: 'evt_r101_escalate', eventType: 'checkout.session.completed', channel: 'prestataire',
      sessionId: 'cs_r101b', paymentIntentId: 'pi_r101b', targetType: 'service_invoice', targetId: 'si_r101',
      reason: 'amount_unknown', amountTotal: 1000, expectedCents: null, currency: 'eur',
    } as Parameters<typeof persistPaymentException>[0]
    expect(await persistPaymentException(base, 'retrying')).toBe(true)
    expect(await persistPaymentException(base, 'open')).toBe(true)
    expect(await persistPaymentException(base, 'retrying')).toBe(true)
    const row = await prisma.stripePaymentException.findUnique({ where: { eventId: 'evt_r101_escalate' } })
    expect(row?.state).toBe('open')
    expect(row?.attempts).toBe(3)
  })
})

run('R101 MariaDB proof — atomic points reservation (real InnoDB, concurrency)', () => {
  const TAG = 'r101proof'
  let hold: typeof import('@/lib/loyalty-hold')
  let consumerId = ''
  let restaurantId = ''
  let customerId = ''

  async function reset(balance: number) {
    await prisma.loyaltyTransaction.deleteMany({ where: { customerId } })
    await prisma.order.deleteMany({ where: { restaurantId } })
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: balance } })
  }
  async function makeOrder(opts: { pointsRedeemed?: number; status?: string; createdAt?: Date; paymentStatus?: string | null } = {}) {
    return prisma.order.create({
      data: {
        consumerId, restaurantId, items: [], subtotal: 20, total: 20, deliveryAddress: 'fixture',
        status: opts.status ?? 'awaiting_payment', pointsRedeemed: opts.pointsRedeemed ?? 0,
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
        ...(opts.paymentStatus !== undefined ? { paymentStatus: opts.paymentStatus } : {}),
      },
    })
  }
  const balance = async () => (await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { id: customerId } })).pointsBalance
  const rows = (orderId: string) => prisma.loyaltyTransaction.findMany({ where: { orderId } })

  beforeAll(async () => {
    process.env.DATABASE_URL = URL
    prisma = (await import('@/lib/prisma')).prisma
    hold = await import('@/lib/loyalty-hold')
    const consumer = await prisma.operator.upsert({
      where: { email: `${TAG}-consumer@fixture.test` }, update: {}, create: { email: `${TAG}-consumer@fixture.test`, name: 'R101 consumer', role: 'consumer' },
    })
    const owner = await prisma.operator.upsert({
      where: { email: `${TAG}-owner@fixture.test` }, update: {}, create: { email: `${TAG}-owner@fixture.test`, name: 'R101 owner', role: 'restaurant' },
    })
    consumerId = consumer.id
    const resto = (await prisma.restaurant.findFirst({ where: { operatorId: owner.id } }))
      ?? await prisma.restaurant.create({ data: { operatorId: owner.id, name: 'R101 fixture', city: 'Fixture', address: 'fixture' } })
    restaurantId = resto.id
    const lc = await prisma.loyaltyCustomer.upsert({
      where: { email: consumer.email }, update: {}, create: { email: consumer.email, name: 'R101 fixture', pointsBalance: 0, referralCode: `${TAG}-ref` },
    })
    customerId = lc.id
  })
  afterAll(async () => { await prisma.$disconnect() })

  it('10 concurrent orders of 60 pts on a 100-pt balance: exactly ONE reservation, balance 40, never negative', async () => {
    await reset(100)
    const orders = await Promise.all(Array.from({ length: 10 }, () => makeOrder()))
    const res = await Promise.allSettled(orders.map(o => hold.reservePointsForOrder(prisma, {
      customerId, orderId: o.id, points: 60, data: { total: 17, pointsRedeemed: 60, loyaltyCreditCents: 300 },
    })))
    expect(res.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    for (const r of res) if (r.status === 'rejected') expect((r.reason as Error).name).toBe('HoldRefused')
    expect(await balance()).toBe(40)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId, type: 'redeem_hold' } })).toBe(1)
    // the refused orders kept their full price (credit columns rolled back with the hold)
    expect(await prisma.order.count({ where: { restaurantId, pointsRedeemed: 60 } })).toBe(1)
  })

  it('15 concurrent orders of 10 pts on a 100-pt balance: exactly 10 reservations, balance 0', async () => {
    await reset(100)
    const orders = await Promise.all(Array.from({ length: 15 }, () => makeOrder()))
    const res = await Promise.allSettled(orders.map(o => hold.reservePointsForOrder(prisma, {
      customerId, orderId: o.id, points: 10, data: { pointsRedeemed: 10, loyaltyCreditCents: 50 },
    })))
    expect(res.filter(r => r.status === 'fulfilled')).toHaveLength(10)
    expect(await balance()).toBe(0)
  })

  it('reservation is atomic: a failing order write rolls back the decrement and the hold row', async () => {
    await reset(100)
    await expect(hold.reservePointsForOrder(prisma, {
      customerId, orderId: 'missing-order-r101', points: 30, data: { pointsRedeemed: 30 },
    })).rejects.toBeTruthy()
    expect(await balance()).toBe(100)
    expect(await prisma.loyaltyTransaction.count({ where: { orderId: 'missing-order-r101' } })).toBe(0)
  })

  it('10 concurrent confirmations of one paid order: consumed exactly once, no balance change', async () => {
    await reset(100)
    const o = await makeOrder()
    await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points: 40, data: { pointsRedeemed: 40 } })
    const out = await Promise.all(Array.from({ length: 10 }, () => hold.consumeHeldPoints(prisma, { orderId: o.id })))
    expect(out.filter(x => x === 'consumed')).toHaveLength(1)
    expect(out.filter(x => x !== 'consumed').every(x => x === 'already')).toBe(true)
    expect(await balance()).toBe(60)
    const r = await rows(o.id)
    expect(r).toHaveLength(1)
    expect(r[0].type).toBe('redeem')
  })

  it('10 concurrent releases: points returned exactly once', async () => {
    await reset(100)
    const o = await makeOrder({ status: 'expired' })
    await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points: 40, data: { pointsRedeemed: 40 } })
    const out = await Promise.all(Array.from({ length: 10 }, () => hold.releaseHeldPoints(prisma, { orderId: o.id })))
    expect(out.filter(x => x === 'released')).toHaveLength(1)
    expect(await balance()).toBe(100)
  })

  it('consume and release racing on 20 orders: each order ends debited exactly once', async () => {
    await reset(1000)
    const orders = await Promise.all(Array.from({ length: 20 }, () => makeOrder()))
    for (const o of orders) await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points: 10, data: { pointsRedeemed: 10 } })
    expect(await balance()).toBe(800)
    await Promise.all(orders.flatMap(o => [
      hold.consumeHeldPoints(prisma, { orderId: o.id }),
      hold.releaseHeldPoints(prisma, { orderId: o.id }),
    ]))
    // payment wins in every interleaving: consumed directly, or released then re-consumed
    expect(await balance()).toBe(800)
    for (const o of orders) {
      const r = await rows(o.id)
      expect(r.filter(x => x.type === 'redeem')).toHaveLength(1)
      expect(r.filter(x => x.type === 'redeem_hold')).toHaveLength(0)
    }
  })

  it('legacy order (no hold) confirmed by 10 concurrent webhooks: re-consumed exactly once', async () => {
    await reset(100)
    const o = await makeOrder({ pointsRedeemed: 25, status: 'received' })
    const out = await Promise.all(Array.from({ length: 10 }, () => hold.consumeHeldPoints(prisma, { orderId: o.id })))
    expect(out.filter(x => x === 'reconsumed')).toHaveLength(1)
    expect(await balance()).toBe(75)
    expect((await rows(o.id)).filter(x => x.type === 'redeem')).toHaveLength(1)
  })

  it('legacy order with an insufficient balance: nothing written, balance never negative', async () => {
    await reset(5)
    const o = await makeOrder({ pointsRedeemed: 25, status: 'received' })
    expect(await hold.consumeHeldPoints(prisma, { orderId: o.id })).toBe('insufficient')
    expect(await balance()).toBe(5)
    expect(await rows(o.id)).toHaveLength(0)
  })

  it('5 concurrent customer sweeps over a stale awaiting-payment order: expired once, released once', async () => {
    await reset(100)
    const o = await makeOrder({ createdAt: new Date(Date.now() - 25 * 3600 * 1000) })
    await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points: 30, data: { pointsRedeemed: 30 } })
    expect(await balance()).toBe(70)
    await Promise.all(Array.from({ length: 5 }, () => hold.sweepStaleHolds(prisma, { customerId })))
    expect(await balance()).toBe(100)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('expired')
    expect((await rows(o.id)).map(x => x.type)).toEqual(['redeem_hold_released'])
  })

  it('review P1-2 on real SQL: a PAID order still awaiting its reveal is never expired nor released; NULL and pending ones are', async () => {
    await reset(300)
    const old = new Date(Date.now() - 25 * 3600 * 1000)
    const paid = await makeOrder({ createdAt: old, paymentStatus: 'paid' })
    const legacyNull = await makeOrder({ createdAt: old, paymentStatus: null })
    const pending = await makeOrder({ createdAt: old, paymentStatus: 'pending' })
    for (const o of [paid, legacyNull, pending]) {
      await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points: 50, data: { pointsRedeemed: 50 } })
    }
    expect(await balance()).toBe(150)
    await hold.sweepStaleHolds(prisma, { customerId })
    await hold.sweepStaleHolds(prisma, { all: true })
    const st = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id } })).status
    expect(await st(paid.id)).toBe('awaiting_payment')
    expect((await rows(paid.id)).map(x => x.type)).toEqual(['redeem_hold'])
    expect(await st(legacyNull.id)).toBe('expired')
    expect(await st(pending.id)).toBe('expired')
    expect(await balance()).toBe(250) // only the two unsettled holds came back
  })

  it('rollback SQL of docs/security/r101-points-reservation.md §5: paid holds become redeem, unpaid holds are returned once', async () => {
    await reset(200)
    const paid = await makeOrder({ paymentStatus: 'paid', status: 'received' })
    const unpaid = await makeOrder({ paymentStatus: null })
    const pending = await makeOrder({ paymentStatus: 'pending' })
    const ghost = await makeOrder({ paymentStatus: 'reconcile_manual', status: 'expired' })
    for (const o of [paid, unpaid, pending]) {
      await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points: 30, data: { pointsRedeemed: 30 } })
    }
    // a ghost order's hold that stayed live (reserved, then captured partially → reconcile_manual)
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: { decrement: 20 } } })
    await prisma.loyaltyTransaction.create({ data: { customerId, orderId: ghost.id, type: 'redeem_hold', points: -20, sourceEventId: `redeem:${ghost.id}` } })
    expect(await balance()).toBe(90)
    const fs = await import('node:fs')
    const doc = fs.readFileSync('docs/security/r101-points-reservation.md', 'utf8')
    const sql = doc.split('```sql')[1].split('```')[0]
    const statements = sql.split(';').map(s => s.replace(/--.*$/gm, '').trim()).filter(Boolean)
    expect(statements.length).toBe(5)
    // run on ONE connection so START TRANSACTION / COMMIT frame the two updates
    await prisma.$transaction(async (tx) => {
      for (const s of statements) {
        if (/^(START TRANSACTION|COMMIT)$/i.test(s)) continue
        await tx.$executeRawUnsafe(s)
      }
    })
    expect(await balance()).toBe(170) // the two unsettled holds (2 × 30) + the ghost hold (20) returned once
    expect((await rows(paid.id)).map(x => x.type)).toEqual(['redeem'])
    expect((await rows(unpaid.id)).map(x => x.type)).toEqual(['redeem_hold_released'])
    expect((await rows(pending.id)).map(x => x.type)).toEqual(['redeem_hold_released'])
    expect((await rows(ghost.id)).map(x => x.type)).toEqual(['redeem_hold_released'])
    // idempotent: a second run changes nothing
    await prisma.$transaction(async (tx) => {
      for (const s of statements) if (!/^(START TRANSACTION|COMMIT)$/i.test(s)) await tx.$executeRawUnsafe(s)
    })
    expect(await balance()).toBe(170)
  })

  it('review P1-1 on real SQL: 250 historical settled orders do not starve the restaurant sweep', async () => {
    await reset(1000)
    const old = new Date(Date.now() - 48 * 3600 * 1000)
    const hist = await Promise.all(Array.from({ length: 250 }, () => makeOrder({ status: 'expired', pointsRedeemed: 1, createdAt: old })))
    await prisma.loyaltyTransaction.createMany({
      data: hist.map(o => ({ customerId, orderId: o.id, type: 'redeem_hold_released', points: -1, sourceEventId: `redeem:${o.id}` })),
    })
    const stale = await makeOrder({ createdAt: new Date(Date.now() - 25 * 3600 * 1000) })
    await hold.reservePointsForOrder(prisma, { customerId, orderId: stale.id, points: 40, data: { pointsRedeemed: 40 } })
    expect(await balance()).toBe(960)
    await hold.sweepStaleHolds(prisma, { all: true })
    expect(await balance()).toBe(1000)
    expect((await rows(stale.id)).map(x => x.type)).toEqual(['redeem_hold_released'])
  })
})
