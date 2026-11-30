import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync, existsSync } from 'node:fs'
import { Prisma } from '@prisma/client'

// ── R101 — atomic loyalty-points RESERVATION ───────────────────────────────────────────────────────
// Before: the order is created at a discounted price WITHOUT touching the balance; the points are debited
// only at payment_intent.succeeded (unconditional decrement, no balance check). So (1) several orders can
// reserve the SAME points, (2) a ghost/late payment never debits, (3) a refund of a ghost order restores
// points never spent (inflation).
// After: ONE key per order (`redeem:<orderId>`). The credit, the hold row (type redeem_hold) and the
// guarded decrement (WHERE pointsBalance >= n) commit together at order creation; payment flips the SAME row
// to `redeem` (CAS, exactly once); expiry flips it to `redeem_hold_released` and gives the points back
// (CAS, exactly once). A payment landing on a released hold re-consumes with a guarded decrement.
//
// The Prisma double below ENFORCES updateMany where-conditions (gte / lt / in) and the
// (sourceEventId, type) unique index, and serialises interactive transactions like row locks do.
// The module-level tests import lib/loyalty-hold through a runtime path: on the ORIGINAL code the module does
// not exist, so each of them fails on import (counted red). Route-level tests run against the real routes.

const { holder, getTokenMock, stripe, refund, session } = vi.hoisted(() => ({
  holder: { w: null as unknown as { client: Record<string, unknown> } },
  getTokenMock: vi.fn(),
  stripe: { getStripe: vi.fn(), retrieveChargeFacts: vi.fn(), mapAccountStatus: vi.fn(), constructEvent: vi.fn() },
  refund: { isRefundsEnabled: vi.fn(() => false), isGhostOrderAutoRefundEnabled: vi.fn(() => false), executeRefund: vi.fn() },
  session: { resolveAccountById: vi.fn() },
}))
vi.mock('next-auth/jwt', () => ({ getToken: getTokenMock }))

// Delegating proxies: the routes import `prisma` once; each test swaps the world behind it.
const world = () => holder.w.client as Record<string, unknown>
const orderStub = {
  findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(), create: vi.fn(), findMany: vi.fn(),
}
const other = {
  restaurant: { findFirst: vi.fn(), findUnique: vi.fn() },
  menuItem: { findMany: vi.fn() },
  creator: { findFirst: vi.fn() },
  referralConfig: { findFirst: vi.fn() },
  referral: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  referralOrder: { findUnique: vi.fn(), create: vi.fn() },
  promotion: { findMany: vi.fn() },
  dishAdoption: { findMany: vi.fn() },
  dishSale: { findFirst: vi.fn(), createMany: vi.fn() },
  creatorDish: { update: vi.fn() },
  adoptionConfig: { findFirst: vi.fn() },
  openingHour: { findMany: vi.fn() },
  closureException: { findMany: vi.fn() },
  ledgerEntry: { create: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  refund: { findMany: vi.fn() },
  reservation: { findFirst: vi.fn(), findUnique: vi.fn() },
  tableTicket: { findUnique: vi.fn() },
  // R102 — the durable uncovered-discount record (lib/loyalty-uncovered → R99 ledger)
  stripePaymentException: { create: vi.fn(), updateMany: vi.fn() },
}
vi.mock('@/lib/prisma', () => ({
  prisma: new Proxy({}, {
    get: (_t, k: string) => {
      if (k in other) return (other as Record<string, unknown>)[k]
      return world()[k]
    },
  }),
}))
vi.mock('@/lib/stripe', () => ({ getStripe: stripe.getStripe, retrieveChargeFacts: stripe.retrieveChargeFacts, mapAccountStatus: stripe.mapAccountStatus }))
vi.mock('@/lib/refund', () => ({ isRefundsEnabled: refund.isRefundsEnabled, isGhostOrderAutoRefundEnabled: refund.isGhostOrderAutoRefundEnabled, executeRefund: refund.executeRefund }))
vi.mock('@/lib/refund-dispute-guard', () => ({ assertChargeNotDisputed: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/refund-preflight', () => ({ preflightRefundFunding: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/admin-alerts', () => ({
  sendAdminGhostOrderAlert: vi.fn(async () => ({ status: 'sent' })),
  sendAdminStalePiAlert: vi.fn(async () => ({ status: 'sent' })),
  sendAdminMoneyReviewAlert: vi.fn(async () => ({ status: 'sent' })),
}))
vi.mock('@/lib/session-account', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/session-account')>()
  return { ...real, resolveAccountById: (...a: unknown[]) => session.resolveAccountById(...a) }
})

import { POST as createOrder } from '@/app/api/orders/route'
import { POST as webhook } from '@/app/api/webhooks/stripe/route'
import { GET as historyGET } from '@/app/api/loyalty/history/route'
import { reconcileLoyaltyOnRefund } from '@/lib/loyalty-refund-apply'

// ── The in-memory database ──────────────────────────────────────────────────────────────────────────
/* eslint-disable @typescript-eslint/no-explicit-any -- a test double of the Prisma client surface */
type Any = any
interface Cust { id: string; email: string; pointsBalance: number; recoveryOffsetPoints: number }
interface Tx { id: string; customerId: string; orderId: string | null; type: string; points: number; sourceEventId: string | null; createdAt: Date }
interface Ord {
  id: string; status: string; createdAt: Date; total: number; paymentStatus: string; stripePaymentIntentId: string | null
  pointsRedeemed: number; loyaltyCreditCents: number; consumerId: string; restaurantId: string; pointsEarned: number
  [k: string]: unknown
}

const HOUR = 3_600_000
const p2002 = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })

function matches(row: Any, where: Any): boolean {
  if (!where) return true
  for (const [k, v] of Object.entries(where)) {
    if (k === 'AND') { if (!(v as Any[]).every((c) => matches(row, c))) return false; continue }
    if (k === 'OR') { if (!(v as Any[]).some((c) => matches(row, c))) return false; continue }
    const x = row[k]
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      for (const [op, arg] of Object.entries(v as Any)) {
        if (op === 'gte') { if (!(x >= (arg as number))) return false }
        else if (op === 'gt') { if (!(x > (arg as number))) return false }
        else if (op === 'lt') { if (!(x < (arg as Any))) return false }
        else if (op === 'not') { if (x === null || x === undefined || x === arg) return false } // SQL: NULL never matches <>
        else if (op === 'notIn') { if (x === null || x === undefined || (arg as Any[]).includes(x)) return false } // SQL: NULL NOT IN (...) is never true
        else if (op === 'in') { if (!(arg as Any[]).includes(x)) return false }
        else throw new Error(`fake: unsupported where operator ${op}`)
      }
    } else if (x instanceof Date && v instanceof Date ? x.getTime() !== v.getTime() : x !== v) return false
  }
  return true
}
const applyNum = (cur: number, d: Any): number =>
  typeof d === 'number' ? d : d?.increment !== undefined ? cur + d.increment : d?.decrement !== undefined ? cur - d.decrement : cur

