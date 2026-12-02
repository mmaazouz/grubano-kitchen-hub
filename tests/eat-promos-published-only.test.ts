import { describe, it, expect, beforeEach, vi } from 'vitest'

// GET /api/eat/promos is PUBLIC (no session). It must only list PUBLISHED
// establishments (isActive && !archivedAt — the same barrier as the public
// catalogue, lib/public-restaurant.isPubliclyListed). An establishment under
// admin review or paused must not appear with its id, name, city and photo, and
// its promotions must not inflate the home banner figures either.
//
// The real handler is executed. Prisma is replaced by an in-memory table that
// APPLIES the restaurant filter the handler asks for (equality on each key of
// `where.brand.restaurant`), so the test observes what the database would
// return, not the shape of the query. All fixtures are fictitious.

type Resto = {
  id: string; name: string; city: string; coverPhoto: string | null; logo: string | null
  isActive: boolean; archivedAt: Date | null
}
type Promo = {
  id: string; name: string; type: 'percent' | 'fixed'; discount: number; conditions: unknown
  brand: { restaurant: Resto }
}
type FindManyArgs = { where?: { brand?: { restaurant?: Record<string, unknown> } } }

const { db, table } = vi.hoisted(() => ({
  table: { rows: [] as Promo[] },
  db: { promotion: { findMany: vi.fn() } },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))

import { GET } from '@/app/api/eat/promos/route'

const resto = (id: string, isActive: boolean, archivedAt: Date | null = null): Resto =>
  ({ id, name: `Resto ${id}`, city: 'Testville', coverPhoto: null, logo: null, isActive, archivedAt })
const promo = (id: string, r: Resto, type: 'percent' | 'fixed', discount: number): Promo =>
  ({ id, name: `Promo ${id}`, type, discount, conditions: {}, brand: { restaurant: r } })

const PUBLISHED = resto('r-published', true)
const IN_REVIEW = resto('r-review', false)
const ARCHIVED  = resto('r-archived', true, new Date('2026-01-01T00:00:00Z'))

beforeEach(() => {
  table.rows = [
    promo('p1', PUBLISHED, 'percent', 10),
    promo('p2', IN_REVIEW, 'percent', 40),
    promo('p3', ARCHIVED, 'fixed', 9),
  ]
  db.promotion.findMany.mockImplementation(async (args: FindManyArgs) => {
    const filter = args?.where?.brand?.restaurant ?? {}
    return table.rows
      .filter(p => Object.entries(filter).every(([k, v]) => (p.brand.restaurant as Record<string, unknown>)[k] === v))
      .map(p => {
        const r = p.brand.restaurant
        return {
          id: p.id, name: p.name, type: p.type, discount: p.discount, conditions: p.conditions,
          brand: { restaurant: { id: r.id, name: r.name, city: r.city, coverPhoto: r.coverPhoto, logo: r.logo } },
        }
      })
  })
})

describe('GET /api/eat/promos — published establishments only', () => {
  it('never lists an unpublished or archived establishment', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.restaurants.map((r: { id: string }) => r.id)).toEqual(['r-published'])
  })

  it('does not let an unpublished establishment drive the banner figures', async () => {
    const body = await (await GET()).json()
    expect(body.totalPromos).toBe(1)
    expect(body.maxPercent).toBe(10)
    expect(body.bestFixed).toBe(0)
  })

  it('positive control: a published establishment with a promotion keeps its display fields', async () => {
    const body = await (await GET()).json()
    expect(body.restaurants[0]).toMatchObject({ id: 'r-published', name: 'Resto r-published', city: 'Testville', promoCount: 1 })
    expect(body.restaurants[0].promo).toMatchObject({ id: 'p1', type: 'percent', discount: 10 })
  })
})
