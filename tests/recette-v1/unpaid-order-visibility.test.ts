import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── RECETTE V1 · R-P1 — AN UNPAID ORDER IS VISIBLE ONLY BY ITS OWN URL ───────────────────────────────
//
// Without a card payment, a recette order stays `awaiting_payment` (only the Stripe webhook moves it to
// `received`). The manual protocol checks in a browser that such an order is absent from the consumer's
// history and from the restaurant's order screen. Both lists are built by ONE query each; this suite
// executes the real code and reads the query it sends:
//   • GET /api/eat/orders (consumer history): owner = token.sub, statuses = the six paid/terminal ones;
//   • lib/orders-feed buildOrderViews (restaurant /orders page + GET /api/orders/live): scoped to the
//     establishment, `awaiting_payment` and `expired` excluded.
// POSITIVE CONTROL: a paid order (`received`) IS in both lists' status filters, so an empty list in the
// recette cannot be mistaken for "the filter works".

const { db, getTokenMock } = vi.hoisted(() => ({
  db: {
    order:       { findMany: vi.fn() },
    reservation: { findMany: vi.fn() },
    tableTicket: { findMany: vi.fn() },
    menuItem:    { findMany: vi.fn() },
    operator:    { findMany: vi.fn() },
  },
  getTokenMock: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth/jwt', () => ({ getToken: getTokenMock }))

import { GET as historyGET } from '@/app/api/eat/orders/route'
import { buildOrderViews, HIDDEN_ORDER_STATUSES } from '@/lib/orders-feed'

const UNPAID = ['awaiting_payment', 'expired']
const VISIBLE = ['received', 'preparing', 'ready', 'picked_up', 'delivered', 'cancelled']

beforeEach(() => {
  vi.clearAllMocks()
  db.order.findMany.mockResolvedValue([])
  db.reservation.findMany.mockResolvedValue([])
  db.tableTicket.findMany.mockResolvedValue([])
  db.menuItem.findMany.mockResolvedValue([])
  db.operator.findMany.mockResolvedValue([])
})

describe('[R-P1] consumer history GET /api/eat/orders', () => {
  it('no session → 401, no query', async () => {
    getTokenMock.mockResolvedValue(null)
    const res = await historyGET(new NextRequest('http://x/api/eat/orders'))
    expect(res.status).toBe(401)
    expect(db.order.findMany).not.toHaveBeenCalled()
  })

  it('the query is owner-scoped and lists paid/terminal statuses only (unpaid excluded)', async () => {
    getTokenMock.mockResolvedValue({ sub: 'op-A', role: 'consumer' })
    const res = await historyGET(new NextRequest('http://x/api/eat/orders'))
    expect(res.status).toBe(200)
    const where = db.order.findMany.mock.calls[0][0].where
    expect(where.consumerId).toBe('op-A')
    expect([...where.status.in].sort()).toEqual([...VISIBLE].sort())
    for (const s of UNPAID) expect(where.status.in).not.toContain(s)
  })

  it('no client parameter widens the filter (status / consumerId in the query string are ignored)', async () => {
    getTokenMock.mockResolvedValue({ sub: 'op-B', role: 'consumer' })
    await historyGET(new NextRequest('http://x/api/eat/orders?status=awaiting_payment&consumerId=op-A&all=1'))
    const where = db.order.findMany.mock.calls[0][0].where
    expect(where.consumerId).toBe('op-B')
    expect(where.status.in).not.toContain('awaiting_payment')
  })
})

describe('[R-P1] restaurant feed (lib/orders-feed — /orders page and /api/orders/live)', () => {
  it('the hidden set is exactly the two unpaid statuses', () => {
    expect([...HIDDEN_ORDER_STATUSES].sort()).toEqual([...UNPAID].sort())
  })

  it('the feed query is scoped to the establishment and excludes unpaid orders', async () => {
    await buildOrderViews({ restaurantId: 'r-QA', operatorId: 'op-R', locale: 'fr' })
    const where = db.order.findMany.mock.calls[0][0].where
    expect(where.restaurantId).toBe('r-QA')
    expect([...where.status.notIn].sort()).toEqual([...UNPAID].sort())
  })

  it('POSITIVE CONTROL — a paid order is not filtered out by either list', async () => {
    await buildOrderViews({ restaurantId: 'r-QA', operatorId: 'op-R', locale: 'fr' })
    expect(db.order.findMany.mock.calls[0][0].where.status.notIn).not.toContain('received')
    getTokenMock.mockResolvedValue({ sub: 'op-A', role: 'consumer' })
    await historyGET(new NextRequest('http://x/api/eat/orders'))
    expect(db.order.findMany.mock.calls[1][0].where.status.in).toContain('received')
  })
})