function makeWorld(opts: { balance?: number } = {}) {
  const s = {
    customers: [{ id: 'lc1', email: 'buyer@example.com', pointsBalance: opts.balance ?? 100, recoveryOffsetPoints: 0 }] as Cust[],
    txns: [] as Tx[],
    orders: new Map<string, Ord>(),
    operators: { cust1: { id: 'cust1', email: 'buyer@example.com' } } as Record<string, { id: string; email: string }>,
    seq: 0,
    /** Fault injectors, called at the START of the matching write (inside a transaction when there is one). */
    failOrderUpdate: null as null | ((data: Any) => boolean),
    failTxCreate: null as null | ((data: Any) => boolean),
    orderUpdates: [] as Any[],
    /** Options passed to every $transaction, and a fault injector called before each attempt. */
    txOptions: [] as Any[],
    txFail: null as null | (() => Error | null),
  }
  let lock: Promise<unknown> = Promise.resolve()
  const cust = (id: string) => s.customers.find((c) => c.id === id)

  const client: Any = {
    operator: { findUnique: async ({ where }: Any) => (s.operators[where.id] ? { ...s.operators[where.id], role: 'consumer', status: 'active', operatorRoles: [] } : null) },
    order: {
      create: async ({ data }: Any) => {
        const id = `order${++s.seq}`
        const row: Ord = { pointsRedeemed: 0, loyaltyCreditCents: 0, paymentStatus: 'pending', stripePaymentIntentId: null, pointsEarned: 0, restaurantId: 'rest1', createdAt: new Date(), ...data, id }
        s.orders.set(id, row)
        return { ...row }
      },
      findUnique: async ({ where }: Any) => { const o = s.orders.get(where.id); return o ? { ...o } : null },
      findMany: async ({ where, take }: Any) => [...s.orders.values()].filter((o) => matches(o, where)).slice(0, take ?? undefined).map((o) => ({ ...o })),
      update: async ({ where, data }: Any) => {
        if (s.failOrderUpdate?.(data)) throw new Error('order update failed')
        const o = s.orders.get(where.id)
        if (!o) throw new Error('no order')
        s.orderUpdates.push({ id: where.id, data })
        Object.assign(o, data)
        return { ...o }
      },
      updateMany: async ({ where, data }: Any) => {
        let count = 0
        for (const o of s.orders.values()) if (matches(o, where)) { Object.assign(o, data); count++ }
        return { count }
      },
      count: async () => 0,
    },
    loyaltyCustomer: {
      findUnique: async ({ where }: Any) => {
        const c = where.email ? s.customers.find((x) => x.email === where.email) : cust(where.id)
        return c ? { ...c } : null
      },
      update: async ({ where, data }: Any) => {
        const c = cust(where.id)
        if (!c) throw new Error('unknown customer')
        if (data.pointsBalance !== undefined) c.pointsBalance = applyNum(c.pointsBalance, data.pointsBalance)
        return { ...c }
      },
      updateMany: async ({ where, data }: Any) => {
        let count = 0
        for (const c of s.customers) {
          if (!matches(c, where)) continue
          if (data.pointsBalance !== undefined) c.pointsBalance = applyNum(c.pointsBalance, data.pointsBalance)
          count++
        }
        return { count }
      },
    },
    loyaltyTransaction: {
      create: async ({ data }: Any) => {
        if (s.failTxCreate?.(data)) throw new Error('ledger write failed')
        if (data.sourceEventId != null && s.txns.some((r) => r.sourceEventId === data.sourceEventId && r.type === data.type)) throw p2002()
        const row: Tx = { id: `lt${s.txns.length + 1}`, customerId: data.customerId, orderId: data.orderId ?? null, type: data.type, points: data.points, sourceEventId: data.sourceEventId ?? null, createdAt: new Date() }
        s.txns.push(row)
        return { ...row }
      },
      updateMany: async ({ where, data }: Any) => {
        let count = 0
        for (const r of s.txns.filter((x) => matches(x, where))) {
          if (data.type && s.txns.some((o) => o !== r && o.sourceEventId === r.sourceEventId && o.type === data.type && r.sourceEventId != null)) throw p2002()
          Object.assign(r, data)
          count++
        }
        return { count }
      },
      findFirst: async ({ where }: Any = {}) => { const r = s.txns.find((x) => matches(x, where)); return r ? { ...r } : null },
      findMany: async ({ where, orderBy, take, skip }: Any = {}) => {
        let rows = s.txns.filter((x) => matches(x, where)).map((r) => ({ ...r }))
        if (orderBy?.createdAt === 'desc') rows = rows.reverse()
        else if (Array.isArray(orderBy)) {
          rows.sort((a: Any, b: Any) => {
            for (const o of orderBy as Any[]) {
              const [k, dir] = Object.entries(o)[0] as [string, string]
              const av = a[k] instanceof Date ? a[k].getTime() : a[k], bv = b[k] instanceof Date ? b[k].getTime() : b[k]
              if (av < bv) return dir === 'asc' ? -1 : 1
              if (av > bv) return dir === 'asc' ? 1 : -1
            }
            return 0
          })
        }
        return rows.slice(skip ?? 0, take === undefined ? undefined : (skip ?? 0) + take)
      },
      count: async ({ where }: Any = {}) => s.txns.filter((x) => matches(x, where)).length,
    },
    $queryRawUnsafe: async (_sql: string, id: string) => { const c = cust(id); return c ? [{ pointsBalance: c.pointsBalance, recoveryOffsetPoints: c.recoveryOffsetPoints }] : [] },
    $transaction: async (fn: Any, opts?: Any) => {
      s.txOptions.push(opts)
      const run = async () => {
        const injected = s.txFail?.()
        if (injected) throw injected
        const snap = { txns: s.txns.map((t) => ({ ...t })), customers: s.customers.map((c) => ({ ...c })), orders: new Map([...s.orders].map(([k, v]) => [k, { ...v }])) }
        try {
          if (Array.isArray(fn)) return await Promise.all(fn)
          return await fn(client)
        } catch (e) {
          s.txns = snap.txns; s.customers = snap.customers; s.orders = snap.orders
          throw e
        }
      }
      const p = lock.then(run, run)
      lock = p.catch(() => undefined)
      return p
    },
  }
  const w = {
    s, client,
    cust: () => s.customers[0],
    rows: (type?: string) => s.txns.filter((t) => !type || t.type === type),
    /** An order that already holds `points` (decremented + hold row), as the NEW reservation leaves it. */
    heldOrder: (id: string, points: number, over: Partial<Ord> = {}) => {
      s.orders.set(id, { id, status: 'awaiting_payment', createdAt: new Date(), total: 10, paymentStatus: 'pending', stripePaymentIntentId: 'pi_' + id, pointsRedeemed: points, loyaltyCreditCents: points * 5, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0, ...over })
      s.customers[0].pointsBalance -= points
      s.txns.push({ id: `lt${s.txns.length + 1}`, customerId: 'lc1', orderId: id, type: 'redeem_hold', points: -points, sourceEventId: `redeem:${id}`, createdAt: new Date() })
    },
    /** A LEGACY order (pre-R101): discounted, points NOT debited, no hold row. */
    legacyOrder: (id: string, points: number, over: Partial<Ord> = {}) => {
      s.orders.set(id, { id, status: 'awaiting_payment', createdAt: new Date(), total: 10, paymentStatus: 'pending', stripePaymentIntentId: 'pi_' + id, pointsRedeemed: points, loyaltyCreditCents: points * 5, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0, ...over })
    },
  }
  holder.w = w
  return w
}
type World = ReturnType<typeof makeWorld>
let W: World

