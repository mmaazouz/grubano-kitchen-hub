import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── PRIVACY hotfix (2026-10-27) — no private location on the public catalogue ──
// Reported: « exposition potentielle d'adresse privée dans le catalogue staging ».
// The public catalogue served, for EVERY published establishment, the street line
// + housenumber-precise coordinates in the LISTING (no consumer reads them there),
// and served them in the DETAIL and on the creator page « servi chez » list even
// for establishments that are NOT published (onboarding under admin review,
// paused, archived). Whatever an operator typed as « restaurant address » — a
// home address included — was therefore harvestable by anyone.
//
// These tests EXECUTE the real route handlers (only Prisma / NextAuth and the
// unrelated side libs are mocked). Every fixture is manifestly fictitious.
//
// Locked properties:
//   1. GET /api/restaurants (both branches): a card carries EXACTLY the
//      whitelisted fields — never address / lat / lng / internal flags — even if
//      the DB row handed to the route carries them; the legacy branch does not
//      even load them; distanceKm is still computed server-side.
//   2. GET /api/restaurants/:id: a PUBLISHED establishment keeps its pickup
//      destination (address + lat/lng — click & collect intact); an UNPUBLISHED
//      one keeps its menu (dine-in QR, admin preview) but exposes no location.
//   3. GET /api/creators/public/:slug: `servedAt` lists published establishments
//      only — an unpublished or archived one leaks neither name nor coordinates.

