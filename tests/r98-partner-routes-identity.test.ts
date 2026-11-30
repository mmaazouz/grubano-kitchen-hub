import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── R98 — partner routes must resolve the caller by the STABLE session id ─────
// The NextAuth JWT (email / role) is frozen at sign-in. Operator A changed her e-mail
// (DB: new-a@x.fr); the OLD address old@x.fr now belongs to operator B. A's stale session
// still says { id: opA, email: old@x.fr, role }. Any `findUnique({ where: { email } })`
// resolves B → A reads/writes B's brands, menu, restaurant. Likewise a revoked admin
// (JWT role admin, DB role restaurant) must lose the admin bypass.

type Row = Record<string, unknown>
const state = vi.hoisted(() => ({
  ops: {} as Record<string, Row>,
  calls: [] as Array<{ model: string; method: string; args: unknown }>,
  operatorThrows: false,
}))
const sessionMock = vi.hoisted(() => vi.fn())

const BRAND_B = { id: 'brB', operatorId: 'opB', name: 'B brand', emoji: 'x', platform: 'ubereats', cuisineType: null,
  tagline: null, status: 'active', restaurantId: null, _count: { orders: 0, menuItems: 1 }, openToFranchise: false, royaltyPct: null, setupFee: null,
  franchiseZones: [], franchiseStatus: 'none', restaurant: { city: 'Lyon' } }

vi.mock('@/lib/prisma', () => {
  const WRITES = ['create', 'update', 'delete', 'upsert', 'createMany', 'updateMany', 'deleteMany']
  const handler = (model: string, method: string, args: any): unknown => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const where = args?.where ?? {}
    if (model === 'operator' && method === 'findUnique') {
      if (state.operatorThrows) throw new Error('db down')
      let row: Row | undefined
      if (where.id !== undefined) row = state.ops[where.id as string]
      else if (where.email !== undefined) row = Object.values(state.ops).find((o) => o.email === where.email)
      return row ? { ...row, operatorRoles: [] } : null
    }
    if (model === 'brand' && ['findFirst', 'findUnique'].includes(method)) {
      if (where.id && where.id !== BRAND_B.id) return null
      if (where.operatorId && where.operatorId !== BRAND_B.operatorId) return null
      return BRAND_B
    }
    if (model === 'brand' && method === 'findMany') {
      return !where.operatorId || where.operatorId === 'opB' ? [BRAND_B] : []
    }
    if (model === 'menuItem' && ['findFirst', 'findUnique'].includes(method)) {
      if (where.brand?.operatorId && where.brand.operatorId !== 'opB') return null
      if (where.brandId && where.brandId !== 'brB') return null
      return { id: 'mB', brandId: 'brB', brand: { operatorId: 'opB' } }
    }
    if (model === 'restaurant' && ['findFirst', 'findUnique'].includes(method)) {
      if (where.operatorId && where.operatorId !== 'opB') return null
      return { id: 'rB', operatorId: 'opB', city: 'Lyon', name: 'R', isActive: false }
    }
    if (model === 'restaurant' && method === 'findMany') {
      return !where.operatorId || where.operatorId === 'opB' ? [{ id: 'rB', name: 'R', city: 'Lyon', isActive: false }] : []
    }
    if (model === 'category' && ['findFirst', 'findUnique'].includes(method)) {
      return { id: 'catB', brandId: 'brB', name: 'Plats' }
    }
    if (model === 'dishAdoption' && method === 'findUnique') {
      return { id: 'adB', creatorDishId: 'cd1', menuItemId: 'mB', adoptedAt: new Date(Date.now() - 200 * 86400_000),
        sales: [], brand: { operatorId: 'opB', restaurantId: null } }
    }
    if (model === 'dishAdoption' && method === 'findFirst') {
      return where.brand?.operatorId === 'opB' ? { id: 'adB' } : null
    }
    if (model === 'creatorDish' && method === 'findUnique') {
      return { id: 'cd1', creatorId: 'crB', name: 'D', photo: null, cuisineType: 'x', suggestedPrice: 10, status: 'approved' }
    }
    if (model === 'creator' && method === 'findUnique') {
      return where.email === 'old@x.fr' ? { id: 'crB', bio: 'x', payoutStatus: 'active' } : null
    }
    if (model === 'adoptionWaitlist' && method === 'findFirst') {
      return { id: 'w1', city: 'Lyon', offeredAt: new Date(), offerExpiresAt: new Date(Date.now() + 3_600_000) }
    }
    if (model === 'adoptionConfig') return null
    if (WRITES.includes(method)) return { id: 'new', ...(args?.data ?? {}) }
    if (method === 'findMany') return []
    if (method === 'count') return 0
    return null
  }
  const modelProxy = (model: string, root: unknown) => new Proxy({}, {
    get: (_t, method: string) => (args: unknown) => {
      state.calls.push({ model, method, args })
      try { return Promise.resolve(handler(model, method, args)) } catch (e) { return Promise.reject(e) }
    },
  })
  const root: any = new Proxy({}, { // eslint-disable-line @typescript-eslint/no-explicit-any
    get: (_t, key: string) => {
      if (key === '$transaction') {
        return async (arg: unknown) => (typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(root) : Promise.all(arg as unknown[]))
      }
      return modelProxy(key, root)
    },
  })
  return { prisma: root }
})
vi.mock('next-auth', () => ({ getServerSession: sessionMock }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/dish-photo', () => ({
  processDishImage: vi.fn().mockResolvedValue({ ok: false, status: 400, error: 'stub' }),
  ALLOWED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/webp'],
}))
vi.mock('@/lib/llm', () => {
  class LlmQuotaError extends Error {}
  class LlmDisabledError extends Error {}
  return { llmComplete: vi.fn().mockResolvedValue({ text: 'ok' }), LlmQuotaError, LlmDisabledError }
})
vi.mock('@/lib/dish-adoption', () => ({ adoptDish: vi.fn().mockResolvedValue({ ok: true, adoption: { id: 'a' }, menuItem: { id: 'm' } }) }))
vi.mock('@/lib/waitlist-promotion', () => ({
  offerExpired: () => false, sweepAndPromote: vi.fn(), WAITLIST_OFFER_TTL_HOURS: 72,
}))
vi.mock('@/lib/dish-sheet-db', () => ({ readDishSheet: vi.fn().mockResolvedValue(null), readDishSheets: vi.fn().mockResolvedValue(new Map()) }))
vi.mock('@/lib/transactional-emails', () => ({ sendDishAdoptedToCreator: vi.fn() }))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (k: string) => k }))
vi.mock('next/headers', () => ({ cookies: () => ({ get: () => undefined }) }))

