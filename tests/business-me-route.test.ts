import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── GET /api/business/me — operator resolved from the STABLE session id (R93) ───────────
// The JWT email can be stale and reassigned to another account; the route must resolve the
// operator by session.user.id, re-read role/status from the DB and fail closed. READ-ONLY.
// prisma/auth are mocked: no real DB, no email, no Stripe.

const { db, session } = vi.hoisted(() => ({
  db: {
    operator:   { findUnique: vi.fn() },
    brand:      { findFirst: vi.fn() },
    restaurant: { findFirst: vi.fn() },
  },
  session: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: session }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))

import { GET } from '@/app/api/business/me/route'

const BRAND = { id: 'b1', name: 'Brand', emoji: '🍝', cuisineType: 'italian' }

beforeEach(() => {
  vi.clearAllMocks()
  session.mockResolvedValue({ user: { id: 'op1', email: 'stale@x.fr' } })
  db.operator.findUnique.mockResolvedValue({ id: 'op1', role: 'restaurant', status: 'active' })
  db.brand.findFirst.mockResolvedValue(BRAND)
  db.restaurant.findFirst.mockResolvedValue({ id: 'r1' })
})
afterEach(() => { vi.clearAllMocks() })

describe('GET /api/business/me — session id resolution', () => {
  it('resolves by session id only (never the JWT email) and keeps the response contract', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    expect(db.operator.findUnique.mock.calls[0][0].where).toEqual({ id: 'op1' })
    expect(db.operator.findUnique.mock.calls[0][0].select).toEqual({ id: true, role: true, status: true })
    expect(await res.json()).toEqual({
      ok: true, role: 'restaurant', status: 'active', hasBrand: true, hasRestaurant: true,
      needsOnboarding: false, brand: BRAND,
    })
    expect(db.brand.findFirst.mock.calls[0][0].where).toEqual({ operatorId: 'op1' })
    expect(db.restaurant.findFirst.mock.calls[0][0].where).toEqual({ operatorId: 'op1', archivedAt: null })
  })

  it('restaurant partner missing brand or restaurant → needsOnboarding true', async () => {
    db.restaurant.findFirst.mockResolvedValue(null)
    expect((await (await GET()).json()).needsOnboarding).toBe(true)
    db.restaurant.findFirst.mockResolvedValue({ id: 'r1' })
    db.brand.findFirst.mockResolvedValue(null)
    expect((await (await GET()).json()).needsOnboarding).toBe(true)
  })

  it('non-restaurant role never needs onboarding through this flow', async () => {
    db.operator.findUnique.mockResolvedValue({ id: 'op1', role: 'creator', status: 'active' })
    db.brand.findFirst.mockResolvedValue(null)
    db.restaurant.findFirst.mockResolvedValue(null)
    const body = await (await GET()).json()
    expect(body.role).toBe('creator')
    expect(body.needsOnboarding).toBe(false)
  })

  it('pending_review keeps access (onboarding semantics preserved)', async () => {
    db.operator.findUnique.mockResolvedValue({ id: 'op1', role: 'restaurant', status: 'pending_review' })
    const res = await GET()
    expect(res.status).toBe(200)
    expect((await res.json()).status).toBe('pending_review')
  })
})

describe('GET /api/business/me — fail closed', () => {
  it('no session → 401, no DB read', async () => {
    session.mockResolvedValue(null)
    expect((await GET()).status).toBe(401)
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it('email-only session (no id) → 401, no DB read', async () => {
    session.mockResolvedValue({ user: { email: 'a@x.fr' } })
    expect((await GET()).status).toBe(401)
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it.each([undefined, '', '   ', 7])('invalid id %j → 401, no DB read', async (id) => {
    session.mockResolvedValue({ user: { id, email: 'a@x.fr' } })
    expect((await GET()).status).toBe(401)
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it('id missing from DB → 401, no brand/restaurant read', async () => {
    db.operator.findUnique.mockResolvedValue(null)
    expect((await GET()).status).toBe(401)
    expect(db.brand.findFirst).not.toHaveBeenCalled()
    expect(db.restaurant.findFirst).not.toHaveBeenCalled()
  })

  it.each(['suspended', 'pending', 'weird', '', null])('status %j → 401, no data read', async (status) => {
    db.operator.findUnique.mockResolvedValue({ id: 'op1', role: 'restaurant', status })
    expect((await GET()).status).toBe(401)
    expect(db.brand.findFirst).not.toHaveBeenCalled()
    expect(db.restaurant.findFirst).not.toHaveBeenCalled()
  })

  it('DB error → 500 generic, no data in the payload', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    const res = await GET()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false, error: 'Erreur serveur' })
    spy.mockRestore()
  })
})

describe('GET /api/business/me — old email reassigned to another account', () => {
  it('A (stale JWT email now owned by B) gets A\'s own state, never B\'s role/brand/status', async () => {
    session.mockResolvedValue({ user: { id: 'opA', email: 'shared@x.fr' } })
    db.operator.findUnique.mockImplementation(({ where }: { where: { id?: string; email?: string } }) =>
      Promise.resolve(where.id === 'opA'
        ? { id: 'opA', role: 'consumer', status: 'active' }
        : where.email === 'shared@x.fr'
          ? { id: 'opB', role: 'restaurant', status: 'active' }
          : null))
    db.brand.findFirst.mockImplementation(({ where }: { where: { operatorId: string } }) =>
      Promise.resolve(where.operatorId === 'opB' ? BRAND : null))
    db.restaurant.findFirst.mockImplementation(({ where }: { where: { operatorId: string } }) =>
      Promise.resolve(where.operatorId === 'opB' ? { id: 'rB' } : null))
    const body = await (await GET()).json()
    expect(body).toEqual({
      ok: true, role: 'consumer', status: 'active', hasBrand: false, hasRestaurant: false,
      needsOnboarding: false, brand: null,
    })
    expect(db.operator.findUnique.mock.calls.every((c) => c[0].where.email === undefined)).toBe(true)
  })
})