// The module under test, loaded at run time (does not exist on the original code → red on import).
const HOLD_PATH = '@/lib/loyalty-hold'
const hold = async (): Promise<Any> => import(/* @vite-ignore */ HOLD_PATH)

// ── Webhook helpers ─────────────────────────────────────────────────────────────────────────────────
const pi = (orderId: string, over: Record<string, unknown> = {}) => ({
  id: 'pi_' + orderId, amount_received: 1000, amount: 1000, currency: 'eur', application_fee_amount: 100,
  transfer_data: { destination: 'acct_x' }, latest_charge: 'ch_1',
  metadata: { restaurantId: 'rest1', orderId, grubano_channel: 'pickup' }, ...over,
})
const fire = (type: string, obj: Record<string, unknown>) => {
  stripe.constructEvent.mockReturnValue({ type, data: { object: obj } })
  return webhook(new Request('http://x/api/webhooks/stripe', { method: 'POST', body: 'raw', headers: { 'stripe-signature': 'sig' } }))
}

beforeEach(() => {
  vi.clearAllMocks()
  W = makeWorld({ balance: 100 })
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
  process.env.DELIVERY_FULFILLMENT_ENABLED = 'true'
  stripe.getStripe.mockReturnValue({ webhooks: { constructEvent: stripe.constructEvent } })
  stripe.retrieveChargeFacts.mockResolvedValue({ chargeId: 'ch_1', stripeFeeCents: 50, transferId: 'tr_1' })
  other.ledgerEntry.create.mockResolvedValue({ id: 'le1' })
  other.ledgerEntry.findUnique.mockResolvedValue(null)
  other.ledgerEntry.findFirst.mockResolvedValue(null)
  other.ledgerEntry.findMany.mockResolvedValue([])
  other.refund.findMany.mockResolvedValue([])
  other.reservation.findFirst.mockResolvedValue(null)
  other.reservation.findUnique.mockResolvedValue(null)
  getTokenMock.mockResolvedValue({ sub: 'cust1', email: 'buyer@example.com', role: 'consumer' })
  session.resolveAccountById.mockResolvedValue({ ok: true, account: { id: 'cust1', email: 'buyer@example.com', role: 'consumer', roles: ['consumer'], status: 'active' } })
  // order route fixtures (same as tests/loyalty-margin-guard.test.ts)
  other.restaurant.findFirst.mockResolvedValue({
    deliveryEnabled: true, pickupEnabled: true, id: 'rest1', isActive: true, archivedAt: null, deliveryFee: 2.99, minOrder: 10,
    commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null,
  })
  other.menuItem.findMany.mockImplementation(async ({ where }: Any) => where.id.in.map((id: string) => ({ id, name: 'Plat', price: 20 })))
  other.openingHour.findMany.mockResolvedValue([])
  other.closureException.findMany.mockResolvedValue([])
  other.creator.findFirst.mockResolvedValue(null)
  other.promotion.findMany.mockResolvedValue([])
  other.adoptionConfig.findFirst.mockResolvedValue(null)
  other.dishAdoption.findMany.mockResolvedValue([])
  other.dishSale.findFirst.mockResolvedValue(null)
})
afterEach(() => { delete process.env.STRIPE_WEBHOOK_SECRET })