import * as brandsRoute from '@/app/api/brands/route'
import * as brandIdRoute from '@/app/api/brands/[id]/route'
import * as brandCopyRoute from '@/app/api/brands/copy/route'
import * as menuRoute from '@/app/api/menu/route'
import * as categoriesRoute from '@/app/api/menu/categories/route'
import * as photoRoute from '@/app/api/menu/photo/route'
import * as availabilityRoute from '@/app/api/menu/[id]/availability/route'
import * as scanCardRoute from '@/app/api/menu/scan-card/route'
import * as restaurantsRoute from '@/app/api/restaurants/route'
import * as logoPrefillRoute from '@/app/api/restaurants/logo-prefill/route'
import * as logoApplyRoute from '@/app/api/restaurants/logo-prefill/apply/route'
import * as prefillSiteRoute from '@/app/api/restaurants/prefill-site/route'
import * as establishmentsRoute from '@/app/api/establishments/route'
import * as onboardingChatRoute from '@/app/api/onboarding/chat/route'
import * as acceptRoute from '@/app/api/dishes/waitlist/accept/route'
import * as declineRoute from '@/app/api/dishes/waitlist/decline/route'
import * as withdrawRoute from '@/app/api/dishes/withdraw/route'
import * as sheetRoute from '@/app/api/dishes/[id]/sheet/route'
import * as waitlistRoute from '@/app/api/dishes/waitlist/route'
import * as adoptRoute from '@/app/api/dishes/adopt/route'
import * as availableRoute from '@/app/api/dishes/available/route'

