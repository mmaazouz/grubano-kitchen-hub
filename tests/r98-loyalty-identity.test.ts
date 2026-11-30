import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── R98 — loyalty / orders identity: a STALE JWT e-mail must never select another account ──
// Scenario: account A (id opA) signed in as old@x.fr, then changed its e-mail to new-a@x.fr.
// Account B (id opB) later took old@x.fr. A still holds its OLD JWT: { sub: 'opA', email: 'old@x.fr' }.
// LoyaltyCustomer rows are keyed by a UNIQUE e-mail with no FK to Operator, so any lookup by the
// JWT e-mail lands on B's wallet. Every lookup must go through the stable id → CURRENT DB e-mail.
// Role checks must read the DB role (a revoked admin / restaurateur keeps its JWT role).

const { db, getToken, scope } = vi.hoisted(() => ({
  db: {
    operator:           { findUnique: vi.fn() },
    loyaltyCustomer:    { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    loyaltyTransaction: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
    $transaction:       vi.fn(),
    restaurant:         { findFirst: vi.fn(), findUnique: vi.fn() },
    menuItem:           { findMany: vi.fn() },
    creator:            { findFirst: vi.fn() },
    referralConfig:     { findFirst: vi.fn() },
    referral:           { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    referralOrder:      { findUnique: vi.fn(), create: vi.fn() },
    order:              { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(), findUnique: vi.fn() },
    promotion:          { findMany: vi.fn() },
    dishAdoption:       { findMany: vi.fn() },
    dishSale:           { findFirst: vi.fn(), createMany: vi.fn() },
    creatorDish:        { update: vi.fn() },
    adoptionConfig:     { findFirst: vi.fn() },
    openingHour:        { findMany: vi.fn() },
    closureException:   { findMany: vi.fn() },
  },
  getToken: vi.fn(),
  scope: { loyaltyCustomerWhereForOperator: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth/jwt', () => ({ getToken }))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn(() => null) }))
vi.mock('@/lib/customer-scope', () => scope)

import { GET as walletGET } from '@/app/api/loyalty/wallet/route'
import { GET as historyGET } from '@/app/api/loyalty/history/route'
import { POST as createOrder } from '@/app/api/orders/route'

// ── Fixtures ─────────────────────────────────────────────────────────────────────
type Op = { id: string; email: string | null; role: string; status: string; operatorRoles?: Array<{ role: string }> }
const OP_A: Op = { id: 'opA', email: 'new-a@x.fr', role: 'consumer', status: 'active', operatorRoles: [] }
const OP_B: Op = { id: 'opB', email: 'old@x.fr', role: 'consumer', status: 'active', operatorRoles: [] }
const STALE_A = { sub: 'opA', email: 'old@x.fr', role: 'consumer' }

const LC_A = { id: 'lcA', email: 'new-a@x.fr', pointsBalance: 30,     tier: 'bronze', referralCode: 'aaaaaaaaaa', orders: [] }
const LC_B = { id: 'lcB', email: 'old@x.fr',   pointsBalance: 99_000, tier: 'platine', referralCode: 'bbbbbbbbbb', orders: [] }

let operators: Record<string, Op>
let wallets: Record<string, typeof LC_A>

function armDb() {
  db.operator.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => operators[where.id] ?? null)
  const byEmail = async ({ where }: { where: { email?: string; AND?: Array<{ email?: string }> } }) => {
    const email = where.email ?? where.AND?.find((c) => c.email)?.email
    return email ? wallets[email.toLowerCase()] ?? null : null
  }
  db.loyaltyCustomer.findUnique.mockImplementation(byEmail)
  db.loyaltyCustomer.findFirst.mockImplementation(byEmail)
  db.loyaltyTransaction.findMany.mockImplementation(async ({ where }: { where: { customerId: string } }) =>
    [{ id: `t-${where.customerId}`, type: 'earn', points: 5, orderId: null, createdAt: new Date('2026-11-01') }])
  db.loyaltyTransaction.count.mockResolvedValue(1)
}

function lookedUpEmails(): string[] {
  const calls = [...db.loyaltyCustomer.findUnique.mock.calls, ...db.loyaltyCustomer.findFirst.mock.calls]
  return calls.map(([a]) => (a.where.email ?? a.where.AND?.find((c: { email?: string }) => c.email)?.email ?? '').toLowerCase())
}

const wallet = (qs = '') => walletGET(new NextRequest(`http://x/api/loyalty/wallet${qs}`))
const history = () => historyGET(new NextRequest('http://x/api/loyalty/history') as never)

beforeEach(() => {
  vi.clearAllMocks()
  process.env.DELIVERY_FULFILLMENT_ENABLED = 'true'
  operators = { opA: { ...OP_A }, opB: { ...OP_B } }
  wallets = { 'new-a@x.fr': { ...LC_A }, 'old@x.fr': { ...LC_B } }
  armDb()
  scope.loyaltyCustomerWhereForOperator.mockResolvedValue({ OR: [{ orders: { some: { brand: { operatorId: 'opR' } } } }] })
})

// ══ /api/loyalty/wallet — consumer mode ══════════════════════════════════════════
describe('R98 wallet (consumer mode) — stale JWT e-mail', () => {
  it('A with a stale JWT reads ITS OWN wallet (current DB e-mail), never B’s', async () => {
    getToken.mockResolvedValue(STALE_A)
    const res = await wallet()
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.pointsBalance).toBe(30)
    expect(out.ownerId).toBe('opA')
    expect(lookedUpEmails()).not.toContain('old@x.fr')
  })

  it('legitimate account WITHOUT a wallet → 404, and B’s wallet is never read', async () => {
    getToken.mockResolvedValue(STALE_A)
    delete wallets['new-a@x.fr']
    const res = await wallet()
    expect(res.status).toBe(404)
    expect(lookedUpEmails()).not.toContain('old@x.fr')
  })

  it('legitimate up-to-date account keeps its wallet', async () => {
    getToken.mockResolvedValue({ sub: 'opB', email: 'old@x.fr', role: 'consumer' })
    const res = await wallet()
    expect(res.status).toBe(200)
    expect((await res.json()).pointsBalance).toBe(99_000)
  })

  it('suspended account → 403, no wallet read', async () => {
    operators.opA.status = 'suspended'
    getToken.mockResolvedValue(STALE_A)
    expect((await wallet()).status).toBe(403)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })

  it('token without a stable id → refused, no wallet read (the JWT e-mail is never a fallback)', async () => {
    getToken.mockResolvedValue({ email: 'old@x.fr', role: 'consumer' })
    const res = await wallet()
    expect([400, 401]).toContain(res.status)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })

  it('deleted account (unknown id) → 401, no wallet read', async () => {
    delete operators.opA
    getToken.mockResolvedValue(STALE_A)
    expect((await wallet()).status).toBe(401)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })

  it('DB error on the identity read → 503, no wallet read', async () => {
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    getToken.mockResolvedValue(STALE_A)
    expect((await wallet()).status).toBe(503)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })
})

// ══ /api/loyalty/wallet — ?email= operator / admin mode ═════════════════════════
describe('R98 wallet (?email=) — role from the DB, never the JWT', () => {
  it('REVOKED admin (JWT still says admin) → 403, B’s wallet never read', async () => {
    operators.opA.role = 'consumer'
    getToken.mockResolvedValue({ sub: 'opA', email: 'old@x.fr', role: 'admin' })
    expect((await wallet('?email=old@x.fr')).status).toBe(403)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
    expect(db.loyaltyCustomer.findFirst).not.toHaveBeenCalled()
  })

  it('SUSPENDED admin → 403', async () => {
    operators.opA = { ...OP_A, role: 'admin', status: 'suspended' }
    getToken.mockResolvedValue({ sub: 'opA', role: 'admin' })
    expect((await wallet('?email=old@x.fr')).status).toBe(403)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })

  it('pending_review admin → 403 (admin requires active, like checkAdmin)', async () => {
    operators.opA = { ...OP_A, role: 'admin', status: 'pending_review' }
    getToken.mockResolvedValue({ sub: 'opA', role: 'admin' })
    expect((await wallet('?email=old@x.fr')).status).toBe(403)
  })

  it('ACTIVE admin keeps the platform-wide lookup (no widening, no narrowing)', async () => {
    operators.opAdm = { id: 'opAdm', email: 'adm@x.fr', role: 'admin', status: 'active', operatorRoles: [] }
    getToken.mockResolvedValue({ sub: 'opAdm', role: 'admin' })
    const res = await wallet('?email=old@x.fr')
    expect(res.status).toBe(200)
    expect((await res.json()).ownerId).toBe('opAdm')
  })

  it('consumer whose DB role became admin but JWT says consumer → uses DB truth (active admin allowed)', async () => {
    operators.opA = { ...OP_A, role: 'admin' }
    getToken.mockResolvedValue({ sub: 'opA', role: 'consumer' })
    expect((await wallet('?email=old@x.fr')).status).toBe(200)
  })

  it('a SECONDARY admin role (OperatorRole) is not promoted to the wallet admin view (primary role only, as before)', async () => {
    operators.opA = { ...OP_A, role: 'consumer', operatorRoles: [{ role: 'admin' }] }
    getToken.mockResolvedValue({ sub: 'opA', role: 'consumer', roles: ['consumer', 'admin'] })
    expect((await wallet('?email=old@x.fr')).status).toBe(403)
  })

  it('REVOKED restaurateur → 403', async () => {
    operators.opR = { id: 'opR', email: 'r@x.fr', role: 'consumer', status: 'active', operatorRoles: [] }
    getToken.mockResolvedValue({ sub: 'opR', role: 'restaurant' })
    expect((await wallet('?email=old@x.fr')).status).toBe(403)
    expect(db.loyaltyCustomer.findFirst).not.toHaveBeenCalled()
  })

  it('active restaurateur stays fenced to ITS OWN customers (scope by DB id)', async () => {
    operators.opR = { id: 'opR', email: 'r@x.fr', role: 'restaurant', status: 'active', operatorRoles: [] }
    getToken.mockResolvedValue({ sub: 'opR', role: 'restaurant' })
    const res = await wallet('?email=old@x.fr')
    expect(res.status).toBe(200)
    expect(scope.loyaltyCustomerWhereForOperator).toHaveBeenCalledWith('opR')
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
    const arg = db.loyaltyCustomer.findFirst.mock.calls[0][0]
    expect(arg.include.orders.where).toEqual({ brand: { operatorId: 'opR' } })
  })

  it('DB error on the identity read → 503, nothing read', async () => {
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    getToken.mockResolvedValue({ sub: 'opR', role: 'restaurant' })
    expect((await wallet('?email=old@x.fr')).status).toBe(503)
    expect(db.loyaltyCustomer.findFirst).not.toHaveBeenCalled()
  })
})

// ══ /api/loyalty/history ═════════════════════════════════════════════════════════
describe('R98 history — stale JWT e-mail', () => {
  it('A with a stale JWT reads ITS OWN ledger, never B’s', async () => {
    getToken.mockResolvedValue(STALE_A)
    const res = await history()
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.pointsBalance).toBe(30)
    expect(out.transactions[0].id).toBe('t-lcA')
    expect(lookedUpEmails()).not.toContain('old@x.fr')
  })

  it('A without a loyalty profile → empty ledger, never B’s', async () => {
    delete wallets['new-a@x.fr']
    getToken.mockResolvedValue(STALE_A)
    const out = await (await history()).json()
    expect(out.transactions).toEqual([])
    expect(out.pointsBalance).toBe(0)
    expect(db.loyaltyTransaction.findMany).not.toHaveBeenCalled()
  })

  it('suspended → 403 ; unknown id → 401 ; no id → 401 ; DB error → 503 (never a ledger read)', async () => {
    operators.opA.status = 'suspended'
    getToken.mockResolvedValue(STALE_A)
    expect((await history()).status).toBe(403)
    delete operators.opA
    expect((await history()).status).toBe(401)
    getToken.mockResolvedValue({ email: 'old@x.fr' })
    expect((await history()).status).toBe(401)
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    getToken.mockResolvedValue({ sub: 'opB', email: 'old@x.fr' })
    expect((await history()).status).toBe(503)
    expect(db.loyaltyTransaction.findMany).not.toHaveBeenCalled()
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })
})

// ══ POST /api/orders — loyalty credit ═══════════════════════════════════════════
const orderReq = (sub: string, over: Record<string, unknown> = {}) =>
  new NextRequest('https://app.grubano.com/api/orders', {
    method:  'POST',
    body:    JSON.stringify({
      restaurantId: 'rest1',
      items: [{ itemId: 'i1', name: 'Plat', qty: 1, price: 20, options: [] }],
      deliveryAddress: '12 rue de la Paix',
      paymentMethod: 'card',
      fulfillmentType: 'pickup',
      usePoints: true,
      ...over,
    }),
    headers: { 'content-type': 'application/json', 'x-cart-owner': sub },
  })

function armOrder() {
  db.restaurant.findFirst.mockResolvedValue({
    deliveryEnabled: true, pickupEnabled: true, id: 'rest1', isActive: true, archivedAt: null, deliveryFee: 2.99, minOrder: 10,
    commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null,
  })
  db.menuItem.findMany.mockResolvedValue([{ id: 'i1', name: 'Plat', price: 20 }])
  db.openingHour.findMany.mockResolvedValue([])
  db.closureException.findMany.mockResolvedValue([])
  db.creator.findFirst.mockResolvedValue(null)
  db.promotion.findMany.mockResolvedValue([])
  db.adoptionConfig.findFirst.mockResolvedValue(null)
  db.dishAdoption.findMany.mockResolvedValue([])
  db.dishSale.findFirst.mockResolvedValue(null)
  db.order.create.mockResolvedValue({ id: 'order1' })
  db.order.update.mockResolvedValue({ id: 'order1', status: 'awaiting_payment' })
  // R101 — the credit is now applied by an atomic reservation (guarded decrement + hold row + order update in one
  // interactive transaction): the double needs $transaction and those two writes. Mocks only; no assertion changed.
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db))
  db.loyaltyCustomer.updateMany.mockResolvedValue({ count: 1 })
  db.loyaltyTransaction.create.mockResolvedValue({ id: 'lt1' })
}

describe('R98 POST /api/orders — points of another account are never usable', () => {
  beforeEach(armOrder)

  it('A with a stale JWT and NO wallet of its own → no credit (B’s 99 000 pts never consulted)', async () => {
    delete wallets['new-a@x.fr']
    getToken.mockResolvedValue(STALE_A)
    const res = await createOrder(orderReq('opA'))
    expect(res.status).toBe(201)
    const out = await res.json()
    expect(out.pointsRedeemed).toBe(0)
    expect(out.loyaltyCredit).toBe(0)
    expect(lookedUpEmails()).not.toContain('old@x.fr')
    // the order belongs to A
    expect(db.order.create.mock.calls[0][0].data.consumerId).toBe('opA')
  })

  it('A with a stale JWT and its own small wallet → credit bounded by A’s 30 pts, never B’s balance', async () => {
    getToken.mockResolvedValue(STALE_A)
    const res = await createOrder(orderReq('opA'))
    expect(res.status).toBe(201)
    const out = await res.json()
    expect(out.pointsRedeemed).toBeLessThanOrEqual(30)
    expect(lookedUpEmails()).toEqual(['new-a@x.fr'])
    // the order records A’s points intention only
    const upd = db.order.update.mock.calls.find(([a]) => a.data?.pointsRedeemed !== undefined)
    if (upd) expect(upd[0].data.pointsRedeemed).toBeLessThanOrEqual(30)
  })

  it('legitimate B keeps its credit (capped by the existing margin rule, unchanged)', async () => {
    getToken.mockResolvedValue({ sub: 'opB', email: 'old@x.fr', role: 'consumer' })
    const out = await (await createOrder(orderReq('opB'))).json()
    // cap = commission 160c − Stripe 83c = 77c → 15 pts = 75c (same as loyalty-margin-guard)
    expect(out.pointsRedeemed).toBe(15)
    expect(Math.round(out.loyaltyCredit * 100)).toBe(75)
  })

  it('suspended account → 403, NO order, NO loyalty read', async () => {
    operators.opA.status = 'suspended'
    getToken.mockResolvedValue(STALE_A)
    expect((await createOrder(orderReq('opA'))).status).toBe(403)
    expect(db.order.create).not.toHaveBeenCalled()
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })

  it('deleted account → 401, NO order', async () => {
    delete operators.opA
    getToken.mockResolvedValue(STALE_A)
    expect((await createOrder(orderReq('opA'))).status).toBe(401)
    expect(db.order.create).not.toHaveBeenCalled()
  })

  it('DB error on the identity read → 503, NO order, NO loyalty read', async () => {
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    getToken.mockResolvedValue(STALE_A)
    expect((await createOrder(orderReq('opA'))).status).toBe(503)
    expect(db.order.create).not.toHaveBeenCalled()
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })

  it('usePoints=false → loyalty never read (unchanged)', async () => {
    getToken.mockResolvedValue(STALE_A)
    const res = await createOrder(orderReq('opA', { usePoints: false }))
    expect(res.status).toBe(201)
    expect(db.loyaltyCustomer.findUnique).not.toHaveBeenCalled()
  })
})