const orderReq = () => new NextRequest('https://app.grubano.com/api/orders', {
  method: 'POST',
  body: JSON.stringify({
    restaurantId: 'rest1', items: [{ itemId: 'i1', name: 'Plat', qty: 1, price: 20, options: [] }],
    deliveryAddress: '12 rue de la Paix', paymentMethod: 'card', fulfillmentType: 'pickup', usePoints: true,
  }),
  headers: { 'content-type': 'application/json', 'x-cart-owner': 'cust1' },
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
describe('R101 · reservePointsForOrder (module)', () => {
  it('reserves: credit columns + hold row + guarded decrement commit together', async () => {
    const m = await hold()
    W.s.orders.set('o1', { id: 'o1', status: 'awaiting_payment', createdAt: new Date(), total: 20, paymentStatus: 'pending', stripePaymentIntentId: null, pointsRedeemed: 0, loyaltyCreditCents: 0, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0 })
    await m.reservePointsForOrder(W.client, { customerId: 'lc1', orderId: 'o1', points: 15, data: { total: 19.25, pointsRedeemed: 15, loyaltyCreditCents: 75 } })
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem_hold')).toEqual([expect.objectContaining({ orderId: 'o1', points: -15, sourceEventId: 'redeem:o1', customerId: 'lc1' })])
    expect(W.s.orders.get('o1')).toMatchObject({ total: 19.25, pointsRedeemed: 15, loyaltyCreditCents: 75 })
  })

  it('NEVER exceeds the available balance → HoldRefused, nothing written', async () => {
    const m = await hold()
    W.cust().pointsBalance = 10
    W.s.orders.set('o1', { id: 'o1', status: 'awaiting_payment', createdAt: new Date(), total: 20, paymentStatus: 'pending', stripePaymentIntentId: null, pointsRedeemed: 0, loyaltyCreditCents: 0, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0 })
    await expect(m.reservePointsForOrder(W.client, { customerId: 'lc1', orderId: 'o1', points: 15, data: { total: 19.25, pointsRedeemed: 15, loyaltyCreditCents: 75 } })).rejects.toBeInstanceOf(m.HoldRefused)
    expect(W.cust().pointsBalance).toBe(10)
    expect(W.rows()).toHaveLength(0)
    expect(W.s.orders.get('o1')).toMatchObject({ total: 20, pointsRedeemed: 0, loyaltyCreditCents: 0 })
  })

  it('ATOMIC: the order update failing leaves NO decrement and NO hold row', async () => {
    const m = await hold()
    W.s.orders.set('o1', { id: 'o1', status: 'awaiting_payment', createdAt: new Date(), total: 20, paymentStatus: 'pending', stripePaymentIntentId: null, pointsRedeemed: 0, loyaltyCreditCents: 0, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0 })
    W.s.failOrderUpdate = () => true
    await expect(m.reservePointsForOrder(W.client, { customerId: 'lc1', orderId: 'o1', points: 15, data: { total: 19.25, pointsRedeemed: 15, loyaltyCreditCents: 75 } })).rejects.toThrow()
    expect(W.cust().pointsBalance).toBe(100)
    expect(W.rows()).toHaveLength(0)
  })
})

describe('R101 · POST /api/orders (route)', () => {
  it('reserves the points at creation: order discounted, hold row written, balance decremented, same credit as before', async () => {
    const res = await createOrder(orderReq())
    expect(res.status).toBe(201)
    const out = await res.json()
    expect(out.pointsRedeemed).toBe(15)                           // caps unchanged (same figure as loyalty-margin-guard)
    expect(Math.round(out.loyaltyCredit * 100)).toBe(75)
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem_hold')).toEqual([expect.objectContaining({ points: -15, sourceEventId: `redeem:${out.orderId ?? out.id ?? 'order1'}` })])
  })

  it('TWO concurrent orders on a balance covering ONE: one is reserved, the other stays at FULL price', async () => {
    W.cust().pointsBalance = 15
    const [a, b] = await Promise.all([createOrder(orderReq()), createOrder(orderReq())])
    const outs = [await a.json(), await b.json()]
    expect(outs.map((o) => o.pointsRedeemed).sort((x, y) => x - y)).toEqual([0, 15])
    expect(W.cust().pointsBalance).toBe(0)                        // never negative, never over-reserved
    expect(W.rows('redeem_hold')).toHaveLength(1)
    const full = outs.find((o) => o.pointsRedeemed === 0)!
    expect(full.total).toBe(20)
  })

  it('a hold-row failure rolls the credit back: order at FULL price, balance untouched', async () => {
    W.s.failTxCreate = (d) => d.type === 'redeem_hold'
    const res = await createOrder(orderReq())
    expect(res.status).toBe(201)
    const out = await res.json()
    expect(out.pointsRedeemed).toBe(0)
    expect(out.loyaltyCredit).toBe(0)
    expect(W.cust().pointsBalance).toBe(100)
    expect([...W.s.orders.values()][0]).toMatchObject({ pointsRedeemed: 0, loyaltyCreditCents: 0, total: 20 })
  })

  it('runs the customer-scoped sweep before reserving: a stale hold of THIS customer is returned first', async () => {
    W.heldOrder('stale1', 30, { status: 'awaiting_payment', createdAt: new Date(Date.now() - 25 * HOUR) })
    expect(W.cust().pointsBalance).toBe(70)
    const res = await createOrder(orderReq())
    expect(res.status).toBe(201)
    expect(W.s.orders.get('stale1')!.status).toBe('expired')
    expect(W.rows('redeem_hold_released').map((r) => r.orderId)).toEqual(['stale1'])
    // 70 + 30 released − 15 reserved by the new order
    expect(W.cust().pointsBalance).toBe(85)
  })
})

describe('R101 · transaction runner (isolation + bounded retry)', () => {
  const conflict = (code = 'P2034') => Object.assign(new Error('Transaction failed due to a write conflict or a deadlock. Please retry your transaction'), { code })
  const reserve = async (m: Any) => {
    W.s.orders.set('o1', { id: 'o1', status: 'awaiting_payment', createdAt: new Date(), total: 20, paymentStatus: 'pending', stripePaymentIntentId: null, pointsRedeemed: 0, loyaltyCreditCents: 0, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0 })
    return m.reservePointsForOrder(W.client, { customerId: 'lc1', orderId: 'o1', points: 15, data: { total: 19.25, pointsRedeemed: 15, loyaltyCreditCents: 75 } })
  }

  it('every interactive transaction runs READ COMMITTED (reserve, release, re-consume)', async () => {
    const m = await hold()
    await reserve(m)
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    await m.consumeHeldPoints(W.client, { orderId: 'o1' })      // re-consume path
    // reserve, release, consume step (a) flip, re-consume
    expect(W.s.txOptions).toHaveLength(4)
    for (const o of W.s.txOptions) expect(o).toEqual({ isolationLevel: 'ReadCommitted' })
  })

  it('a P2034 write conflict is retried and the call succeeds (balance moved exactly once)', async () => {
    const m = await hold()
    let n = 0
    W.s.txFail = () => (n++ < 1 ? conflict() : null)
    await reserve(m)
    expect(W.s.txOptions).toHaveLength(2)
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem_hold')).toHaveLength(1)
  })

  it('MySQL 1020 / 1213 in the message are transient too', async () => {
    const m = await hold()
    expect(m.isTransientWriteConflict(new Error('Record has changed since last read in table (1020)'))).toBe(true)
    expect(m.isTransientWriteConflict(Object.assign(new Error('x'), { meta: { message: 'Deadlock found (1213)' } }))).toBe(true)
    expect(m.isTransientWriteConflict(new Error('boom'))).toBe(false)
    expect(m.isTransientWriteConflict(null)).toBe(false)
  })

  it('retries are BOUNDED (10 attempts, exponential backoff) then the error is rethrown', async () => {
    const m = await hold()
    W.s.txFail = () => conflict()
    await expect(reserve(m)).rejects.toMatchObject({ code: 'P2034' })
    expect(W.s.txOptions).toHaveLength(m.TX_MAX_ATTEMPTS)
    expect(m.TX_MAX_ATTEMPTS).toBe(10)
    expect(W.cust().pointsBalance).toBe(100)
  }, 20_000)

  it('backoff is exponential from 10 ms, capped at 200 ms, plus at most 20 ms of jitter', async () => {
    const m = await hold()
    for (let i = 0; i < 50; i++) {
      expect(m.txBackoffMs(1)).toBeGreaterThanOrEqual(10); expect(m.txBackoffMs(1)).toBeLessThanOrEqual(30)
      expect(m.txBackoffMs(3)).toBeGreaterThanOrEqual(40); expect(m.txBackoffMs(3)).toBeLessThanOrEqual(60)
      expect(m.txBackoffMs(9)).toBeGreaterThanOrEqual(200); expect(m.txBackoffMs(9)).toBeLessThanOrEqual(220)
    }
  })

  it('consume step (a) (the hold flip) runs through the READ COMMITTED runner and is retried', async () => {
    const m = await hold()
    W.heldOrder('o1', 15)
    let n = 0
    W.s.txFail = () => (n++ < 2 ? conflict() : null)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('consumed')
    expect(W.s.txOptions).toHaveLength(3)
    for (const o of W.s.txOptions) expect(o).toEqual({ isolationLevel: 'ReadCommitted' })
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toHaveLength(1)
  })

  it('HoldRefused and P2002 are NEVER retried', async () => {
    const m = await hold()
    W.cust().pointsBalance = 1
    await expect(reserve(m)).rejects.toBeInstanceOf(m.HoldRefused)
    expect(W.s.txOptions).toHaveLength(1)
    W.s.txOptions.length = 0
    W.s.txFail = () => p2002()
    await expect(reserve(m)).rejects.toMatchObject({ code: 'P2002' })
    expect(W.s.txOptions).toHaveLength(1)
  })

  it('re-consume exhausting its retries rethrows with a [LOYALTY MISS] log naming the order', async () => {
    const m = await hold()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.legacyOrder('o9', 15)
    let calls = 0
    W.s.txFail = () => (calls++ === 0 ? null : conflict())   // step (a) flip passes (0 rows), every re-consume attempt conflicts
    await expect(m.consumeHeldPoints(W.client, { orderId: 'o9' })).rejects.toMatchObject({ code: 'P2034' })
    expect(err.mock.calls.some((c) => String(c[0]).includes('[LOYALTY MISS]') && String(c[0]).includes('o9'))).toBe(true)
    expect(W.cust().pointsBalance).toBe(100)
    err.mockRestore()
  })
})

describe('R101 · consumeHeldPoints / releaseHeldPoints / sweep (module)', () => {
  it('paid → the hold row becomes `redeem` exactly once; balance NOT debited a second time', async () => {
    const m = await hold()
    W.heldOrder('o1', 15)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('consumed')
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toEqual([expect.objectContaining({ orderId: 'o1', points: -15, sourceEventId: 'redeem:o1' })])
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('already')
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows()).toHaveLength(1)
  })

  it('release: points returned exactly once, double release is a no-op', async () => {
    const m = await hold()
    W.heldOrder('o1', 15)
    expect(await m.releaseHeldPoints(W.client, { orderId: 'o1' })).toBe('released')
    expect(W.cust().pointsBalance).toBe(100)
    expect(await m.releaseHeldPoints(W.client, { orderId: 'o1' })).toBe('not_held')
    expect(W.cust().pointsBalance).toBe(100)
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
  })

  it('a release can NEVER run after a consume (succeeded then canceled/expired out of order)', async () => {
    const m = await hold()
    W.heldOrder('o1', 15)
    await m.consumeHeldPoints(W.client, { orderId: 'o1' })
    expect(await m.releaseHeldPoints(W.client, { orderId: 'o1' })).toBe('not_held')
    expect(W.cust().pointsBalance).toBe(85)
  })

  it('release THEN consume (ghost / late payment): re-consumed once with a guarded decrement', async () => {
    const m = await hold()
    W.heldOrder('o1', 15)
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    expect(W.cust().pointsBalance).toBe(100)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('reconsumed')
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toEqual([expect.objectContaining({ orderId: 'o1', points: -15, sourceEventId: 'redeem:o1' })])
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('already')
    expect(W.cust().pointsBalance).toBe(85)
  })

  it('release then consume with an INSUFFICIENT balance: MONEY REVIEW, no write, never negative', async () => {
    const m = await hold()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.heldOrder('o1', 15)
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    W.cust().pointsBalance = 5                                   // spent elsewhere meanwhile
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('insufficient')
    expect(W.cust().pointsBalance).toBe(5)
    expect(W.rows('redeem')).toHaveLength(0)
    expect(err.mock.calls.some((c) => String(c[0]).includes('MONEY REVIEW'))).toBe(true)
    err.mockRestore()
  })

  it('LEGACY order (pre-R101: pointsRedeemed>0, no hold row): consumed once, idempotent', async () => {
    const m = await hold()
    W.legacyOrder('o1', 15)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('reconsumed')
    expect(W.cust().pointsBalance).toBe(85)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('already')
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toHaveLength(1)
  })

  it('an order without points is untouched by consume', async () => {
    const m = await hold()
    W.legacyOrder('o1', 0)
    expect(await m.consumeHeldPoints(W.client, { orderId: 'o1' })).toBe('none')
    expect(W.rows()).toHaveLength(0)
  })

  it('SWEEP: expired/cancelled/stale-awaiting holds released once; paid and fresh untouched; double sweep no-op', async () => {
    const m = await hold()
    const now = new Date()
    W.heldOrder('exp', 5, { status: 'expired' })
    W.heldOrder('can', 5, { status: 'cancelled' })
    W.heldOrder('old', 5, { status: 'awaiting_payment', createdAt: new Date(now.getTime() - 25 * HOUR) })
    W.heldOrder('new', 5, { status: 'awaiting_payment', createdAt: new Date(now.getTime() - 2 * HOUR) })
    W.heldOrder('rec', 5, { status: 'received', paymentStatus: 'paid' })
    expect(W.cust().pointsBalance).toBe(75)
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, now)
    expect(W.cust().pointsBalance).toBe(90)                      // exp + can + old returned
    expect(W.s.orders.get('old')!.status).toBe('expired')
    expect(W.s.orders.get('new')!.status).toBe('awaiting_payment')
    expect(W.rows('redeem_hold').map((r) => r.orderId).sort()).toEqual(['new', 'rec'])
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, now)
    expect(W.cust().pointsBalance).toBe(90)
    expect(W.rows('redeem_hold_released')).toHaveLength(3)
  })

  it('SWEEP (global scope) releases stale holds of every restaurant (a release returns no data)', async () => {
    const m = await hold()
    W.heldOrder('old', 5, { status: 'awaiting_payment', createdAt: new Date(Date.now() - 25 * HOUR) })
    W.heldOrder('other', 5, { status: 'awaiting_payment', restaurantId: 'rest2', createdAt: new Date(Date.now() - 25 * HOUR) })
    await m.sweepStaleHolds(W.client, { all: true }, new Date())
    expect(W.s.orders.get('old')!.status).toBe('expired')
    expect(W.s.orders.get('other')!.status).toBe('expired')
    expect(W.cust().pointsBalance).toBe(100)
  })

  it('SWEEP never expires an order that was paid in the meantime (CAS on status)', async () => {
    const m = await hold()
    W.heldOrder('old', 5, { status: 'awaiting_payment', createdAt: new Date(Date.now() - 25 * HOUR) })
    // Payment lands between the sweep's read and its CAS.
    const real = W.client.order.updateMany
    W.client.order.updateMany = async (a: Any) => { W.s.orders.get('old')!.status = 'received'; return real(a) }
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.s.orders.get('old')!.status).toBe('received')
    expect(W.rows('redeem_hold')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(95)
  })

  it('the lazy-expiry delay is ONE shared constant (24 h) used by the page and the sweep', async () => {
    const m = await hold()
    expect(m.AWAITING_PAYMENT_EXPIRY_MS).toBe(24 * HOUR)
    const page = readFileSync('app/[locale]/orders/page.tsx', 'utf8')
    expect(page).toContain('AWAITING_PAYMENT_EXPIRY_MS')
    expect(page).toContain('sweepStaleHolds')
    expect(page).not.toMatch(/24 \* 60 \* 60 \* 1000/)
  })
})

