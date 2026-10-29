import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── AUDIT M5 — the supplier directory is not a « Grubano » mail relay ──────────────────────────────
//
// Any self-registered restaurateur could POST /api/suppliers with an ARBITRARY e-mail, then POST
// /api/suppliers/orders: the server sent a « Grubano » purchase order (From contact@grubano.com, signed
// for the domain) to that address, with item names, units and lead time interpolated RAW into the HTML —
// a phishing relay under the brand, with no rate limit. No page creates suppliers (the /suppliers screen
// only reads the directory and posts orders), so creation is admin-only, and every interpolated value is
// HTML-escaped. This suite executes the real routes.

const { db, scope, sendMail } = vi.hoisted(() => ({
  db: {
    supplier:      { create: vi.fn(), findUnique: vi.fn() },
    supplierOrder: { create: vi.fn(), update: vi.fn() },
  },
  scope: vi.fn(),
  sendMail: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/establishment-scope', () => ({ resolveEstablishmentScope: scope }))
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }))

import { POST as createSupplier } from '@/app/api/suppliers/route'
import { POST as createOrder } from '@/app/api/suppliers/orders/route'

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const restaurateur = () => scope.mockResolvedValue({ ok: true, operatorId: 'OP-A', role: 'restaurant', ownedIds: ['r-a'], restaurantId: 'r-a' })
const admin = () => scope.mockResolvedValue({ ok: true, operatorId: 'ADM', role: 'admin', ownedIds: [], restaurantId: null })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SMTP_PASS', 'test-only')
  db.supplier.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 's-new', ...data }))
  db.supplierOrder.create.mockResolvedValue({ id: 'so-1' })
  sendMail.mockResolvedValue({})
})

describe('POST /api/suppliers — creating a directory entry (and its e-mail) is admin-only', () => {
  it('a restaurateur → 403, nothing created', async () => {
    restaurateur()
    const res = await createSupplier(new Request('http://x/api/suppliers', json({ name: 'Fournisseur Fictif', email: 'cible@exemple.invalid' })))
    expect(res.status).toBe(403)
    expect(db.supplier.create).not.toHaveBeenCalled()
  })

  it('an admin → 201', async () => {
    admin()
    const res = await createSupplier(new Request('http://x/api/suppliers', json({ name: 'Fournisseur Fictif', email: 'contact@fournisseur.invalid' })))
    expect(res.status).toBe(201)
    expect(db.supplier.create).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/suppliers/orders — the purchase-order e-mail escapes every interpolated value', () => {
  it('markup in an item name, a unit or the lead time reaches the supplier as TEXT, never as HTML', async () => {
    restaurateur()
    db.supplier.findUnique.mockResolvedValue({ id: 's1', email: 'contact@fournisseur.invalid', leadTime: '<b>24h</b>' })
    const res = await createOrder(new Request('http://x/api/suppliers/orders', json({
      supplierId: 's1',
      total: 10,
      items: [{ name: '<a href="https://piege.invalid">Payer ici</a>', quantity: 1, unit: '<img src=x>', price: 10 }],
    })))
    expect(res.status).toBe(201)
    expect(sendMail).toHaveBeenCalledTimes(1)
    const html = (sendMail.mock.calls[0][0] as { html: string }).html
    expect(html).not.toContain('<a href="https://piege.invalid">')
    expect(html).not.toContain('<img src=x>')
    expect(html).not.toContain('<b>24h</b>')
    expect(html).toContain('&lt;a href=&quot;https://piege.invalid&quot;&gt;Payer ici&lt;/a&gt;')
    expect(html).toContain('&lt;b&gt;24h&lt;/b&gt;')
  })
})
