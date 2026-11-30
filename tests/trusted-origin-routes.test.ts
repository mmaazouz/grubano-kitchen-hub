import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Offline route boundaries only: auth, DB, Stripe orchestration and step-up are
// mocked. The origin helper and service deposit arithmetic are real.
const m = vi.hoisted(() => ({
  actor: 'alice' as string | null,
  enabled: true,
  db: {
    operator: { findUnique: vi.fn() }, creator: { findUnique: vi.fn() },
    logisticsProfile: { findUnique: vi.fn() }, supplierProfile: { findUnique: vi.fn() },
    prestataireProfile: { findUnique: vi.fn() }, supplyOrder: { findUnique: vi.fn() },
    serviceMission: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    serviceOffering: { findUnique: vi.fn() },
  },
  connect: vi.fn(), supplier: vi.fn(), prestataire: vi.fn(),
  supply: vi.fn(), invoice: vi.fn(), deposit: vi.fn(), balance: vi.fn(),
  issueInvoice: vi.fn(), payPartner: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: m.db }))
vi.mock('next-auth', () => ({ getServerSession: async () => m.actor
  ? { user: { id: m.actor, email: `${m.actor}@example.test` } } : null }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/operator-session', () => ({ callerOperator: async () => m.actor
  ? { id: m.actor, role: 'restaurant' } : null }))
vi.mock('@/lib/operator-roles', () => ({ readOperatorRoles: async () => ['franchise'] }))
vi.mock('@/lib/affiliate-account', () => ({
  isAffiliateEnabled: () => m.enabled,
  getAffiliateByOperator: async (id: string) => ({ id: `affiliate-${id}`, operatorId: id }),
}))
vi.mock('@/lib/creator-account', () => ({ isCreatorEnabled: () => m.enabled }))
vi.mock('@/lib/franchise-account', () => ({ isFranchiseEnabled: () => m.enabled }))
vi.mock('@/lib/logistics-account', () => ({ isLogisticsEnabled: () => m.enabled }))
vi.mock('@/lib/supplier-account', () => ({
  isSupplierEnabled: () => m.enabled,
  callerSupplierProfile: async () => m.actor ? { id: `supplier-${m.actor}`, status: 'active' } : null,
}))
vi.mock('@/lib/prestataire-account', () => ({
  callerPrestataireProfile: async () => m.actor ? { id: `prestataire-${m.actor}`, status: 'active' } : null,
}))
vi.mock('@/lib/connect-onboarding', () => ({
  isConnectOnboardingEnabled: () => m.enabled,
  startConnectOnboarding: m.connect, syncConnectStatus: async () => 'pending',
}))
vi.mock('@/lib/supplier-connect', () => ({
  isSupplierConnectEnabled: () => m.enabled, startSupplierOnboarding: m.supplier,
  syncSupplierPayoutStatus: vi.fn(),
}))
vi.mock('@/lib/prestataire-connect', () => ({
  isPrestataireConnectLive: () => m.enabled, startPrestataireOnboarding: m.prestataire,
  syncPrestatairePayoutStatus: vi.fn(),
}))
vi.mock('@/lib/creator-payout', () => ({
  isAffiliateConnectEnabled: () => m.enabled, payPartner: m.payPartner,
}))
vi.mock('@/lib/partner-balance', () => ({ computePartnerBalance: async () => ({ availableCents: 5000 }) }))
vi.mock('@/lib/payout-threshold', () => ({ payoutMinCents: () => 2500 }))
vi.mock('@/lib/step-up', () => ({ requireStepUp: async () => ({ ok: true }) }))
vi.mock('@/lib/email-otp', () => ({ isMoneyStepUpEnabled: () => false }))
vi.mock('@/lib/service-invoice', () => ({ issueServiceInvoice: m.issueInvoice }))
vi.mock('@/lib/supply-payment', () => ({ startSupplyOrderCheckout: m.supply, MIN_SUPPLY_CHARGE_CENTS: 50, CheckoutAlreadyPaidError: class CheckoutAlreadyPaidError extends Error {} }))
vi.mock('@/lib/service-payment', () => ({
  startServiceInvoiceCheckout: m.invoice, startServiceDepositCheckout: m.deposit,
  startServiceBalanceCheckout: m.balance, MIN_SERVICE_CHARGE_CENTS: 50,
  CheckoutAlreadyPaidError: class CheckoutAlreadyPaidError extends Error {},
}))