describe('R101 · webhook payment_intent.succeeded (route)', () => {
  it('paid → hold consumed exactly once, order revealed, balance not debited twice', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    const res = await fire('payment_intent.succeeded', pi('o1'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ order: 'paid' })
    expect(W.s.orders.get('o1')).toMatchObject({ paymentStatus: 'paid', status: 'received' })
    expect(W.rows('redeem')).toHaveLength(1)
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(85)
  })

  it('DUPLICATE succeeded webhook → no second write', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    await fire('payment_intent.succeeded', pi('o1'))
    const snap = JSON.stringify([W.s.txns, W.s.customers])
    const res = await fire('payment_intent.succeeded', pi('o1'))
    expect(await res.json()).toMatchObject({ noop: true })
    expect(JSON.stringify([W.s.txns, W.s.customers])).toBe(snap)
  })

  it('succeeded THEN canceled (out of order): nothing is released, points stay consumed', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    await fire('payment_intent.succeeded', pi('o1'))
    const res = await fire('payment_intent.canceled', pi('o1'))
    expect(res.status).toBe(200)
    expect(W.rows('redeem_hold_released')).toHaveLength(0)
    expect(W.rows('redeem')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(85)
  })

  it('a PI cancel NEVER releases points: /pay cancels the CURRENT PI on a retry, so release is left to the 24 h sweep', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    const res = await fire('payment_intent.canceled', pi('o1'))
    expect(res.status).toBe(200)
    expect(W.rows('redeem_hold')).toHaveLength(1)
    expect(W.s.orders.get('o1')!.status).toBe('awaiting_payment')
  })

  it('canceled/expired THEN succeeded (ghost): the captured discounted order consumes its points ONCE', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    const m = await hold()
    W.s.orders.get('o1')!.status = 'expired'
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })      // the sweep did this
    expect(W.cust().pointsBalance).toBe(100)
    const res = await fire('payment_intent.succeeded', pi('o1'))
    expect(await res.json()).toMatchObject({ order: 'expired_needs_reconciliation' })
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toHaveLength(1)
    // replayed ghost webhook → no second consumption
    await fire('payment_intent.succeeded', pi('o1'))
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toHaveLength(1)
  })

  it('ghost with an INSUFFICIENT balance: MONEY REVIEW, balance never negative, webhook still 200', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.heldOrder('o1', 15, { total: 10 })
    const m = await hold()
    W.s.orders.get('o1')!.status = 'expired'
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    W.cust().pointsBalance = 4
    const res = await fire('payment_intent.succeeded', pi('o1'))
    expect(res.status).toBe(200)
    expect(W.cust().pointsBalance).toBe(4)
    expect(W.rows('redeem')).toHaveLength(0)
    expect(err.mock.calls.some((c) => String(c[0]).includes('MONEY REVIEW'))).toBe(true)
    err.mockRestore()
  })

  it('currency other than eur → NOT confirmed, no consumption, 200', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.heldOrder('o1', 15, { total: 10 })
    const res = await fire('payment_intent.succeeded', pi('o1', { currency: 'usd' }))
    expect(res.status).toBe(200)
    expect(W.s.orders.get('o1')).toMatchObject({ paymentStatus: 'pending', status: 'awaiting_payment' })
    expect(W.rows('redeem_hold')).toHaveLength(1)
    expect(W.rows('redeem')).toHaveLength(0)
    expect(err.mock.calls.some((c) => String(c[0]).includes('MONEY REVIEW'))).toBe(true)
    err.mockRestore()
  })

  it('PARTIAL amount → NOT confirmed, hold kept', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    const res = await fire('payment_intent.succeeded', pi('o1', { amount_received: 400, amount: 400 }))
    expect(await res.json()).toMatchObject({ order: 'partial' })
    expect(W.rows('redeem_hold')).toHaveLength(1)
    expect(W.rows('redeem')).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(85)
  })

  it('LEGACY order (no hold row) paid → debited once, a replay changes nothing', async () => {
    W.legacyOrder('o1', 15, { total: 10 })
    await fire('payment_intent.succeeded', pi('o1'))
    expect(W.cust().pointsBalance).toBe(85)
    expect(W.rows('redeem')).toEqual([expect.objectContaining({ sourceEventId: 'redeem:o1', points: -15 })])
    await fire('payment_intent.succeeded', pi('o1'))
    expect(W.cust().pointsBalance).toBe(85)
  })

  it('an order without points never touches the ledger', async () => {
    W.legacyOrder('o1', 0, { total: 10 })
    await fire('payment_intent.succeeded', pi('o1'))
    expect(W.rows()).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(100)
  })
})

