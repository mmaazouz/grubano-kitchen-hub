/**
 * R102 — dedicated loyalty-hold sweep CRON on a REAL MariaDB (opt-in, R102_MARIADB_URL, disposable DB only).
 * Proves: idempotent, safe under concurrent runs, bounded per call, resumable (cursor), never touches a paid order,
 * plus the read-only reconciliation report.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { PrismaClient } from '@prisma/client'

const URL_DB = process.env.R102_MARIADB_URL
const run = describe.skipIf(!URL_DB)
const SECRET = 'cron_r102_local_only_secret'

run('R102 — loyalty hold sweep cron (real MariaDB)', () => {
  const TAG = 'r102cron'
  let prisma: PrismaClient
  let hold: typeof import('@/lib/loyalty-hold')
  let POST: (req: Request) => Promise<Response>
  let consumerId = '', restaurantId = '', customerId = ''

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_DB
    process.env.CRON_SECRET = SECRET
    prisma = (await import('@/lib/prisma')).prisma
    hold = await import('@/lib/loyalty-hold')
    POST = (await import(/* @vite-ignore */ '@/app/api/loyalty/holds/sweep/route')).POST
    const consumer = await prisma.operator.upsert({ where: { email: `${TAG}-consumer@fixture.test` }, update: {}, create: { email: `${TAG}-consumer@fixture.test`, name: 'R102 cron consumer', role: 'consumer' } })
    const owner = await prisma.operator.upsert({ where: { email: `${TAG}-owner@fixture.test` }, update: {}, create: { email: `${TAG}-owner@fixture.test`, name: 'R102 cron owner', role: 'restaurant' } })
    consumerId = consumer.id
    const resto = (await prisma.restaurant.findFirst({ where: { operatorId: owner.id } }))
      ?? await prisma.restaurant.create({ data: { operatorId: owner.id, name: 'R102 cron fixture', city: 'Fixture', address: 'fixture' } })
    restaurantId = resto.id
    const lc = await prisma.loyaltyCustomer.upsert({ where: { email: consumer.email }, update: {}, create: { email: consumer.email, name: 'R102 cron', pointsBalance: 0, referralCode: `${TAG}-ref` } })
    customerId = lc.id
  })
  afterAll(async () => { delete process.env.CRON_SECRET; await prisma.$disconnect() })
  beforeEach(async () => {
    // The sweep is GLOBAL: clear every live hold of the disposable DB so other files' fixtures cannot interfere.
    await prisma.loyaltyTransaction.deleteMany({ where: { type: 'redeem_hold' } })
    await prisma.loyaltyTransaction.deleteMany({ where: { customerId } })
    await prisma.order.deleteMany({ where: { restaurantId } })
    await prisma.stripePaymentException.deleteMany({ where: { eventId: { startsWith: 'loyalty_uncovered:' } } })
  })

  const balance = async () => (await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { id: customerId } })).pointsBalance
  const OLD = new Date(Date.now() - 30 * 3_600_000)
  async function heldOrders(n: number, points: number, opts: { createdAt?: Date; paymentStatus?: string | null; status?: string } = {}) {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: { increment: n * points } } })
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      const o = await prisma.order.create({ data: {
        consumerId, restaurantId, items: [], subtotal: 20, total: 20, deliveryAddress: 'fixture',
        status: opts.status ?? 'awaiting_payment', paymentStatus: opts.paymentStatus === undefined ? 'pending' : opts.paymentStatus,
        createdAt: opts.createdAt ?? OLD,
      } })
      await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points, data: { pointsRedeemed: points } })
      ids.push(o.id)
    }
    return ids
  }
  const cron = (auth: string | null = `Bearer ${SECRET}`, qs = '') =>
    POST(new Request(`http://localhost/api/loyalty/holds/sweep${qs}`, { method: 'POST', headers: auth ? { authorization: auth } : {} }))

  it('fail-closed auth: no header / wrong secret / unset secret → 401, nothing released', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    await heldOrders(2, 10)
    expect((await cron(null)).status).toBe(401)
    expect((await cron('Bearer wrong')).status).toBe(401)
    const saved = process.env.CRON_SECRET
    process.env.CRON_SECRET = ''
    expect((await cron(`Bearer `)).status).toBe(401)
    process.env.CRON_SECRET = saved
    expect(await balance()).toBe(0)
  })

  it('releases stale holds exactly once; PAID orders (even old, even awaiting reveal) are never touched; a second run is a no-op', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    const stale = await heldOrders(5, 10)
    const paid = await heldOrders(3, 10, { paymentStatus: 'paid' })
    const fresh = await heldOrders(2, 10, { createdAt: new Date() })
    expect(await balance()).toBe(0)
    const r1 = await cron()
    expect(r1.status).toBe(200)
    const b1 = await r1.json()
    expect(b1).toMatchObject({ ok: true, released: 5, expired: 5, done: true })
    expect(await balance()).toBe(50)
    for (const id of paid) {
      const o = await prisma.order.findUniqueOrThrow({ where: { id } })
      expect(o).toMatchObject({ status: 'awaiting_payment', paymentStatus: 'paid' })
      expect((await prisma.loyaltyTransaction.findFirstOrThrow({ where: { orderId: id } })).type).toBe('redeem_hold')
    }
    for (const id of fresh) expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('awaiting_payment')
    for (const id of stale) expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('expired')
    const r2 = await (await cron()).json()
    expect(r2).toMatchObject({ released: 0, expired: 0 })
    expect(await balance()).toBe(50)
    // reconciliation report: the 3 old PAID orders still holding a live hold are surfaced (consumption missed)
    expect(r2.report.paidWithLiveHold.count).toBe(3)
    expect(r2.report.paidWithLiveHold.orderIds.sort()).toEqual([...paid].sort())
  })

  it('4 CONCURRENT cron runs over 40 stale holds: each released exactly once, balance exact', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    await heldOrders(40, 5)
    expect(await balance()).toBe(0)
    const results = await Promise.all([cron(), cron(), cron(), cron()])
    const bodies = await Promise.all(results.map(r => r.json()))
    // the in-process guard may answer 'already_running' (409) for overlapping calls — never a double release
    for (const [i, r] of results.entries()) expect([200, 409]).toContain(r.status), void bodies[i]
    const releasedTotal = bodies.reduce((s, b) => s + (b.released ?? 0), 0)
    expect(releasedTotal).toBe(40)
    expect(await balance()).toBe(200)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId, type: 'redeem_hold' } })).toBe(0)
  })

  it('module-level concurrency (no in-process guard: e.g. two Passenger processes): 3 parallel sweeps, released once', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    await heldOrders(30, 4)
    const rs = await Promise.all([1, 2, 3].map(() => hold.sweepStaleHolds(prisma, { all: true })))
    expect(rs.reduce((s, r) => s + r.released, 0)).toBe(30)
    expect(await balance()).toBe(120)
  })

  it('BOUNDED + RESUMABLE: maxScan per call is honoured and the cursor resumes where the previous call stopped', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    // 12 PAID holds first (oldest — they are skipped but still scanned), then 6 stale ones.
    await heldOrders(12, 1, { paymentStatus: 'paid', createdAt: new Date(Date.now() - 40 * 3_600_000) })
    await heldOrders(6, 1, { createdAt: new Date(Date.now() - 30 * 3_600_000) })
    const p1 = await hold.sweepStaleHolds(prisma, { all: true }, new Date(), { maxScan: 10 })
    expect(p1).toMatchObject({ scanned: 10, released: 0 })
    expect(p1.nextCursor).not.toBeNull()
    // interruption here: nothing is lost — the next call resumes from the cursor
    const p2 = await hold.sweepStaleHolds(prisma, { all: true }, new Date(), { maxScan: 10, startAfter: p1.nextCursor! })
    expect(p2).toMatchObject({ scanned: 8, released: 6, nextCursor: null })
    expect(await balance()).toBe(6)
  })

  it('the cron chains passes within its bounds and reports `done` / the cursor honestly', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    await heldOrders(12, 1, { paymentStatus: 'paid', createdAt: new Date(Date.now() - 40 * 3_600_000) })
    await heldOrders(6, 1)
    const b = await (await cron(undefined, '?maxScan=5&maxPasses=2')).json()
    expect(b).toMatchObject({ scanned: 10, released: 0, done: false })
    const b2 = await (await cron(undefined, '?maxScan=5&maxPasses=10')).json()
    expect(b2).toMatchObject({ released: 6, done: true })
  })
  it('review P3-3 · a passed deadline reads no batch and never reports done (cursor resumes from the start)', async () => {
    await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: 0 } })
    await heldOrders(3, 1)
    const r = await hold.sweepStaleHolds(prisma, { all: true }, new Date(), { deadline: Date.now() - 1 })
    expect(r).toMatchObject({ scanned: 0, released: 0 })
    expect(r.nextCursor).not.toBeNull()
    const r2 = await hold.sweepStaleHolds(prisma, { all: true }, new Date(), { startAfter: r.nextCursor })
    expect(r2).toMatchObject({ released: 3, nextCursor: null })
  })
})
