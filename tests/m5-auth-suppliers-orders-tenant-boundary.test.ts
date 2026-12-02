import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── MISSION 5 · AGENT 1 — GET /api/suppliers/orders MUST NOT SERVE ANOTHER OPERATOR'S PURCHASE ORDERS ──
//
// `SupplierOrder` carries no operatorId (the route's own header says so: "an authenticated operator
// still sees the shared order pool"). The GET therefore answered EVERY tenant's purchase orders — items,
// quantities, totals, the supplier's e-mail — to ANY signed-in restaurateur. No page reads this GET (the
// /suppliers screen only POSTs), so the interim boundary is a role gate: the list is admin-only until a
// tenant column exists and the where clause can name the owner. This suite executes the real route.
//
// RED before the fix: a restaurateur gets 200 with the other tenant's rows and the database is queried
// with NO where clause.

const { db, scope } = vi.hoisted(() => ({
  db: { supplierOrder: { findMany: vi.fn() } },
  scope: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/establishment-scope', () => ({ resolveEstablishmentScope: scope }))
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: vi.fn() }) } }))

import { GET } from '@/app/api/suppliers/orders/route'

const POOL = [
  { id: 'so-1', supplierId: 's1', total: 120, items: [{ name: 'ITEM-OF-OP-B', quantity: 3, unit: 'kg', price: 40 }], supplier: { name: 'Fournisseur X', email: 'x@fournisseur.invalid' } },
  { id: 'so-2', supplierId: 's2', total: 80,  items: [{ name: 'ITEM-OF-OP-A', quantity: 2, unit: 'kg', price: 40 }], supplier: { name: 'Fournisseur Y', email: 'y@fournisseur.invalid' } },
]
const get = (qs = '') => GET(new Request(`https://app.grubano.test/api/suppliers/orders${qs}`))

beforeEach(() => {
  vi.clearAllMocks()
  db.supplierOrder.findMany.mockResolvedValue(POOL)
})

describe('GET /api/suppliers/orders — tenant boundary', () => {
  it('a restaurateur (role restaurant) → 403, nothing of the pool, and the database is NOT queried', async () => {
    scope.mockResolvedValue({ ok: true, operatorId: 'OP-A', role: 'restaurant', ownedIds: ['r-a'], restaurantId: 'r-a' })
    const res = await get()
    expect(res.status).toBe(403)
    const raw = await res.text()
    expect(raw).not.toContain('ITEM-OF-OP-B')
    expect(raw).not.toContain('fournisseur.invalid')
    expect(db.supplierOrder.findMany).not.toHaveBeenCalled()
  })

  it('a restaurateur asking for one supplier (?supplierId=) is refused the same way', async () => {
    scope.mockResolvedValue({ ok: true, operatorId: 'OP-A', role: 'restaurant', ownedIds: ['r-a'], restaurantId: 'r-a' })
    const res = await get('?supplierId=s1')
    expect(res.status).toBe(403)
    expect(db.supplierOrder.findMany).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin still reads the pool (unchanged behaviour for the only role entitled to it)', async () => {
    scope.mockResolvedValue({ ok: true, operatorId: 'OP-ADMIN', role: 'admin', ownedIds: [], restaurantId: null })
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.orders).toHaveLength(2)
    expect(db.supplierOrder.findMany).toHaveBeenCalledTimes(1)
  })

  it('CONTROL — no session → the scope refusal is passed through unchanged (401)', async () => {
    scope.mockResolvedValue({ ok: false, status: 401, error: 'Non autorisé' })
    const res = await get()
    expect(res.status).toBe(401)
    expect(db.supplierOrder.findMany).not.toHaveBeenCalled()
  })
})