describe('R101 · refund of a ghost order restores only what was consumed', () => {
  const run = (orderId: string) => reconcileLoyaltyOnRefund(W.client as never, {
    orderId, chargeAmountCents: 1000, refunds: [{ id: 're_1', amountCents: 1000, createdUnix: 1 }],
  })

  it('points NEVER consumed (released hold, order paid out of band) → restores 0', async () => {
    const m = await hold()
    W.heldOrder('o1', 15, { total: 10 })
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    await run('o1')
    expect(W.rows('refund')).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(100)                     // no inflation
  })

  it('points consumed → refund restores them exactly as before (unchanged behaviour)', async () => {
    const m = await hold()
    W.heldOrder('o1', 15, { total: 10 })
    await m.consumeHeldPoints(W.client, { orderId: 'o1' })
    await run('o1')
    expect(W.rows('refund').map((r) => r.points)).toEqual([15])
    expect(W.cust().pointsBalance).toBe(100)
  })
})

describe('R101 · history / wallet ledger', () => {
  it('hides released holds, shows a live hold as a pending redeem, total follows', async () => {
    W.cust().pointsBalance = 5
    const add = (type: string, points: number, orderId: string | null, key: string | null) =>
      W.s.txns.push({ id: `lt${W.s.txns.length + 1}`, customerId: 'lc1', orderId, type, points, sourceEventId: key, createdAt: new Date() })
    add('earn', 10, null, null)
    add('redeem_hold_released', -4, 'oA', 'redeem:oA')
    add('redeem_hold', -5, 'oB', 'redeem:oB')
    const res = await historyGET(new NextRequest('https://app.grubano.com/api/loyalty/history?take=20'))
    const out = await res.json()
    expect(out.transactions.map((t: Any) => t.type).sort()).toEqual(['earn', 'redeem'])
    const pending = out.transactions.find((t: Any) => t.type === 'redeem')
    expect(pending).toMatchObject({ points: -5, pending: true })
    expect(out.total).toBe(2)
    // the displayed ledger sums to the balance
    expect(out.transactions.reduce((a: number, t: Any) => a + t.points, 0)).toBe(out.pointsBalance)
  })
})

