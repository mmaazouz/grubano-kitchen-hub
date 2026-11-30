import './support/trusted-origin-env'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { db, getSession, sinks } = vi.hoisted(() => ({
  db: {
    operator: { findUnique: vi.fn() },
    supplyOrder: { findMany: vi.fn(), findUnique: vi.fn() },
    serviceMission: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    serviceOffering: { findUnique: vi.fn() },
  },
  getSession: vi.fn(),
  sinks: { supply: vi.fn(), invoice: vi.fn(), deposit: vi.fn(), balance: vi.fn(), issue: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: getSession }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/supplier-connect', () => ({ isSupplierConnectEnabled: () => true }))
vi.mock('@/lib/prestataire-connect', () => ({ isPrestataireConnectLive: () => true }))
vi.mock('@/lib/supply-payment', () => ({ startSupplyOrderCheckout: sinks.supply, MIN_SUPPLY_CHARGE_CENTS: 50 }))
vi.mock('@/lib/service-payment', () => ({
  startServiceInvoiceCheckout: sinks.invoice, startServiceDepositCheckout: sinks.deposit,
  startServiceBalanceCheckout: sinks.balance, MIN_SERVICE_CHARGE_CENTS: 50,
}))
vi.mock('@/lib/service-invoice', () => ({ issueServiceInvoice: sinks.issue }))

// The resolver and route handlers are REAL. Only session/DB and downstream
// side effects are simulated; this suite never loads Stripe or sends anything.
import { GET as orders } from '@/app/api/marketplace/orders/route'
import { POST as supplyPay } from '@/app/api/marketplace/orders/[id]/pay/route'
import { POST as invoicePay } from '@/app/api/prestataire-invoices/[missionId]/pay/route'
import { POST as depositPay } from '@/app/api/prestataire-invoices/[missionId]/deposit/route'
import { POST as forfaitPay } from '@/app/api/prestataire-forfait/[offeringId]/order/route'

const A = 'operator-A', B = 'operator-B', OLD_EMAIL = 'reassigned@example.test'
const ACTIVE_PAYEE = { status: 'active', stripeAccountId: 'acct_test', payoutStatus: 'active' }
const routes = ['supply', 'invoice', 'deposit', 'forfait'] as const
type PayRoute = typeof routes[number]
const request = () => new Request('https://grubano.com/api/test', { method: 'POST' })
function pay(route: PayRoute, owner = B) {
  if (route === 'supply') return supplyPay(request(), { params: { id: `order-${owner}` } })
  if (route === 'invoice') return invoicePay(request(), { params: { missionId: `invoice-${owner}` } })
  if (route === 'deposit') return depositPay(request(), { params: { missionId: `deposit-${owner}` } })
  return forfaitPay(request(), { params: { offeringId: 'offering' } })
}
function expectNoEffects() {
  for (const sink of Object.values(sinks)) expect(sink).not.toHaveBeenCalled()
  expect(db.serviceMission.create).not.toHaveBeenCalled()
}
function expectNoResourcesRead() {
  expect(db.supplyOrder.findMany).not.toHaveBeenCalled()
  expect(db.supplyOrder.findUnique).not.toHaveBeenCalled()
  expect(db.serviceMission.findUnique).not.toHaveBeenCalled()
  expect(db.serviceMission.findFirst).not.toHaveBeenCalled()
  expect(db.serviceOffering.findUnique).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.resetAllMocks()
  getSession.mockResolvedValue({ user: { id: A, email: OLD_EMAIL, role: 'admin', roles: ['admin'] } })
  const actors = [
    { id: A, email: 'new-a@example.test', role: 'restaurant', status: 'active' },
    { id: B, email: OLD_EMAIL, role: 'restaurant', status: 'active' },
  ]
  // An email lookup really returns B; a hard-coded A resolver mock would hide the bug.
  db.operator.findUnique.mockImplementation(async ({ where }) =>
    actors.find((row) => where.id !== undefined ? row.id === where.id : row.email === where.email) ?? null,
  )
  db.supplyOrder.findMany.mockImplementation(async ({ where }) =>
    [A, B].filter((owner) => owner === where.operatorId).map((owner) => ({ id: `order-${owner}` })),
  )
  db.supplyOrder.findUnique.mockImplementation(async ({ where }) => ({
    id: where.id, operatorId: where.id === `order-${A}` ? A : B,
    status: 'confirmed', paymentStatus: 'unpaid', totalCents: 10000, supplierProfile: ACTIVE_PAYEE,
  }))
  db.serviceMission.findUnique.mockImplementation(async ({ where }) => ({
    id: where.id, restaurantOperatorId: where.id.endsWith(A) ? A : B,
    status: 'done', quoteAmountCents: 10000, prestataireProfileId: 'provider',
    depositPct: where.id.startsWith('deposit-') ? 30 : 0, depositStatus: 'unpaid',
    prestataireProfile: ACTIVE_PAYEE, invoice: null,
  }))
  db.serviceOffering.findUnique.mockResolvedValue({
    id: 'offering', title: 'Service', active: true, fixedPriceCents: 10000,
    prestataireProfileId: 'provider', prestataireProfile: ACTIVE_PAYEE,
  })
  db.serviceMission.findFirst.mockImplementation(async ({ where }) => ({ id: `forfait-${where.restaurantOperatorId}` }))
  db.serviceMission.create.mockImplementation(async ({ data }) => ({ id: `new-forfait-${data.restaurantOperatorId}` }))
  sinks.issue.mockImplementation(async (opts) => ({
    id: `bill-${opts.serviceMissionId}`, number: 'TEST-1', amountCents: opts.amountCents, status: 'issued',
  }))
  for (const sink of [sinks.supply, sinks.invoice, sinks.deposit, sinks.balance]) {
    sink.mockResolvedValue({ url: 'https://checkout.example.test/simulated' })
  }
})

describe('A JWT with the old email now owned by B', () => {
  it('lists only A resources, never B resources', async () => {
    const response = await orders()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ orders: [{ id: `order-${A}` }] })
    expect(db.supplyOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { operatorId: A } }))
    expectNoEffects()
  })

  it.each(['supply', 'invoice', 'deposit'] as const)('cannot pay B resources via %s', async (route) => {
    const response = await pay(route, B)
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain(B)
    expectNoEffects() // includes invoice issuance, not just checkout
  })

  it('forfait resume scopes its mission/invoice to A, never the B mission', async () => {
    expect((await pay('forfait')).status).toBe(200)
    expect(db.serviceMission.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ restaurantOperatorId: A }),
    }))
    expect(sinks.issue).toHaveBeenCalledWith(expect.objectContaining({
      serviceMissionId: `forfait-${A}`, restaurantOperatorId: A,
    }))
    expect(sinks.invoice).toHaveBeenCalledWith(expect.objectContaining({
      invoice: expect.objectContaining({ id: `bill-forfait-${A}` }),
    }))
    expect(db.serviceMission.create).not.toHaveBeenCalled()
  })

  it('a new forfait creates the mission only for A', async () => {
    db.serviceMission.findFirst.mockResolvedValue(null)
    expect((await pay('forfait')).status).toBe(200)
    expect(db.serviceMission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ restaurantOperatorId: A }),
    }))
    expect(sinks.issue).toHaveBeenCalledWith(expect.objectContaining({
      serviceMissionId: `new-forfait-${A}`, restaurantOperatorId: A,
    }))
  })

  it.each(routes)('legitimate A access still succeeds through %s', async (route) => {
    expect((await pay(route, A)).status).toBe(200)
    const expectedSink = route === 'forfait' ? sinks.invoice : sinks[route]
    expect(expectedSink).toHaveBeenCalledTimes(1)
    expect(db.operator.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: A } }))
  })

  it('B session independently sees and pays its own order', async () => {
    getSession.mockResolvedValue({ user: { id: B, email: OLD_EMAIL } })
    expect(await (await orders()).json()).toEqual({ orders: [{ id: `order-${B}` }] })
    expect((await pay('supply', B)).status).toBe(200)
    expect(sinks.supply).toHaveBeenCalledTimes(1)
  })
})