import { POST as affiliate } from '@/app/api/affiliate/connect/route'
import { POST as withdraw } from '@/app/api/affiliate/withdraw/route'
import { POST as creator } from '@/app/api/creator/connect/route'
import { POST as franchise } from '@/app/api/franchise/connect/route'
import { POST as logistics } from '@/app/api/logistics/connect/route'
import { POST as supplier } from '@/app/api/supplier/connect/route'
import { POST as prestataire } from '@/app/api/prestataire/connect/route'
import { POST as supply } from '@/app/api/marketplace/orders/[id]/pay/route'
import { POST as pay } from '@/app/api/prestataire-invoices/[missionId]/pay/route'
import { POST as deposit } from '@/app/api/prestataire-invoices/[missionId]/deposit/route'
import { POST as forfait } from '@/app/api/prestataire-forfait/[offeringId]/order/route'

const active = { status: 'active', stripeAccountId: 'acct_beneficiary', payoutStatus: 'active' }
const mission = () => ({
  id: 'mission-alice', restaurantOperatorId: 'alice', prestataireProfileId: 'profile',
  status: 'done', quoteAmountCents: 10000, depositPct: 0, depositStatus: null,
  prestataireProfile: active, invoice: null,
})
const sinks = [m.connect, m.supplier, m.prestataire, m.supply, m.invoice, m.deposit, m.balance]

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('NEXTAUTH_URL', 'https://grubano.com')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  m.actor = 'alice'
  m.enabled = true
  m.db.operator.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id, email: `${where.id}@example.test`, role: 'franchise', status: 'active',
    affiliateStripeAccountId: `acct_affiliate-${where.id}`,
    franchiseStripeAccountId: `acct_franchise-${where.id}`,
  }))
  for (const [kind, model] of [['creator', m.db.creator], ['logistics', m.db.logisticsProfile]] as const) {
    model.findUnique.mockImplementation(async ({ where }: { where: { email: string } }) => {
      const actor = where.email.split('@')[0]
      return { id: `${kind}-${actor}`, stripeAccountId: `acct_${kind}-${actor}`, status: 'active', partnerType: 'company' }
    })
  }
  for (const model of [m.db.supplierProfile, m.db.prestataireProfile]) {
    model.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id, stripeAccountId: `acct_${where.id}`,
    }))
  }
  m.db.supplyOrder.findUnique.mockResolvedValue({
    id: 'order-alice', operatorId: 'alice', status: 'confirmed', paymentStatus: 'unpaid',
    totalCents: 10000, supplierProfile: active,
  })
  m.db.serviceMission.findUnique.mockResolvedValue(mission())
  m.db.serviceMission.findFirst.mockResolvedValue(null)
  m.db.serviceMission.create.mockResolvedValue({ id: 'new-mission' })
  m.db.serviceOffering.findUnique.mockResolvedValue({
    id: 'offering', active: true, title: 'Forfait', fixedPriceCents: 10000,
    prestataireProfileId: 'profile', prestataireProfile: active,
  })
  m.issueInvoice.mockResolvedValue({ id: 'invoice', number: 'INV-1', amountCents: 10000, status: 'issued' })
  for (const sink of sinks) sink.mockResolvedValue({ url: 'https://stripe.example.test/mocked', accountId: 'acct_mock' })
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

