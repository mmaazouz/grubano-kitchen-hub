import { it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { isPubliclyListed } from '@/lib/public-restaurant'

// ── Confidentiality (28/10) — POST /api/logistics/fee-preview vs the PUBLICATION rule ─────────
// The quote is 150 + 50 × km cents clamped to [199, 900] (one cent ≈ 20 m), so a quote is a
// location oracle: only an establishment whose pickup address is already public may be quoted.
// The route keeps its own inline Prisma `where`; this executes it over EVERY publication state
// (geocoded or not: distance AND flat paths) and compares the outcome with the exported decision
// lib/public-restaurant#isPubliclyListed — the rule the catalogue, the fiche (publicLocation) and
// the promos feed share. Either side drifting (a looser where, a wider isPubliclyListed) fails here.

type Row = {
  id: string; isActive: boolean; archivedAt: Date | null
  lat: number | null; lng: number | null; city: string; deliveryFee: number
}

const { db, feeLib, rl, store } = vi.hoisted(() => ({
  db:     { restaurant: { findFirst: vi.fn() } },
  feeLib: { isLogisticsDistanceFeeEnabled: vi.fn(), resolveDistanceDeliveryFee: vi.fn() },
  rl:     { rateLimit: vi.fn((): Response | null => null) },
  store:  { rows: [] as Row[] },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/logistics-fee', () => ({
  isLogisticsDistanceFeeEnabled: feeLib.isLogisticsDistanceFeeEnabled,
  resolveDistanceDeliveryFee:    feeLib.resolveDistanceDeliveryFee,
}))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: rl.rateLimit }))

import { POST } from '@/app/api/logistics/fee-preview/route'

// Prisma `where` semantics for the shapes a findFirst-by-id can use. Anything else THROWS, so a
// route rewritten with an operator this matcher does not model fails loudly instead of matching
// nothing (a guard that can match nothing passes green).
function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true
    if (!(k in row)) throw new Error(`where on a field the fixture does not model: ${k}`)
    const field = (row as Record<string, unknown>)[k]
    if (v === null) return field === null
    if (typeof v !== 'object') return field === v
    throw new Error(`unsupported where operator on ${k}: ${JSON.stringify(v)}`)
  })
}

const req = (restaurantId: string) => new NextRequest('http://x/api/logistics/fee-preview', {
  method: 'POST', body: JSON.stringify({ restaurantId, address: 'Adresse fictive' }),
  headers: { 'content-type': 'application/json' },
})

const ARCHIVED = new Date('2026-01-01T00:00:00Z')
const STATES: Row[] = []
for (const isActive of [true, false]) {
  for (const archivedAt of [null, ARCHIVED]) {
    for (const geocoded of [true, false]) {
      STATES.push({
        id: `r-${isActive ? 'on' : 'off'}-${archivedAt ? 'arch' : 'live'}-${geocoded ? 'geo' : 'nogeo'}`,
        isActive, archivedAt,
        lat: geocoded ? 48.86 : null, lng: geocoded ? 2.35 : null,
        city: 'Ville fictive', deliveryFee: 4.5,
      })
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  rl.rateLimit.mockReturnValue(null)
  feeLib.isLogisticsDistanceFeeEnabled.mockReturnValue(true)
  store.rows = STATES
  db.restaurant.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
    store.rows.find((r) => matches(r, args.where)) ?? null)
  // Same contract as the real resolver: no coordinates → null → the route falls back to FLAT.
  feeLib.resolveDistanceDeliveryFee.mockImplementation(async (r: { lat: number | null }) =>
    r.lat == null ? null : { feeCents: 300, distanceKm: 3, coords: { latitude: 48.88, longitude: 2.34 } })
})

it('quotes exactly the establishments isPubliclyListed accepts — distance and flat paths alike', async () => {
  const unknown = await POST(req('id-inconnu'))
  const unknownBody = await unknown.json()
  expect(unknown.status).toBe(404)

  const quoted: string[] = []
  const refused: string[] = []
  for (const row of STATES) {
    const res  = await POST(req(row.id))
    const body = await res.json()
    if (isPubliclyListed(row)) {
      expect(res.status, row.id).toBe(200)
      expect(body, row.id).toEqual(row.lat != null
        ? { enabled: true, mode: 'distance', feeCents: 300 }
        : { enabled: true, mode: 'flat', feeCents: 450 })
      quoted.push(row.id)
    } else {
      // Indistinguishable from an id that does not exist: no enumeration, no fee, no geocode.
      expect(res.status, row.id).toBe(unknown.status)
      expect(body, row.id).toEqual(unknownBody)
      refused.push(row.id)
    }
  }

  // Positive control: both branches really ran, over the full matrix.
  expect(quoted).toEqual(['r-on-live-geo', 'r-on-live-nogeo'])
  expect(refused).toHaveLength(STATES.length - 2)
  expect(db.restaurant.findFirst).toHaveBeenCalledTimes(STATES.length + 1)
  // The resolver (the only code that reads the establishment's coordinates) ran for quoted rows
  // only. (The mock returns the whole fixture row, so the publication columns are readable here.)
  const resolvedFor = feeLib.resolveDistanceDeliveryFee.mock.calls.map(([r]) => r as Row)
  expect(resolvedFor.map((r) => r.id)).toEqual(quoted)
  expect(resolvedFor.every((r) => isPubliclyListed(r))).toBe(true)
})