describe('fail closed before reading resources or issuing invoices/checkouts', () => {
  it.each(['absent-id', 'deleted-id', 'suspended', 'pending', 'db-error', 'revoked-role'])('%s', async (state) => {
    const expected = state === 'revoked-role' ? 403 : 401
    if (state === 'absent-id') getSession.mockResolvedValue({ user: { email: OLD_EMAIL, role: 'admin' } })
    if (state === 'deleted-id') db.operator.findUnique.mockResolvedValue(null)
    if (state === 'suspended' || state === 'pending') {
      db.operator.findUnique.mockResolvedValue({ id: A, role: 'restaurant', status: state })
    }
    if (state === 'db-error') db.operator.findUnique.mockRejectedValue(new Error('DB unavailable'))
    if (state === 'revoked-role') db.operator.findUnique.mockResolvedValue({ id: A, role: 'consumer', status: 'active' })
    expect((await orders()).status).toBe(expected)
    for (const route of routes) expect((await pay(route, B)).status).toBe(expected)
    expectNoResourcesRead()
    expectNoEffects()
    if (state === 'absent-id') expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it.each(['admin', 'restaurant'])('DB %s role keeps owner-scoped access with stale consumer JWT role', async (role) => {
    getSession.mockResolvedValue({ user: { id: A, email: OLD_EMAIL, role: 'consumer' } })
    db.operator.findUnique.mockResolvedValue({ id: A, role, status: 'pending_review' })
    expect((await orders()).status).toBe(200)
    expect((await pay('supply', A)).status).toBe(200)
    expect((await pay('supply', B)).status).toBe(403)
    expect(sinks.supply).toHaveBeenCalledTimes(1)
  })
})