const { db } = vi.hoisted(() => ({
  db: {
    restaurant:      { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    review:          { groupBy: vi.fn() },
    dishAdoption:    { findMany: vi.fn() },
    restaurantTable: { count: vi.fn() },
    creator:         { findFirst: vi.fn() },
    dishSale:        { groupBy: vi.fn() },
    creatorCampaign: { findMany: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
// Detail-route side libs, unrelated to location (same stubs as
// tests/restaurant-fulfillment-display.test.ts).
vi.mock('@/lib/opening-hours', () => ({
  publicHoursSummary: vi.fn().mockResolvedValue({
    hoursConfigured: false, isOpenNow: null, nextOpening: null, weeklyHours: [], currentClosure: null,
  }),
}))
vi.mock('@/lib/promotions', () => ({
  fetchActivePromotions: vi.fn().mockResolvedValue([]),
  evaluatePromotion: vi.fn().mockReturnValue(0),
  round2: (n: number) => Math.round(n * 100) / 100,
}))
vi.mock('@/lib/tips', () => ({ isTipsEnabled: () => false }))
// Creator-route side libs (same stubs as tests/creators-public-roles.test.ts).
vi.mock('@/lib/creator-roles', () => ({ readCreatorRoles: vi.fn().mockResolvedValue({ isChef: true, isInfluencer: true }) }))
vi.mock('@/lib/creator-stars', () => ({ computeStarsForCreators: vi.fn().mockResolvedValue(new Map()) }))
vi.mock('@/lib/dish-sheet-db', () => ({ readDishSheets: vi.fn().mockResolvedValue(new Map()) }))
vi.mock('@/lib/dish-sheet', () => ({ publicFace: () => null }))
// ⚠️ NOT mocked: lib/public-restaurant (the whitelist under test), lib/review-stats
// (real honestRating over the mocked groupBy), lib/geocode (real haversineKm).

import { GET as LIST } from '@/app/api/restaurants/route'
import { GET as DETAIL } from '@/app/api/restaurants/[id]/route'
import { GET as CREATOR } from '@/app/api/creators/public/[slug]/route'

// ── Manifestly fictitious sentinels (ocean coordinates, placeholder street) ──
const PRIVATE_STREET = "1 rue de l'Exemple, 00000 Testville"
const PRIVATE_LAT = 0.123456
const PRIVATE_LNG = 0.654321
// Other internal columns a too-wide query could hand to the serializer.
const INTERNAL = {
  operatorId: 'op-sentinel-internal',
  stripeAccountId: 'acct_sentinel_internal',
  pickupAddress: '2 impasse Sentinelle, 00000 Nullepart',
  pickupInstructions: 'sentinel-pickup-instructions',
}
const SENTINELS = [
  'Exemple', 'Testville', String(PRIVATE_LAT), String(PRIVATE_LNG),
  INTERNAL.operatorId, INTERNAL.stripeAccountId, 'Sentinelle', INTERNAL.pickupInstructions,
]

const expectNoSentinel = (body: unknown) => {
  const raw = JSON.stringify(body)
  for (const s of SENTINELS) expect(raw, `public payload leaks « ${s} »`).not.toContain(s)
}

const CARD_KEYS = [
  'city', 'coverPhoto', 'cuisine', 'deliveryEnabled', 'deliveryFee', 'deliveryTime',
  'distanceKm', 'id', 'logo', 'minOrder', 'name', 'rating', 'reviewCount',
].sort()

// A DB row as wide as it can be: what the route would see if its select drifted.
const dbRow = (over: Record<string, unknown> = {}) => ({
  id: 'r-pub', name: 'Bistrot Fictif', coverPhoto: null, logo: null,
  cuisine: ['test'], rating: 4.5, reviewCount: 0, deliveryTime: 25, minOrder: 10,
  deliveryFee: 1.99, deliveryEnabled: false, city: 'Villefictive', // public: the city
  address: PRIVATE_STREET, lat: PRIVATE_LAT, lng: PRIVATE_LNG,
  isActive: true, archivedAt: null,
  ...INTERNAL,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  db.review.groupBy.mockResolvedValue([])
  db.dishAdoption.findMany.mockResolvedValue([])
  db.restaurantTable.count.mockResolvedValue(0)
  db.dishSale.groupBy.mockResolvedValue([])
  db.creatorCampaign.findMany.mockResolvedValue([])
})

// ── 1. Listing ─────────────────────────────────────────────────────────────────
describe('GET /api/restaurants — a public card never carries a street or coordinates', () => {
  it('legacy branch: exact whitelist, nothing private even if the row carries it', async () => {
    db.restaurant.findMany.mockResolvedValue([dbRow()])
    db.restaurant.count.mockResolvedValue(1)
    const res = await LIST(new Request('https://app.grubano.test/api/restaurants?take=50'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.restaurants).toHaveLength(1)
    expect(Object.keys(body.restaurants[0]).sort()).toEqual(CARD_KEYS)
    expect(body.restaurants[0]).toMatchObject({ id: 'r-pub', city: 'Villefictive', distanceKm: null })
    expectNoSentinel(body)
  })

  it('legacy branch: the query does not even LOAD address / lat / lng (data minimisation)', async () => {
    db.restaurant.findMany.mockResolvedValue([])
    db.restaurant.count.mockResolvedValue(0)
    await LIST(new Request('https://app.grubano.test/api/restaurants'))
    const select = db.restaurant.findMany.mock.calls[0][0].select as Record<string, unknown>
    for (const k of ['address', 'lat', 'lng', 'isActive', 'pickupAddress', 'pickupInstructions', 'operatorId']) {
      expect(select, `listing select loads ${k}`).not.toHaveProperty(k)
    }
  })

  it('geo branch: distance still computed server-side, but no address / lat / lng on the card', async () => {
    db.restaurant.findMany.mockResolvedValue([
      dbRow(),
      dbRow({ id: 'r-nocoords', lat: null, lng: null }),
    ])
    // The consumer's OWN position (echoed back to them as userLocation) — distinct
    // from the establishment's coordinates, which must not appear.
    const res = await LIST(new Request('https://app.grubano.test/api/restaurants?lat=0.12&lng=0.65'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.restaurants.map((r: { id: string }) => r.id)).toEqual(['r-pub', 'r-nocoords'])
    for (const card of body.restaurants) expect(Object.keys(card).sort()).toEqual(CARD_KEYS)
    expect(typeof body.restaurants[0].distanceKm).toBe('number')
    expect(body.restaurants[0].distanceKm).toBeLessThan(1)
    expect(body.restaurants[1].distanceKm).toBeNull()
    expect(body.userLocation).toEqual({ lat: 0.12, lng: 0.65 })
    const select = db.restaurant.findMany.mock.calls[0][0].select as Record<string, unknown>
    expect(select).not.toHaveProperty('address')
    expectNoSentinel(body)
  })
})

// ── 2. Detail ──────────────────────────────────────────────────────────────────
const DETAIL_KEYS = [
  'address', 'city', 'coverPhoto', 'cuisine', 'deliveryFee', 'deliveryTime', 'description',
  'id', 'lat', 'lng', 'logo', 'minOrder', 'name', 'rating', 'reviewCount',
].sort()

const detailRow = (over: Record<string, unknown> = {}) => ({
  ...dbRow(),
  description: 'Cuisine fictive de test.',
  pickupEnabled: true,
  brands: [{
    id: 'b1', name: 'Marque Fictive',
    menuItems: [{
      id: 'm1', name: 'Plat Fictif', description: null, price: 10, comparePrice: null,
      category: 'Plats', calories: null, allergens: [], labels: [], photos: [], options: [],
      isPopular: false, prepTime: 10,
    }],
  }],
  ...over,
})

const getDetail = async (row: Record<string, unknown>) => {
  db.restaurant.findFirst.mockResolvedValue(row)
  const res = await DETAIL(new Request('https://app.grubano.test/api/restaurants/r-pub'), { params: { id: 'r-pub' } })
  return { status: res.status, body: await res.json() }
}

describe('GET /api/restaurants/:id — location only for a PUBLISHED establishment', () => {
  it('published: the pickup destination (address + coordinates) is served — click & collect intact', async () => {
    const { status, body } = await getDetail(detailRow())
    expect(status).toBe(200)
    expect(Object.keys(body.restaurant).sort()).toEqual(DETAIL_KEYS)
    expect(body.restaurant.address).toBe(PRIVATE_STREET)
    expect(body.restaurant.lat).toBe(PRIVATE_LAT)
    expect(body.restaurant.lng).toBe(PRIVATE_LNG)
  })

  it('unpublished (under admin review / paused): menu still readable, NO street, NO coordinates', async () => {
    const { status, body } = await getDetail(detailRow({ isActive: false }))
    expect(status).toBe(200)
    expect(Object.keys(body.restaurant).sort()).toEqual(DETAIL_KEYS)
    expect(body.restaurant).toMatchObject({ address: null, lat: null, lng: null })
    expect(body.itemCount).toBe(1)
    expect(body.menu[0].items[0].name).toBe('Plat Fictif')
    expectNoSentinel(body)
  })

  it('never serializes internal columns (operatorId, Stripe account, pickup instructions)', async () => {
    const { body } = await getDetail(detailRow())
    const raw = JSON.stringify(body)
    for (const s of Object.values(INTERNAL)) expect(raw).not.toContain(s)
  })
})

// ── 3. Creator page « servi chez » ─────────────────────────────────────────────
describe('GET /api/creators/public/:slug — servedAt lists published establishments only', () => {
  beforeEach(() => { process.env.CREATOR_ENABLED = 'true' })
  afterEach(() => { delete process.env.CREATOR_ENABLED })

  const resto = (over: Record<string, unknown>) => ({
    id: 'r-x', name: 'Resto', city: 'Villefictive', lat: null, lng: null,
    isActive: true, archivedAt: null, ...over,
  })
  const adoption = (id: string, restaurant: Record<string, unknown>) => ({
    id, menuItemId: `mi-${id}`, sellingPrice: 12, brand: { restaurant },
  })

  it('drops unpublished + archived establishments (name and coordinates), keeps the published one', async () => {
    db.creator.findFirst.mockResolvedValue({
      id: 'cr1', name: 'Chef Fictif', bio: null, followers: 0, verified: false,
      instagram: null, tiktok: null, youtube: null,
      referralCode: 'FICTIF', referralLinkSlug: 'fictif',
      dishes: [{
        id: 'd1', name: 'Recette Fictive', description: null, photo: null, cuisineType: 'test',
        adoptions: [
          adoption('a1', resto({ id: 'r-pub', name: 'Publie Fictif', lat: 1.5, lng: 2.5 })),
          adoption('a2', resto({ id: 'r-review', name: 'Exemple En Revue', lat: PRIVATE_LAT, lng: PRIVATE_LNG, isActive: false })),
          adoption('a3', resto({ id: 'r-archived', name: 'Exemple Archive', lat: PRIVATE_LAT, lng: PRIVATE_LNG, archivedAt: new Date('2026-09-01T00:00:00Z') })),
        ],
      }],
    })
    const res = await CREATOR(new Request('https://app.grubano.test/api/creators/public/fictif'), { params: { slug: 'fictif' } })
    expect(res.status).toBe(200)
    const body = await res.json()
    const servedAt = body.recipes[0].servedAt
    expect(servedAt.map((s: { id: string }) => s.id)).toEqual(['r-pub'])
    // Published one keeps what the /chef proximity sort needs, nothing more.
    expect(Object.keys(servedAt[0]).sort()).toEqual(['city', 'id', 'lat', 'lng', 'menuItemId', 'name', 'sellingPrice'])
    expect(servedAt[0]).toMatchObject({ lat: 1.5, lng: 2.5 })
    expect(body.recipes[0].restaurantsCount).toBe(1)
    expect(body.totalRestaurants).toBe(1)
    const raw = JSON.stringify(body)
    for (const s of ['r-review', 'r-archived', 'Exemple', String(PRIVATE_LAT), String(PRIVATE_LNG)]) {
      expect(raw, `creator page leaks « ${s} »`).not.toContain(s)
    }
  })
})