const connectRoutes = [
  { name: 'affiliate/connect', post: affiliate, sink: m.connect, kind: 'affiliate', dashboard: 'affiliate' },
  { name: 'affiliate/withdraw', post: withdraw, sink: m.connect, kind: 'affiliate', dashboard: 'affiliate' },
  { name: 'creator/connect', post: creator, sink: m.connect, kind: 'creator', dashboard: 'creators' },
  { name: 'franchise/connect', post: franchise, sink: m.connect, kind: 'franchise', dashboard: 'franchise' },
  { name: 'logistics/connect', post: logistics, sink: m.connect, kind: 'logistics', dashboard: 'logistics' },
  { name: 'supplier/connect', post: supplier, sink: m.supplier, kind: 'supplier', dashboard: 'supplier' },
  { name: 'prestataire/connect', post: prestataire, sink: m.prestataire, kind: 'prestataire', dashboard: 'prestataire' },
]
const checkoutRoutes = [
  { name: 'marketplace/orders/[id]/pay', sink: m.supply, post: (req: Request) => supply(req, { params: { id: 'order-alice' } }) },
  { name: 'prestataire-invoices/[missionId]/pay', sink: m.invoice, post: (req: Request) => pay(req, { params: { missionId: 'mission-alice' } }) },
  { name: 'prestataire-invoices/[missionId]/deposit', sink: m.deposit, post: (req: Request) => {
    m.db.serviceMission.findUnique.mockResolvedValue({ ...mission(), status: 'accepted', depositPct: 30 })
    return deposit(req, { params: { missionId: 'mission-alice' } })
  } },
  { name: 'prestataire-forfait/[offeringId]/order', sink: m.invoice, post: (req: Request) => forfait(req, { params: { offeringId: 'offering' } }) },
]
const allRoutes = [...connectRoutes, ...checkoutRoutes]
const maliciousHeaders: Record<string, string>[] = [
  { host: 'evil.example' },
  { 'x-forwarded-host': 'evil.example' },
  { 'x-forwarded-proto': 'http' },
  { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'javascript' },
  { 'x-forwarded-host': 'grubano.com,evil.example', 'x-forwarded-proto': 'https,http' },
  { 'x-forwarded-host': 'grubano.com@evil.example', 'x-forwarded-proto': '//evil.example' },
  { 'x-forwarded-host': 'grubano.com\\evil.example', 'x-forwarded-proto': 'http' },
]
const request = (headers: Record<string, string> = {}) => new Request('https://evil.example/api/ignored?origin=https://evil.example', {
  method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
  body: JSON.stringify({ operatorId: 'bob', accountId: 'acct_bob', origin: 'https://evil.example', amountCents: 1 }),
})

describe.each(allRoutes)('$name: trusted origin and existing gates', (route) => {
  it.each(['https://grubano.com', 'https://app.grubano.com'])('ignores hostile request URLs/headers with explicit %s', async (origin) => {
    vi.stubEnv('NEXTAUTH_URL', origin)
    for (const headers of maliciousHeaders) {
      route.sink.mockClear()
      expect((await route.post(request(headers))).status).toBe(200)
      const args = route.sink.mock.calls[0]
      const options = args[args.length - 1]
      if ('origin' in options) {
        expect(options.origin).toBe(origin)
        if (route.sink === m.supply) expect(options).toMatchObject({
          order: { id: 'order-alice', totalCents: 10000 }, supplierAccountId: 'acct_beneficiary',
        })
        else if (route.sink === m.deposit) expect(options).toMatchObject({
          depositCents: 3000, depositFeeCents: 150, prestataireAccountId: 'acct_beneficiary',
        })
        else expect(options).toMatchObject({ invoice: { amountCents: 10000 }, prestataireAccountId: 'acct_beneficiary' })
      }
      else {
        const dashboard = (route as typeof connectRoutes[number]).dashboard
        expect(options).toEqual({
          returnUrl: `${origin}/${dashboard}/dashboard?connect=return`,
          refreshUrl: `${origin}/${dashboard}/dashboard?connect=refresh`,
        })
      }
    }
    expect(m.payPartner).not.toHaveBeenCalled()
  })

  it.each([undefined, '', 'https://evil.example', 'http://grubano.com', 'https://grubano.com/path'])('fails closed with configuration %j', async (configured) => {
    vi.stubEnv('NEXTAUTH_URL', configured)
    expect((await route.post(request(maliciousHeaders[3]))).status).toBe(500)
    for (const sink of sinks) expect(sink).not.toHaveBeenCalled()
    expect(m.payPartner).not.toHaveBeenCalled()
  })

  it('preserves the flag gate before origin resolution', async () => {
    m.enabled = false
    vi.stubEnv('NEXTAUTH_URL', undefined)
    const response = await route.post(request())
    expect(response.status).toBe(route.name.startsWith('marketplace/') ? 403 : 404)
    expect(m.db.operator.findUnique).not.toHaveBeenCalled()
    expect(m.db.serviceMission.create).not.toHaveBeenCalled()
    for (const sink of sinks) expect(sink).not.toHaveBeenCalled()
  })

  it('preserves the unauthenticated gate before origin resolution', async () => {
    m.actor = null
    vi.stubEnv('NEXTAUTH_URL', undefined)
    expect((await route.post(request())).status).toBe(401)
    for (const sink of sinks) expect(sink).not.toHaveBeenCalled()
  })
})

