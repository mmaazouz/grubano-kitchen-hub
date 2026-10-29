import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { Prisma } from '@prisma/client'

// ── AUDIT M5 / agent 2 — PATCH /api/orders/[id]/status is a COMPARE-AND-SET ─────────────────────
//
// The route reads the order, checks the transition table against the status it READ, then writes
// `{ status }` keyed on the id alone. Two requests that read the same snapshot both pass the table and
// both write: the state machine is enforced on a stale read (TOCTOU). The concrete money effect is the
// loyalty EARN — it runs after the write, guarded only by a `findFirst('earn')` that both losers also
// pass, and `LoyaltyTransaction` has no unique key on (orderId, type) (sourceEventId is NULL for an
// earn, and InnoDB never dedupes NULLs). A double-click on « Remise au client » therefore credited the
// customer TWICE (1 pt = 1 € spent; 100 pts = 5,00 € of Grubano-financed credit).
//
// The DB model here is deliberately faithful to Prisma: `order.update` honours a `where.status` the
// way InnoDB does (no match → P2025), and a `where` carrying only the id always matches. The barrier
// on `findUnique` makes both requests read the SAME snapshot before either writes — exactly the window
// a real double-click opens, made deterministic.

const { db, getToken, resolveScope, sendEmail, alerts, claimEmails, state, barrier } = vi.hoisted(() => {
  const state = {
    status: 'ready' as string,
    earnRows: 0,
    balanceIncrements: [] as number[],
    deliveredAtWrites: 0,
    claimsCreated: 0,
  }
  // `armed` = how many reads still have to meet at the barrier; later reads (e.g. lib/claims reading
  // the order inside the cancellation transaction) pass straight through.
  const barrier = { waiting: [] as Array<() => void>, size: 2, armed: 2 }
  const P2025 = () => new Prisma.PrismaClientKnownRequestError('Record to update not found.', { code: 'P2025', clientVersion: 'test' })
  const snapshot = () => ({
    id: 'o1', status: state.status, restaurantId: 'r1', consumerId: 'c1',
    paymentStatus: 'paid', total: 25, pointsEarned: 25, fulfillmentType: 'pickup', deliveredAt: null,
  })
  const db = {
    order: {
      // Both concurrent requests block here until the other one has issued its read, then both get
      // the SAME snapshot — a faithful model of two reads that both complete before either write.
      findUnique: vi.fn(() => new Promise((resolve) => {
        if (barrier.armed <= 0) { resolve(snapshot()); return }
        barrier.armed--
        barrier.waiting.push(() => resolve(snapshot()))
        if (barrier.waiting.length >= barrier.size) {
          const w = barrier.waiting; barrier.waiting = []; w.forEach((r) => r())
        }
      })),
      update: vi.fn(async ({ where, data }: { where: { id: string; status?: string }; data: { status: string; deliveredAt?: Date } }) => {
        if (where.status !== undefined && where.status !== state.status) throw P2025()
        state.status = data.status
        if (data.deliveredAt) state.deliveredAtWrites++
        return { id: where.id, status: data.status, updatedAt: new Date('2026-10-29T10:00:00Z') }
      }),
    },
    loyaltyTransaction: {
      findFirst: vi.fn(async ({ where }: { where: { type: string } }) => (where.type === 'earn' && state.earnRows > 0 ? { id: 'earn' } : null)),
      findMany:  vi.fn(async () => []),
      create:    vi.fn(async () => { state.earnRows++; return { id: `earn${state.earnRows}` } }),
    },
    loyaltyCustomer: {
      upsert: vi.fn(async () => ({ id: 'lc1' })),
      update: vi.fn(async ({ data }: { data: { pointsBalance: { increment: number } } }) => { state.balanceIncrements.push(data.pointsBalance.increment); return {} }),
      findUnique: vi.fn(async () => null),
    },
    claim:       { create: vi.fn(async () => { state.claimsCreated++; return { id: `cl${state.claimsCreated}` } }) },
    refund:      { findMany: vi.fn(async () => []) },
    ledgerEntry: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    operator:    { findUnique: vi.fn(async () => ({ email: 'c1@example.test', name: 'Client' })) },
    restaurant:  { findUnique: vi.fn(async () => ({ name: 'Resto' })) },
    $queryRawUnsafe: vi.fn(async () => [{ recoveryOffsetPoints: 0 }]),
    $transaction: vi.fn(),
  }
  return {
    db, state, barrier,
    getToken: vi.fn(), resolveScope: vi.fn(), sendEmail: vi.fn(),
    alerts: { sendAdminMoneyReviewAlert: vi.fn(async () => ({ status: 'sent' })), sendAdminPaidCancellationAlert: vi.fn(async () => ({ status: 'sent' })) },
    claimEmails: { sendOrderCancelledPaidEmail: vi.fn(async () => ({ status: 'sent' })), sendOrderCancelledPaidOffEmail: vi.fn(async () => ({ status: 'sent' })) },
  }
})
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth/jwt', () => ({ getToken }))
vi.mock('@/lib/establishment-scope', () => ({ resolveEstablishmentScope: resolveScope }))
vi.mock('@/lib/transactional-emails', () => ({ sendOrderStatusEmail: sendEmail }))
vi.mock('@/lib/admin-alerts', () => alerts)
vi.mock('@/lib/claim-emails', () => claimEmails)

