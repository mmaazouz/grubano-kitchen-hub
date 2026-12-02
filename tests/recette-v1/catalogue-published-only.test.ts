import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── RECETTE V1 · R-D4 — NO QUERY PARAMETER CAN WIDEN THE PUBLIC CATALOGUE ────────────────────────────
//
// GET /api/restaurants is public and takes q, city, cuisine, category, sort, take, skip, lat, lng, limit.
// tests/catalogue-public-location-privacy.test.ts locks WHAT a card contains. This suite locks WHICH
// establishments can be listed: it executes the real handler over a grid of parameter combinations —
// both branches (legacy and geo), hostile values included — and reads every Prisma query it sends. The
// publication gate (isActive true AND archivedAt null) must sit at the TOP level of every `where`, so a
// text filter (`OR`) can only narrow it, and the page size must stay bounded.
//
// The recette's manual R-D1 (« listing sans adresse ») then only has to confirm the deployed build.

const { db } = vi.hoisted(() => ({
  db: {
    restaurant: { findMany: vi.fn(), count: vi.fn() },
    review:     { groupBy: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))

import { GET as LIST } from '@/app/api/restaurants/route'

const GEO = { lat: '48.8566', lng: '2.3522' } // a public city-centre point, not a person
const HOSTILE = [
  ["q with an OR-looking payload", { q: "x' OR isActive=false --" }],
  ['q as JSON', { q: '{"isActive":false}' }],
  ['unknown publication params', { isActive: 'false', archived: '1', includeUnpublished: 'true', status: 'all' }],
  ['huge take', { take: '100000' }],
  ['huge geo limit', { ...GEO, limit: '100000' }],
] as const

const GRID: Array<[string, Record<string, string>]> = [
  ['no params', {}],
  ['q', { q: 'pasta' }],
  ['city', { city: 'Villefictive' }],
  ['cuisine', { cuisine: 'italien' }],
  ['category', { category: 'bowl' }],
  ['sort delivery', { sort: 'delivery' }],
  ['sort rating (legacy value)', { sort: 'rating' }],
  ['take/skip', { take: '5', skip: '10' }],
  ['geo', { ...GEO }],
  ['geo + q + city', { ...GEO, q: 'pasta', city: 'Villefictive' }],
  ['geo, invalid lat (falls back to legacy)', { lat: 'abc', lng: '2.35' }],
  ['geo, only lat (falls back to legacy)', { lat: '48.85' }],
  ...HOSTILE.map(([l, p]) => [`hostile: ${l}`, p as Record<string, string>] as [string, Record<string, string>]),
]

const call = (params: Record<string, string>) => {
  const u = new URL('http://localhost/api/restaurants')
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  return LIST(new Request(u))
}

beforeEach(() => {
  vi.clearAllMocks()
  db.restaurant.findMany.mockResolvedValue([])
  db.restaurant.count.mockResolvedValue(0)
  db.review.groupBy.mockResolvedValue([])
})

describe('[R-D4] every listing query carries the publication gate at its top level', () => {
  it.each(GRID)('%s', async (_label, params) => {
    const res = await call(params)
    expect(res.status).toBe(200)
    const queries = [...db.restaurant.findMany.mock.calls, ...db.restaurant.count.mock.calls].map((c) => c[0])
    expect(queries.length).toBeGreaterThan(0)
    for (const q of queries) {
      expect(q.where.isActive).toBe(true)
      expect(q.where.archivedAt).toBeNull()
      // no NOT/AND wrapper can re-scope the gate; a text filter lives in OR next to it
      expect(q.where).not.toHaveProperty('NOT')
      expect(q.where).not.toHaveProperty('AND')
      if (q.where.OR) for (const branch of q.where.OR) {
        expect(branch).not.toHaveProperty('isActive')
        expect(branch).not.toHaveProperty('archivedAt')
      }
    }
  })
})

describe('[R-D4] page size is bounded', () => {
  it('legacy branch: take is capped at 50', async () => {
    await call({ take: '100000' })
    expect(db.restaurant.findMany.mock.calls[0][0].take).toBe(50)
  })

  it('geo branch: at most 60 cards are returned whatever `limit` says', async () => {
    db.restaurant.findMany.mockResolvedValue(
      Array.from({ length: 80 }, (_, i) => ({
        id: `r${i}`, name: `Fictif ${i}`, coverPhoto: null, logo: null, cuisine: [], rating: 0, reviewCount: 0,
        deliveryTime: 20, minOrder: 0, deliveryFee: 0, deliveryEnabled: false, city: 'Villefictive',
        lat: 48.8566, lng: 2.3522,
      })),
    )
    const res = await call({ ...GEO, limit: '100000' })
    const body = await res.json()
    expect(Array.isArray(body.restaurants)).toBe(true)
    expect(body.restaurants.length).toBeLessThanOrEqual(60)
  })
})

describe('[R-D4] POSITIVE CONTROL — the filters do reach the query', () => {
  it('q becomes an OR on name/description/city, city a contains filter', async () => {
    await call({ q: 'pasta', city: 'Villefictive' })
    const where = db.restaurant.findMany.mock.calls[0][0].where
    expect(where.city).toEqual({ contains: 'Villefictive' })
    expect(where.OR).toEqual([
      { name: { contains: 'pasta' } }, { description: { contains: 'pasta' } }, { city: { contains: 'pasta' } },
    ])
  })
})