describe.each(connectRoutes)('$name: same/different account isolation', (route) => {
  it.each(['alice', 'bob'])('uses only the session account for %s despite body/headers', async (actor) => {
    m.actor = actor
    expect((await route.post(request(maliciousHeaders[3]))).status).toBe(200)
    const args = route.sink.mock.calls[0]
    const entity = args[typeof args[0] === 'string' ? 1 : 0]
    const entityId = ['affiliate', 'franchise'].includes(route.kind) ? actor : `${route.kind}-${actor}`
    expect(entity).toMatchObject({ id: entityId })
    const account = entity.accountId ?? entity.stripeAccountId
    expect(account).toBe(`acct_${route.kind}-${actor}`)
    expect(m.payPartner).not.toHaveBeenCalled()
  })
})

describe('Checkout: owner and amount isolation', () => {
  it.each(checkoutRoutes.filter(route => !route.name.startsWith('prestataire-forfait/')))('$name refuses another account without starting Checkout', async (route) => {
    m.actor = 'bob'
    expect((await route.post(request(maliciousHeaders[3]))).status).toBe(403)
    for (const sink of sinks) expect(sink).not.toHaveBeenCalled()
    expect(m.issueInvoice).not.toHaveBeenCalled()
  })

  it.each(['alice', 'bob'])('forfait resumes/creates only for session %s with server amount', async (actor) => {
    m.actor = actor
    expect((await forfait(request(), { params: { offeringId: 'offering' } })).status).toBe(200)
    expect(m.db.serviceMission.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ restaurantOperatorId: actor }) }))
    expect(m.db.serviceMission.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ restaurantOperatorId: actor, quoteAmountCents: 10000 }) }))
    expect(m.invoice.mock.calls[0][0]).toMatchObject({ invoice: { amountCents: 10000 }, prestataireAccountId: 'acct_beneficiary', origin: 'https://grubano.com' })
  })

  it('protects the balance branch and preserves the server split/account', async () => {
    m.db.serviceMission.findUnique.mockResolvedValue({ ...mission(), depositPct: 30, depositStatus: 'paid' })
    expect((await pay(request(maliciousHeaders[3]), { params: { missionId: 'mission-alice' } })).status).toBe(200)
    expect(m.balance).toHaveBeenCalledWith({
      invoice: { id: 'invoice', number: 'INV-1' }, balanceCents: 7000, balanceFeeCents: 350,
      prestataireAccountId: 'acct_beneficiary', origin: 'https://grubano.com',
    })
    expect(m.invoice).not.toHaveBeenCalled()
  })
})
