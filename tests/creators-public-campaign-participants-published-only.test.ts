import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── GET /api/creators/public/[slug] — campaign « participants » vs the publication rule ──
// The public creator page lists, under a live campaign, the establishments whose promotion
// is attached to it ({ id, name, city }). `servedAt` already applies the shared rule
// (lib/public-restaurant.isPubliclyListed, hotfix 2026-10-27) and the public promos feed
// was fixed to list published establishments only (c059573b). The participants list is
// the last sub-list of that page built from a Promotion → Brand → Restaurant path: an
// establishment under admin review, paused or archived must not be named there either.
//
// The real handler is executed. Prisma is an in-memory table that APPLIES the restaurant
// filter the handler asks for (equality on each key of `where.brand.restaurant`), so the
// test observes what the database would return. All fixtures are fictitious.

type Resto = { id: string; name: string; city: string; isActive: boolean; archivedAt: Date | null }
type Promo = { id: string; campaignId: string; active: boolean; brand: { restaurant: Resto } }
type FindManyArgs = {
  where?: { campaignId?: { in: string[] }; active?: boolean; brand?: { restaurant?: Record<string, unknown> } }
}

const { db, table } = vi.hoisted(() => ({
  table: { rows: [] as Promo[] },
  db: {
    creator:         { findFirst: vi.fn() },
    dishSale:        { groupBy: vi.fn() },
    creatorCampaign: { findMany: vi.fn() },
    promotion:       { findMany: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/creator-roles', () => ({ readCreatorRoles: vi.fn().mockResolvedValue({ isChef: true, isInfluencer: true }) }))
vi.mock('@/lib/creator-stars', () => ({ computeStarsForCreators: vi.fn().mockResolvedValue(new Map()) }))
vi.mock('@/lib/dish-sheet-db', () => ({ readDishSheets: vi.fn().mockResolvedValue(new Map()) }))
vi.mock('@/lib/dish-sheet', () => ({ publicFace: () => null }))

import { GET } from '@/app/api/creators/public/[slug]/route'

const resto = (id: string, isActive: boolean, archivedAt: Date | null = null): Resto =>
  ({ id, name: `Resto ${id}`, city: 'Testville', isActive, archivedAt })

const PUBLISHED = resto('r-published', true)
const IN_REVIEW = resto('r-review', false)
const PAUSED    = resto('r-paused', false)
const ARCHIVED  = resto('r-archived', true, new Date('2026-01-01T00:00:00Z'))

const UNPUBLISHED_NAMES = [IN_REVIEW, PAUSED, ARCHIVED].map(r => r.name)

function restaurantMatches(r: Resto, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true
  return Object.entries(where).every(([k, v]) => {
    if (!(k in r)) throw new Error(`where on a field the fixture does not model: ${k}`)
    const field = (r as Record<string, unknown>)[k]
    if (v === null) return field === null
    if (typeof v !== 'object') return field === v
    throw new Error(`unsupported where operator on ${k}: ${JSON.stringify(v)}`)
  })
}

beforeEach(() => {
  process.env.CREATOR_ENABLED = 'true'
  vi.clearAllMocks()
  db.creator.findFirst.mockResolvedValue({
    id: 'cr1', name: 'Chef Fictif', bio: null, followers: 10, verified: false,
    instagram: null, tiktok: null, youtube: null,
    referralCode: 'FICTIF', referralLinkSlug: 'fictif',
    dishes: [{ id: 'd1', name: 'Plat fictif', description: null, photo: null, cuisineType: 'test', adoptions: [] }],
  })
  db.dishSale.groupBy.mockResolvedValue([])
  db.creatorCampaign.findMany.mockResolvedValue([{
    id: 'camp1', creatorDishId: 'd1', message: 'Campagne fictive', suggestedDiscountPct: 10,
    endDate: new Date(Date.now() + 86_400_000),
  }])
  table.rows = [
    { id: 'p1', campaignId: 'camp1', active: true, brand: { restaurant: PUBLISHED } },
    { id: 'p2', campaignId: 'camp1', active: true, brand: { restaurant: IN_REVIEW } },
    { id: 'p3', campaignId: 'camp1', active: true, brand: { restaurant: PAUSED } },
    { id: 'p4', campaignId: 'camp1', active: true, brand: { restaurant: ARCHIVED } },
  ]
  db.promotion.findMany.mockImplementation(async (args: FindManyArgs) => {
    const w = args?.where ?? {}
    return table.rows.filter(p =>
      (!w.campaignId || w.campaignId.in.includes(p.campaignId)) &&
      (w.active === undefined || p.active === w.active) &&
      restaurantMatches(p.brand.restaurant, w.brand?.restaurant),
    )
  })
})
afterEach(() => { delete process.env.CREATOR_ENABLED })

const get = () => GET(new Request('https://grubano.com/api/creators/public/fictif'), { params: { slug: 'fictif' } })

describe('campaign participants follow the publication rule', () => {
  it('names the PUBLISHED participant and none of the unpublished ones', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    const out = await res.json()
    const campaign = out.recipes[0].campaign
    expect(campaign).not.toBeNull()
    expect(campaign.participants.map((p: { id: string }) => p.id)).toEqual([PUBLISHED.id])
    const raw = JSON.stringify(out)
    for (const name of UNPUBLISHED_NAMES) expect(raw, `public payload names « ${name} »`).not.toContain(name)
    for (const id of [IN_REVIEW.id, PAUSED.id, ARCHIVED.id]) expect(raw).not.toContain(id)
  })

  it('a campaign whose only participants are unpublished shows an empty list, not their names', async () => {
    table.rows = table.rows.filter(p => p.brand.restaurant.id !== PUBLISHED.id)
    const out = await (await get()).json()
    expect(out.recipes[0].campaign.participants).toEqual([])
  })
})