import { PATCH } from '@/app/api/orders/[id]/status/route'

const patch = (status: string) =>
  PATCH(
    new NextRequest('http://x/api/orders/o1/status', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }),
    }),
    { params: { id: 'o1' } },
  )

beforeEach(() => {
  vi.clearAllMocks()
  state.status = 'ready'; state.earnRows = 0; state.balanceIncrements = []; state.deliveredAtWrites = 0; state.claimsCreated = 0
  barrier.waiting = []; barrier.size = 2; barrier.armed = 2
  getToken.mockResolvedValue({ role: 'restaurant' })
  resolveScope.mockResolvedValue({ ok: true, operatorId: 'op1', role: 'restaurant', ownedIds: ['r1'], restaurantId: 'r1' })
  sendEmail.mockResolvedValue({ status: 'sent' })
  // Interactive transactions run against the same stateful db (tx = db), array form supported.
  db.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === 'function' ? (arg as (tx: typeof db) => Promise<unknown>)(db) : Promise.all(arg as Promise<unknown>[]))
})

describe('double « Remise au client » (ready → delivered ×2, same snapshot)', () => {
  it('exactly ONE transition wins, the other gets 409, and the loyalty earn is credited ONCE', async () => {
    const [a, b] = await Promise.all([patch('delivered'), patch('delivered')])
    // Money truth FIRST: one earn row, one balance increment of pointsEarned (25 pts for 25 €), one anchor.
    expect(state.balanceIncrements).toEqual([25])
    expect(state.earnRows).toBe(1)
    expect(state.deliveredAtWrites).toBe(1)
    const codes = [a.status, b.status].sort()
    expect(codes).toEqual([200, 409])
    // The write is a compare-and-set on the status that was read.
    expect(db.order.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'o1', status: 'ready' } }))
    const loser = a.status === 409 ? a : b
    expect(await loser.json()).toMatchObject({ code: 'stale_transition' })
  })
})

describe('ready → delivered racing ready → cancelled on a PAID order', () => {
  it('the two outcomes are exclusive: no order is both earned-for and cancelled-with-a-system-claim', async () => {
    vi.stubEnv('CLAIMS_ENABLED', 'true')
    vi.stubEnv('CLAIMS_WINDOW_UNTIL', new Date(Date.now() + 15 * 60 * 1000).toISOString())
    try {
      const [d, c] = await Promise.all([patch('delivered'), patch('cancelled')])
      expect([d.status, c.status].sort()).toEqual([200, 409])
      if (d.status === 200) {
        expect(state.status).toBe('delivered')
        expect(state.earnRows).toBe(1)
        expect(state.claimsCreated).toBe(0)
        expect(alerts.sendAdminPaidCancellationAlert).not.toHaveBeenCalled()
      } else {
        expect(state.status).toBe('cancelled')
        expect(state.earnRows).toBe(0)
        expect(state.claimsCreated).toBe(1)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('sequential replay stays as before (no regression on the single-request path)', () => {
  it('a lone ready → delivered still answers 200 and earns once; a second one is refused by the table (422)', async () => {
    barrier.armed = 0
    const first = await patch('delivered')
    expect(first.status).toBe(200)
    expect(state.earnRows).toBe(1)
    const second = await patch('delivered')
    expect(second.status).toBe(422)
    expect(state.earnRows).toBe(1)
  })
})
