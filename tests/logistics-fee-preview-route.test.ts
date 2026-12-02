import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// ── P4.3 ÉTAPE 5 — POST /api/logistics/fee-preview (cart display) ─────────────────────
// Flag OFF (default) → { enabled:false }, NO geocode, NO restaurant query → the cart keeps
// the flat fee (byte-identical). ON → distance fee via the SAME barème; FAIL-OPEN to flat.

const { db, feeLib, rl } = vi.hoisted(() => ({
  db:     { restaurant: { findFirst: vi.fn() } },
  feeLib: { isLogisticsDistanceFeeEnabled: vi.fn(), resolveDistanceDeliveryFee: vi.fn() },
  rl:     { rateLimit: vi.fn((): Response | null => null) },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/logistics-fee', () => ({
  isLogisticsDistanceFeeEnabled: feeLib.isLogisticsDistanceFeeEnabled,
  resolveDistanceDeliveryFee:    feeLib.resolveDistanceDeliveryFee,
}))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: rl.rateLimit }))

import { POST } from '@/app/api/logistics/fee-preview/route'

// P0-06 — rôle(s) ouvert(s) pour ces tests : la surface est désormais derrière un
// flag de rôle (404 OFF — prouvé par tests/role-locks.test.ts) ; ici on teste la
// logique métier, donc on ouvre le rôle explicitement.
beforeEach(() => { process.env.LOGISTICS_ENABLED = 'true' })
afterEach(() => { delete process.env.LOGISTICS_ENABLED })

const req = (body: unknown) => new NextRequest('http://x/api/logistics/fee-preview', {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
})

beforeEach(() => {
  vi.clearAllMocks()
  rl.rateLimit.mockReturnValue(null)
  feeLib.isLogisticsDistanceFeeEnabled.mockReturnValue(true)
  db.restaurant.findFirst.mockResolvedValue({ lat: 48.86, lng: 2.35, city: 'Paris', deliveryFee: 4.5 })
  feeLib.resolveDistanceDeliveryFee.mockResolvedValue({ feeCents: 300, distanceKm: 3, coords: { latitude: 48.88, longitude: 2.34 } })
})

it('flag OFF → { enabled:false }, NO geocode, NO restaurant query (byte-identical cart)', async () => {
  feeLib.isLogisticsDistanceFeeEnabled.mockReturnValue(false)
  const json = await (await POST(req({ restaurantId: 'r1', address: '12 rue X' }))).json()
  expect(json).toEqual({ enabled: false })
  expect(db.restaurant.findFirst).not.toHaveBeenCalled()
  expect(feeLib.resolveDistanceDeliveryFee).not.toHaveBeenCalled()
})

it('flag ON + geocode ok → { enabled:true, mode:distance, feeCents }', async () => {
  const json = await (await POST(req({ restaurantId: 'r1', address: '12 rue X' }))).json()
  expect(json).toEqual({ enabled: true, mode: 'distance', feeCents: 300 })
})

it('flag ON + geocode fails → FALL BACK to the flat fee (mode:flat)', async () => {
  feeLib.resolveDistanceDeliveryFee.mockResolvedValue(null)
  const json = await (await POST(req({ restaurantId: 'r1', address: '12 rue X' }))).json()
  expect(json).toEqual({ enabled: true, mode: 'flat', feeCents: 450 }) // round(4.5*100)
})

it('unknown restaurant → 404', async () => {
  db.restaurant.findFirst.mockResolvedValue(null)
  expect((await POST(req({ restaurantId: 'nope', address: '12 rue X' }))).status).toBe(404)
})

// Confidentiality (28/10) — the fee is 150 + 50 × km cents clamped to [199, 900]: one cent is
// ~20 m, so three probe addresses would locate the establishment. Only a PUBLISHED one (whose
// pickup address its public page already shows) may be quoted, exactly like POST /api/orders.
it('quotes only a publicly listed restaurant (isActive, not archived), like POST /api/orders', async () => {
  await POST(req({ restaurantId: 'r1', address: '12 rue X' }))
  expect(db.restaurant.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'r1', isActive: true, archivedAt: null },
  }))
})

it('paused or archived restaurant → the same 404 as an unknown one, no geocode, no fee', async () => {
  const rows = [
    { id: 'pub',      isActive: true,  archivedAt: null,       lat: 48.86, lng: 2.35, city: 'Paris', deliveryFee: 4.5 },
    { id: 'paused',   isActive: false, archivedAt: null,       lat: 48.86, lng: 2.35, city: 'Paris', deliveryFee: 4.5 },
    { id: 'archived', isActive: true,  archivedAt: new Date(), lat: 48.86, lng: 2.35, city: 'Paris', deliveryFee: 4.5 },
  ]
  // Prisma `where` equality on every key: a row is found only if it matches all of them.
  db.restaurant.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
    rows.find((r) => Object.entries(args.where).every(([k, v]) => (r as Record<string, unknown>)[k] === v)) ?? null)
  const unknown = await POST(req({ restaurantId: 'nope', address: '12 rue X' }))
  const unknownBody = await unknown.json()
  for (const id of ['paused', 'archived']) {
    const res = await POST(req({ restaurantId: id, address: '12 rue X' }))
    expect(res.status).toBe(unknown.status)
    expect(await res.json()).toEqual(unknownBody)
  }
  expect(feeLib.resolveDistanceDeliveryFee).not.toHaveBeenCalled()
  const pub = await POST(req({ restaurantId: 'pub', address: '12 rue X' }))
  expect(await pub.json()).toEqual({ enabled: true, mode: 'distance', feeCents: 300 })
})

it('invalid body → 400', async () => {
  expect((await POST(req({ restaurantId: '' }))).status).toBe(400)
})

it('rate-limited → returns the limiter response', async () => {
  const limited = new Response('slow down', { status: 429 })
  rl.rateLimit.mockReturnValue(limited)
  expect((await POST(req({ restaurantId: 'r1', address: '12 rue X' }))).status).toBe(429)
})