describe('R101 · pinned wiring', () => {
  const src = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
  it('the old unconditional webhook debit is gone', () => {
    const s = src('app/api/webhooks/stripe/route.ts')
    expect(s).not.toMatch(/pointsBalance: \{ decrement: lo\.pointsRedeemed \}/)
    expect(s).toContain('consumeHeldPoints')
    expect(s).toMatch(/currency !== 'eur'/)
  })
  it('the order route no longer applies the credit with a bare order.update', () => {
    const s = src('app/api/orders/route.ts')
    expect(s).toContain('reservePointsForOrder')
    expect(s).toContain('sweepStaleHolds')
  })
  it('lib/refund.ts is untouched (sha256-pinned elsewhere) and /pay still creates PIs the same way', () => {
    expect(src('app/api/orders/[id]/pay/route.ts')).toContain('cancelIntent(existing.id)')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// Security-review fixes (P1-1, P1-2, P2-1, P2-2, P3-2, P3-5)
describe('R101 review · P1-1 the sweep is driven by LIVE holds (no starvation)', () => {
  it('a restaurant with 250 old expired/consumed orders still gets its ONE stale live hold released', async () => {
    const m = await hold()
    const past = new Date(Date.now() - 400 * HOUR)
    for (let i = 0; i < 250; i++) {
      const id = 'old' + i
      W.s.orders.set(id, { id, status: i % 2 ? 'expired' : 'cancelled', createdAt: past, total: 10, paymentStatus: 'pending', stripePaymentIntentId: null, pointsRedeemed: 5, loyaltyCreditCents: 25, consumerId: 'cust1', restaurantId: 'rest1', pointsEarned: 0 })
      W.s.txns.push({ id: 'x' + i, customerId: 'lc1', orderId: id, type: i % 2 ? 'redeem_hold_released' : 'redeem', points: -5, sourceEventId: 'redeem:' + id, createdAt: past })
    }
    W.heldOrder('stale', 5, { status: 'awaiting_payment', createdAt: new Date(Date.now() - 25 * HOUR) })
    const before = W.cust().pointsBalance
    await m.sweepStaleHolds(W.client, { all: true }, new Date())
    expect(W.s.orders.get('stale')!.status).toBe('expired')
    expect(W.rows('redeem_hold_released').filter((r) => r.orderId === 'stale')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(before + 5)
  })

  it('POST /api/orders sweeps BEFORE resolving the credit: points returned by the sweep count for the SAME order', async () => {
    W.heldOrder('stale1', 30, { status: 'expired' })
    W.cust().pointsBalance = 0                                   // everything the customer owns is in the stale hold
    const res = await createOrder(orderReq())
    const out = await res.json()
    expect(out.pointsRedeemed).toBe(15)                          // same cap as before; credit used the POST-sweep balance
    expect(W.rows('redeem_hold_released').map((r) => r.orderId)).toEqual(['stale1'])
    expect(W.cust().pointsBalance).toBe(30 - 15)
  })
})

describe('R101 review · P1-2 a PAID order is never expired nor has its hold released', () => {
  const old = () => new Date(Date.now() - 25 * HOUR)
  it('paid + awaiting_payment + 25 h → NOT expired, hold kept', async () => {
    const m = await hold()
    W.heldOrder('o1', 5, { status: 'awaiting_payment', paymentStatus: 'paid', createdAt: old() })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.s.orders.get('o1')!.status).toBe('awaiting_payment')
    expect(W.rows('redeem_hold')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(95)
  })
  it('NULL paymentStatus + 25 h → expired + released (the OR-null branch)', async () => {
    const m = await hold()
    W.heldOrder('o1', 5, { status: 'awaiting_payment', paymentStatus: null as unknown as string, createdAt: old() })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.s.orders.get('o1')!.status).toBe('expired')
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(100)
  })
  it("'pending' + 25 h → expired + released", async () => {
    const m = await hold()
    W.heldOrder('o1', 5, { status: 'awaiting_payment', paymentStatus: 'pending', createdAt: old() })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.s.orders.get('o1')!.status).toBe('expired')
    expect(W.cust().pointsBalance).toBe(100)
  })
  it('a paid-then-CANCELLED order does not get its points released by the sweep', async () => {
    const m = await hold()
    W.heldOrder('o1', 5, { status: 'cancelled', paymentStatus: 'paid' })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.rows('redeem_hold')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(95)
  })
  it('the restaurant orders page lazy expiry carries the same paymentStatus guard', () => {
    const page = readFileSync('app/[locale]/orders/page.tsx', 'utf8')
    expect(page).toContain('NOT_SETTLED_PAYMENT_WHERE')
  })
})

describe('R101 review · P2-1 a failed consumption is NOT swallowed on the main paid path', () => {
  it('consume throws → 500 (Stripe retries); the replay consumes exactly once and answers 200', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.heldOrder('o1', 15, { total: 10 })
    let n = 0
    W.s.txFail = () => (n++ === 0 ? new Error('db down') : null)  // non-transient: first transaction fails
    const first = await fire('payment_intent.succeeded', pi('o1'))
    expect(first.status).toBe(500)
    expect(W.s.orders.get('o1')).toMatchObject({ paymentStatus: 'paid' })
    expect(W.rows('redeem')).toHaveLength(0)
    const second = await fire('payment_intent.succeeded', pi('o1'))
    expect(second.status).toBe(200)
    expect(W.rows('redeem')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(85)
    expect(err.mock.calls.some((c) => String(c[0]).includes('[LOYALTY MISS]'))).toBe(true)
    err.mockRestore()
  })
})

describe('R101 review · P2-2 a refund that landed before the consumption is reconciled after it', () => {
  it('refund row exists, then the points are consumed → spent points restored proportionally, exactly once', async () => {
    W.heldOrder('o1', 15, { total: 10, status: 'received', paymentStatus: 'paid', stripePaymentIntentId: 'pi_o1' })
    other.refund.findMany.mockResolvedValue([{ stripeRefundId: 're_1', amountCents: 1000, status: 'succeeded', settledAt: new Date(), createdAt: new Date() }])
    await fire('payment_intent.succeeded', pi('o1'))             // paid replay → heal → consume → reconcile
    expect(W.rows('redeem')).toHaveLength(1)
    expect(W.rows('refund').map((r) => r.points)).toEqual([15])
    expect(W.cust().pointsBalance).toBe(100)
    await fire('payment_intent.succeeded', pi('o1'))
    expect(W.rows('refund')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(100)
  })
})

describe('R101 review · P3-2 release when the customer row is gone', () => {
  it('flips the hold to released, gives nothing back, logs once naming the order — never throws', async () => {
    const m = await hold()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.heldOrder('o1', 15)
    W.s.customers.length = 0
    expect(await m.releaseHeldPoints(W.client, { orderId: 'o1' })).toBe('released')
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(err.mock.calls.filter((c) => String(c[0]).includes('o1'))).toHaveLength(1)
    expect(await m.releaseHeldPoints(W.client, { orderId: 'o1' })).toBe('not_held')
    err.mockRestore()
  })
})

describe('R101 review · P3-5 the Mode-B gate script prices the spent side like the writer', () => {
  it('uses min(pointsRedeemed, consumed redeem rows) as the spent base', () => {
    const script = readFileSync('scripts/server/phase2-refund-gate.js', 'utf8')
    expect(script).toContain('consumedSpent')
    expect(script).not.toContain('targetFor(order.pointsRedeemed')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// Re-review fixes (P2-A global keyset sweep, P2-B ghost holds, P3-A comment)
describe('R101 re-review · P2-A the sweep is GLOBAL with a keyset cursor and a bounded scan', () => {
  const bulk = (n: number, restaurantId: string, prefix: string) => {
    const t0 = Date.now() - 400 * HOUR
    for (let i = 0; i < n; i++) {
      const id = `${prefix}${String(i).padStart(5, '0')}`
      const status = i % 2 ? 'expired' : 'awaiting_payment'
      W.s.orders.set(id, { id, status, createdAt: new Date(t0), total: 10, paymentStatus: 'pending', stripePaymentIntentId: null, pointsRedeemed: 1, loyaltyCreditCents: 5, consumerId: 'cust1', restaurantId, pointsEarned: 0 })
      // IDENTICAL createdAt on purpose: only the (createdAt, id) keyset keeps the scan total-ordered.
      W.s.txns.push({ id: `h${prefix}${String(i).padStart(5, '0')}`, customerId: 'lc1', orderId: id, type: 'redeem_hold', points: -1, sourceEventId: `redeem:${id}`, createdAt: new Date(t0) })
    }
  }

  it('1100 stale holds of OTHER restaurants + this restaurant\'s one: all released across calls, none skipped mid-scan, each call bounded', async () => {
    const m = await hold()
    bulk(1100, 'rest2', 'other')
    bulk(1, 'rest1', 'zmine')                                    // sorts last: only reachable by a correct cursor
    const first = await m.sweepStaleHolds(W.client, { all: true }, new Date())
    expect(first.released).toBeLessThanOrEqual(1000)             // bounded scan per call
    expect(first.released).toBeGreaterThan(0)
    const second = await m.sweepStaleHolds(W.client, { all: true }, new Date())
    expect(first.released + second.released).toBe(1101)
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(W.s.orders.get('zmine00000')!.status).toBe('expired')
  }, 30_000)

  it('the compatibility { restaurantId } scope only ACTS on that restaurant\'s orders', async () => {
    const m = await hold()
    W.heldOrder('mine', 5, { status: 'expired', restaurantId: 'rest1' })
    W.heldOrder('theirs', 5, { status: 'expired', restaurantId: 'rest2' })
    await m.sweepStaleHolds(W.client, { restaurantId: 'rest1' }, new Date())
    expect(W.rows('redeem_hold_released').map((r) => r.orderId)).toEqual(['mine'])
    expect(W.rows('redeem_hold').map((r) => r.orderId)).toEqual(['theirs'])
  })

  it('a hold whose ORDER ROW no longer exists is released', async () => {
    const m = await hold()
    W.heldOrder('gone', 5)
    W.s.orders.delete('gone')
    await m.sweepStaleHolds(W.client, { all: true }, new Date())
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(100)
  })

  it('the customer scope is keyset-paged too and still only touches that customer', async () => {
    const m = await hold()
    W.heldOrder('mine', 5, { status: 'expired' })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    expect(W.rows('redeem_hold')).toHaveLength(0)
  })

  it('the restaurant orders page calls the GLOBAL sweep (best-effort) and the module never pages with skip', () => {
    const page = readFileSync('app/[locale]/orders/page.tsx', 'utf8')
    expect(page).toMatch(/sweepStaleHolds\(prisma, \{ all: true \}\)/)
    const lib = readFileSync('lib/loyalty-hold.ts', 'utf8')
    expect(lib).not.toMatch(/\bskip:/)
  })
})

describe('R101 re-review · P2-B a settled ghost order never keeps a live hold', () => {
  const ghost = (over: Record<string, unknown>) => {
    W.heldOrder('o1', 15, { total: 10, status: 'expired', paymentStatus: 'pending' })   // hold still LIVE (sweep has not run)
    return fire('payment_intent.succeeded', pi('o1', over))
  }
  it('ghost with a PARTIAL capture → the hold is released before the order is marked reconcile_manual', async () => {
    const res = await ghost({ amount_received: 400, amount: 400 })
    expect(res.status).toBe(200)
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    expect(W.rows('redeem')).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(100)
    expect(W.s.orders.get('o1')!.paymentStatus).toBe('reconcile_manual')
  })
  it('ghost charged in a NON-EUR currency → released, not consumed', async () => {
    await ghost({ currency: 'usd' })
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(W.rows('redeem')).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(100)
  })
  it('ghost whose consumption FAILED → released best-effort, webhook still 200', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let n = 0
    W.s.txFail = () => (n++ === 0 ? new Error('db down') : null)  // the consumption flip fails, the release succeeds
    const res = await ghost({})
    expect(res.status).toBe(200)
    expect(W.rows('redeem_hold')).toHaveLength(0)
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    err.mockRestore()
  })
  it('ghost fully captured in EUR → consumed (not released) — unchanged', async () => {
    await ghost({})
    expect(W.rows('redeem')).toHaveLength(1)
    expect(W.rows('redeem_hold_released')).toHaveLength(0)
    expect(W.cust().pointsBalance).toBe(85)
  })
  it("the sweep releases a 'reconcile_manual' order's hold when no `redeem` row exists", async () => {
    const m = await hold()
    W.heldOrder('o1', 5, { status: 'expired', paymentStatus: 'reconcile_manual' })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.rows('redeem_hold_released')).toHaveLength(1)
    expect(W.cust().pointsBalance).toBe(100)
  })
  it("…and for 'refunded' too, but NEVER when a `redeem` row exists, and NEVER for 'paid'", async () => {
    const m = await hold()
    W.heldOrder('r1', 5, { status: 'expired', paymentStatus: 'refunded' })
    W.heldOrder('r2', 5, { status: 'expired', paymentStatus: 'refunded' })
    W.s.txns.push({ id: 'lt_x', customerId: 'lc1', orderId: 'r2', type: 'redeem', points: -5, sourceEventId: 'redeem-legacy:r2', createdAt: new Date() })
    W.heldOrder('p1', 5, { status: 'expired', paymentStatus: 'paid' })
    await m.sweepStaleHolds(W.client, { customerId: 'lc1' }, new Date())
    expect(W.rows('redeem_hold_released').map((r) => r.orderId)).toEqual(['r1'])
    expect(W.rows('redeem_hold').map((r) => r.orderId).sort()).toEqual(['p1', 'r2'])
  })
})

describe('R101 re-review · P3-A the consumption comment describes the strict behaviour', () => {
  it('no stale "a failure never fails the webhook" claim next to the main-path consumption', () => {
    const s = readFileSync('app/api/webhooks/stripe/route.ts', 'utf8')
    expect(s).not.toContain('Best-effort: a failure never fails the webhook (the money is already')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
describe('R102 · an uncovered loyalty discount is DURABLY recorded (never only a log line)', () => {
  beforeEach(() => {
    other.stripePaymentException.create.mockResolvedValue({ id: 'spe1' })
    other.stripePaymentException.updateMany.mockResolvedValue({ count: 1 })
  })

  it('main paid path, hold released then balance spent elsewhere → 200 + ONE durable row keyed by the order', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    W.heldOrder('o1', 15, { total: 10 })
    const m = await hold()
    W.s.orders.get('o1')!.status = 'cancelled'
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    W.cust().pointsBalance = 4
    const res = await fire('payment_intent.succeeded', pi('o1'))
    expect(res.status).toBe(200)
    expect(W.cust().pointsBalance).toBe(4)
    expect(other.stripePaymentException.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      eventId: 'loyalty_uncovered:o1', reason: 'loyalty_points_uncovered', targetType: 'order', targetId: 'o1',
      paymentIntentId: 'pi_o1', state: 'open', currency: 'eur',
    }) })
    err.mockRestore()
  })

  it('the durable row CANNOT be written on the strict path → 500 so Stripe redelivers (never a silent 200)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    other.stripePaymentException.create.mockRejectedValue(new Error('table missing'))
    W.heldOrder('o1', 15, { total: 10 })
    const m = await hold()
    W.s.orders.get('o1')!.status = 'cancelled'
    await m.releaseHeldPoints(W.client, { orderId: 'o1' })
    W.cust().pointsBalance = 4
    const res = await fire('payment_intent.succeeded', pi('o1'))
    expect(res.status).toBe(500)
    expect(W.cust().pointsBalance).toBe(4)
    err.mockRestore()
  })

  it('a COVERED consumption writes no exception row', async () => {
    W.heldOrder('o1', 15, { total: 10 })
    await fire('payment_intent.succeeded', pi('o1'))
    expect(other.stripePaymentException.create).not.toHaveBeenCalled()
  })
})

describe('R102 · dedicated sweep route + page flag (wiring)', () => {
  it('POST /api/loyalty/holds/sweep is fail-closed without CRON_SECRET and with a wrong bearer', async () => {
    const { POST } = await import('@/app/api/loyalty/holds/sweep/route')
    const saved = process.env.CRON_SECRET
    delete process.env.CRON_SECRET
    expect((await POST(new Request('http://x/api/loyalty/holds/sweep', { method: 'POST', headers: { authorization: 'Bearer ' } }))).status).toBe(401)
    process.env.CRON_SECRET = 's3cret'
    expect((await POST(new Request('http://x/api/loyalty/holds/sweep', { method: 'POST', headers: { authorization: 'Bearer nope' } }))).status).toBe(401)
    if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved
  })

  it('the orders page skips its GLOBAL sweep only when LOYALTY_HOLD_SWEEP_CRON is exactly "true"', () => {
    const src = readFileSync('app/[locale]/orders/page.tsx', 'utf8')
    expect(src).toMatch(/if \(process\.env\.LOYALTY_HOLD_SWEEP_CRON !== 'true'\) \{\s*try \{\s*await sweepStaleHolds\(prisma, \{ all: true \}\)/)
  })

  it('no app/api/cron directory is introduced (claims J-M54 pin stays true)', () => {
    expect(existsSync('app/api/cron')).toBe(false)
  })
})
