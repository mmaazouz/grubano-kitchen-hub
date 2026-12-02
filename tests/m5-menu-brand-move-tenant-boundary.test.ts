import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── AUDIT M5 — PUT /api/menu cannot move a dish into ANOTHER operator's brand ──────────────────────
//
// The update schema accepts `brandId` and the ownership check only looked at the dish's CURRENT brand.
// A self-registered restaurateur could therefore create a dish in their own brand, then PUT it into the
// brand of another establishment: the dish appears on that restaurant's public page and is orderable at
// the attacker's price, with the attacker's allergens (POST /api/orders re-prices from the DB row,
// filtered on brand.restaurantId — which the move satisfies). A move is now allowed only to a brand the
// caller ALSO owns (same rule as POST /api/menu); admin keeps its superuser reach.

const { db, session } = vi.hoisted(() => ({
  db: {
    operator: { findUnique: vi.fn() },
    menuItem: { findUnique: vi.fn(), update: vi.fn() },
    brand:    { findFirst: vi.fn() },
  },
  session: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: session }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/dish-photo', () => ({
  processDishImage: vi.fn(),
  ALLOWED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/webp'],
}))

import { PUT } from '@/app/api/menu/route'

const put = (body: Record<string, unknown>) =>
  PUT(new Request('http://x/api/menu', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))

const as = (id: string, role: string) => {
  session.mockResolvedValue({ user: { id, email: `${id}@exemple.invalid` } })
  db.operator.findUnique.mockResolvedValue({ id, role, status: 'active' })
}
// The dish m1 lives in brand b-own of op1.
const dishInOwnBrand = () =>
  db.menuItem.findUnique.mockResolvedValue({ id: 'm1', brandId: 'b-own', brand: { operatorId: 'op1' } })
// brand.findFirst({ where: { id, operatorId } }) answers only for brands op1 owns.
const op1Owns = (...ids: string[]) =>
  db.brand.findFirst.mockImplementation(async ({ where }: { where: { id: string; operatorId: string } }) =>
    where.operatorId === 'op1' && ids.includes(where.id) ? { id: where.id } : null)

beforeEach(() => {
  vi.clearAllMocks()
  db.menuItem.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'm1', ...data }))
})

describe('PUT /api/menu — brand move tenant boundary', () => {
  it('moving an owned dish into ANOTHER operator\'s brand → 404, nothing written', async () => {
    as('op1', 'restaurant'); dishInOwnBrand(); op1Owns('b-own', 'b-own-2')
    const res = await put({ id: 'm1', brandId: 'b-foreign', price: 0.5, allergens: [] })
    expect(res.status).toBe(404)
    expect(db.menuItem.update).not.toHaveBeenCalled()
  })

  it('moving an owned dish into another brand the caller ALSO owns → 200', async () => {
    as('op1', 'restaurant'); dishInOwnBrand(); op1Owns('b-own', 'b-own-2')
    const res = await put({ id: 'm1', brandId: 'b-own-2' })
    expect(res.status).toBe(200)
    expect(db.menuItem.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'm1' }, data: expect.objectContaining({ brandId: 'b-own-2' }) }))
  })

  it('the dashboard round-trip (same brandId sent back) still saves, without a brand lookup', async () => {
    as('op1', 'restaurant'); dishInOwnBrand(); op1Owns('b-own')
    const res = await put({ id: 'm1', brandId: 'b-own', name: 'Gnocchi fictifs' })
    expect(res.status).toBe(200)
    expect(db.brand.findFirst).not.toHaveBeenCalled()
  })

  it('admin keeps its superuser reach and may move a dish', async () => {
    as('adm', 'admin'); dishInOwnBrand()
    const res = await put({ id: 'm1', brandId: 'b-foreign' })
    expect(res.status).toBe(200)
    expect(db.menuItem.update).toHaveBeenCalled()
  })
})