const json = (method: string, body?: unknown, url = 'http://x/api') =>
  new Request(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
const P = (id: string) => ({ params: { id } })

type Case = { name: string; run: () => Promise<Response> }
const SHA = 'iVBORw0KGgo='

// Every case is a request that, resolved as operator B, would reach B's data.
const CASES: Case[] = [
  { name: 'brands GET',            run: () => brandsRoute.GET(json('GET', undefined, 'http://x/api/brands')) },
  { name: 'brands POST',           run: () => brandsRoute.POST(json('POST', { name: 'N' })) },
  { name: 'brands/[id] GET',       run: () => brandIdRoute.GET(json('GET'), P('brB')) as Promise<Response> },
  { name: 'brands/[id] DELETE',    run: () => brandIdRoute.DELETE(json('DELETE'), P('brB')) as Promise<Response> },
  { name: 'brands/copy POST',      run: () => brandCopyRoute.POST(json('POST', { sourceBrandId: 'brB', targetRestaurantId: 'rB' })) },
  { name: 'menu GET',              run: () => menuRoute.GET(json('GET', undefined, 'http://x/api/menu?brandId=brB')) },
  { name: 'menu POST',             run: () => menuRoute.POST(json('POST', { brandId: 'brB', name: 'P', price: 5, category: 'Plats' })) },
  { name: 'menu PUT',              run: () => menuRoute.PUT(json('PUT', { id: 'mB', name: 'Hack' })) },
  { name: 'menu DELETE',           run: () => menuRoute.DELETE(json('DELETE', undefined, 'http://x/api/menu?id=mB')) },
  { name: 'menu/categories GET',   run: () => categoriesRoute.GET(json('GET', undefined, 'http://x/api/menu/categories?brandId=brB')) },
  { name: 'menu/categories POST',  run: () => categoriesRoute.POST(json('POST', { brandId: 'brB', name: 'Nouveau' })) },
  { name: 'menu/photo POST',       run: () => photoRoute.POST(json('POST', { imageBase64: SHA, mediaType: 'image/png', brandId: 'brB', menuItemId: 'mB' })) },
  { name: 'menu availability',     run: () => availabilityRoute.PATCH(json('PATCH', { available: false }), P('mB')) as Promise<Response> },
  { name: 'menu/scan-card POST',   run: () => scanCardRoute.POST(json('POST', { fileBase64: SHA, mediaType: 'image/png' })) },
  { name: 'restaurants POST',      run: () => restaurantsRoute.POST(json('POST', { name: 'R', city: 'Lyon', address: '1 rue X' })) },
  { name: 'logo-prefill POST',     run: () => logoPrefillRoute.POST(json('POST', { url: 'https://example.com' })) },
  { name: 'logo-prefill/apply',    run: () => logoApplyRoute.POST(json('POST', { imageBase64: SHA, mediaType: 'image/png' })) },
  { name: 'prefill-site POST',     run: () => prefillSiteRoute.POST(json('POST', { url: 'https://example.com' })) },
  { name: 'establishments GET',    run: () => establishmentsRoute.GET() },
  { name: 'onboarding/chat POST',  run: () => onboardingChatRoute.POST(json('POST', { message: 'aide', role: 'creator' })) },
  { name: 'dishes/waitlist/accept',run: () => acceptRoute.POST(json('POST', { creatorDishId: 'cd1', brandId: 'brB' })) },
  { name: 'dishes/waitlist/decline',run: () => declineRoute.POST(json('POST', { creatorDishId: 'cd1', brandId: 'brB' })) },
  { name: 'dishes/withdraw',       run: () => withdrawRoute.POST(json('POST', { adoptionId: 'adB' })) },
  { name: 'dishes/[id]/sheet',     run: () => sheetRoute.GET(json('GET'), P('cd1')) },
  { name: 'dishes/waitlist POST',  run: () => waitlistRoute.POST(json('POST', { creatorDishId: 'cd1' })) },
  { name: 'dishes/adopt POST',     run: () => adoptRoute.POST(json('POST', { creatorDishId: 'cd1' })) },
  { name: 'dishes/available GET',  run: () => availableRoute.GET() },
]

const WRITE_METHODS = ['create', 'update', 'delete', 'upsert', 'createMany', 'updateMany', 'deleteMany']
const nonOperator = () => state.calls.filter((c) => c.model !== 'operator')
const writes = () => state.calls.filter((c) => WRITE_METHODS.includes(c.method))
const text = (x: unknown) => JSON.stringify(x ?? null)

function seed() {
  state.ops = {
    opA: { id: 'opA', email: 'new-a@x.fr', role: 'restaurant', status: 'active' },
    opB: { id: 'opB', email: 'old@x.fr', role: 'restaurant', status: 'active' },
  }
  state.calls = []
  state.operatorThrows = false
}
const staleSession = (role = 'restaurant') =>
  sessionMock.mockResolvedValue({ user: { id: 'opA', email: 'old@x.fr', role } })

beforeEach(() => {
  seed()
  process.env.ONBOARDING_AI_MENU_PREFILL_ENABLED = 'true'
  process.env.ONBOARDING_AI_LOGO_PREFILL_ENABLED = 'true'
  process.env.ONBOARDING_AI_SITE_PREFILL_ENABLED = 'true'
  process.env.ONBOARDING_AI_CHAT_ENABLED = 'true'
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  delete process.env.ONBOARDING_AI_MENU_PREFILL_ENABLED
  delete process.env.ONBOARDING_AI_LOGO_PREFILL_ENABLED
  delete process.env.ONBOARDING_AI_SITE_PREFILL_ENABLED
  delete process.env.ONBOARDING_AI_CHAT_ENABLED
  vi.restoreAllMocks()
})

describe('R98 — stale JWT e-mail now owned by ANOTHER operator', () => {
  for (const c of CASES) {
    it(`${c.name}: A never resolves/reads/writes B`, async () => {
      staleSession(c.name.startsWith('onboarding') ? 'creator' : 'restaurant')
      if (c.name.startsWith('onboarding')) {
        state.ops.opA.role = 'creator'
        state.ops.opB.role = 'creator'
      }
      await c.run()
      // never an e-mail-keyed lookup of the caller or a profile (the stale address is B's)
      const byOldEmail = state.calls.filter((k) => text(k.args).includes('old@x.fr'))
      expect(byOldEmail).toEqual([])
      // no data call scoped to B
      const touchedB = state.calls.filter((k) => k.model !== 'operator' && /opB/.test(text(k.args)))
      expect(touchedB).toEqual([])
      // any write must be A's own, never B's rows
      expect(writes().filter((k) => /opB|brB|mB|catB|adB|"rB"/.test(text(k.args)))).toEqual([])
    })
  }
})

describe('R98 — suspended / deleted / DB error → refused, nothing else touched', () => {
  const refused = (s: number) => [401, 403, 503].includes(s)
  for (const c of CASES) {
    it(`${c.name}: suspended caller refused`, async () => {
      sessionMock.mockResolvedValue({ user: { id: 'opB', email: 'old@x.fr', role: 'restaurant' } })
      state.ops.opB.status = 'suspended'
      const res = await c.run()
      expect(refused(res.status)).toBe(true)
      expect(nonOperator()).toEqual([])
    })
    it(`${c.name}: deleted operator id refused`, async () => {
      sessionMock.mockResolvedValue({ user: { id: 'ghost', email: 'old@x.fr', role: 'restaurant' } })
      const res = await c.run()
      expect(refused(res.status)).toBe(true)
      expect(nonOperator()).toEqual([])
    })
    it(`${c.name}: DB error refused with no write`, async () => {
      sessionMock.mockResolvedValue({ user: { id: 'opB', email: 'old@x.fr', role: 'restaurant' } })
      state.operatorThrows = true
      const res = await c.run()
      expect(refused(res.status) || res.status === 500).toBe(true)
      expect(res.status).not.toBe(200)
      expect(res.status).not.toBe(201)
      expect(writes()).toEqual([])
    })
  }
})

describe('R98 — revoked admin loses the ownership bypass (JWT admin, DB restaurant)', () => {
  beforeEach(() => {
    sessionMock.mockResolvedValue({ user: { id: 'opA', email: 'new-a@x.fr', role: 'admin' } })
  })
  it('withdraw B adoption → 403, no write', async () => {
    const res = await withdrawRoute.POST(json('POST', { adoptionId: 'adB' }))
    expect(res.status).toBe(403)
    expect(writes()).toEqual([])
  })
  it('waitlist/accept with B brand → brand lookup scoped to opA (not unscoped admin)', async () => {
    const res = await acceptRoute.POST(json('POST', { creatorDishId: 'cd1', brandId: 'brB' }))
    expect(res.status).toBe(403)
    const q = state.calls.find((k) => k.model === 'brand')
    expect(text(q?.args)).toContain('opA')
    expect(writes()).toEqual([])
  })
  it('waitlist/decline with B brand → 403, no write', async () => {
    const res = await declineRoute.POST(json('POST', { creatorDishId: 'cd1', brandId: 'brB' }))
    expect(res.status).toBe(403)
    expect(writes()).toEqual([])
  })
  it('sheet → 404 (no admin bypass)', async () => {
    const res = await sheetRoute.GET(json('GET'), P('cd1'))
    expect(res.status).toBe(404)
  })
  it('suspended admin (DB admin, status suspended) refused on withdraw', async () => {
    state.ops.opA.role = 'admin'; state.ops.opA.status = 'suspended'
    const res = await withdrawRoute.POST(json('POST', { adoptionId: 'adB' }))
    expect([401, 403, 503]).toContain(res.status)
    expect(writes()).toEqual([])
  })
})

describe('R98 — legitimate access is preserved', () => {
  it('owner B (fresh session) lists own brands and withdraws own adoption', async () => {
    sessionMock.mockResolvedValue({ user: { id: 'opB', email: 'old@x.fr', role: 'restaurant' } })
    const g = await brandsRoute.GET(json('GET', undefined, 'http://x/api/brands'))
    expect(g.status).toBe(200)
    const w = await withdrawRoute.POST(json('POST', { adoptionId: 'adB' }))
    expect(w.status).toBe(200)
    const s = await sheetRoute.GET(json('GET'), P('cd1'))
    expect(s.status).toBe(200)
  })
  it('owner still passes with a stale JWT role (DB role restaurant, JWT consumer)', async () => {
    sessionMock.mockResolvedValue({ user: { id: 'opB', email: 'old@x.fr', role: 'consumer' } })
    const w = await withdrawRoute.POST(json('POST', { adoptionId: 'adB' }))
    expect(w.status).toBe(200)
  })
  it('active DB admin keeps the bypass even when the JWT role is stale', async () => {
    state.ops.opA.role = 'admin'
    sessionMock.mockResolvedValue({ user: { id: 'opA', email: 'new-a@x.fr', role: 'restaurant' } })
    const w = await withdrawRoute.POST(json('POST', { adoptionId: 'adB' }))
    expect(w.status).toBe(200)
    const s = await sheetRoute.GET(json('GET'), P('cd1'))
    expect(s.status).toBe(200)
  })
  it('creator keeps sheet access through the CURRENT DB e-mail', async () => {
    state.ops.opA.role = 'creator'; state.ops.opA.email = 'old@x.fr'
    state.ops.opB.email = 'other@x.fr'
    sessionMock.mockResolvedValue({ user: { id: 'opA', email: 'old@x.fr', role: 'creator' } })
    const s = await sheetRoute.GET(json('GET'), P('cd1'))
    expect(s.status).toBe(200)
  })
  it('non-restaurant DB role (consumer) refused on dishes routes even with JWT restaurant', async () => {
    state.ops.opA.role = 'consumer'
    sessionMock.mockResolvedValue({ user: { id: 'opA', email: 'new-a@x.fr', role: 'restaurant' } })
    for (const run of [
      () => availableRoute.GET(),
      () => adoptRoute.POST(json('POST', { creatorDishId: 'cd1' })),
      () => waitlistRoute.POST(json('POST', { creatorDishId: 'cd1' })),
      () => withdrawRoute.POST(json('POST', { adoptionId: 'adB' })),
    ]) {
      state.calls = []
      const res = await run()
      expect(res.status).toBe(403)
      expect(nonOperator()).toEqual([])
    }
  })
})
