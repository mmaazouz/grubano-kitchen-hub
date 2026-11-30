import { describe, it, expect, vi, beforeEach } from 'vitest'

// R95 — partner / creator / courier isolation between two fictitious accounts A and B.
// Creator, LogisticsProfile and SupplierProfile are keyed by a UNIQUE e-mail (no FK to Operator).
// Scenario that used to leak: A signs in as old@, changes its e-mail, B registers old@ and owns
// the creator / courier profiles on it. A's OLD JWT still says email=old@. Every route below must
// resolve A by the stable session id → A's CURRENT DB e-mail, and never reach B's rows.

const h = vi.hoisted(() => ({
  session:        vi.fn(),
  opFindUnique:   vi.fn(),
  creatorFind:    vi.fn(),
  creatorCreate:  vi.fn(),
  supplierFind:   vi.fn(),
  logisticsFind:  vi.fn(),
  restaurantMany: vi.fn(),
  payoutMany:     vi.fn(),
  earningMany:    vi.fn(),
  dishCreate:     vi.fn(),
  balance:        vi.fn(),
  syncConnect:    vi.fn(),
  payPartner:     vi.fn(),
}))

vi.mock('next-auth', () => ({ getServerSession: h.session }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    operator:         { findUnique: h.opFindUnique },
    creator:          { findUnique: h.creatorFind, create: h.creatorCreate },
    supplierProfile:  { findUnique: h.supplierFind },
    logisticsProfile: { findUnique: h.logisticsFind },
    restaurant:       { findMany: h.restaurantMany },
    payout:           { findMany: h.payoutMany },
    courierEarning:   { findMany: h.earningMany },
    creatorDish:      { create: h.dishCreate },
  },
}))
vi.mock('@/lib/partner-balance', () => ({ computePartnerBalance: h.balance }))
vi.mock('@/lib/connect-onboarding', () => ({
  isConnectOnboardingEnabled: () => true,
  startConnectOnboarding: vi.fn(),
  syncConnectStatus: h.syncConnect,
}))
vi.mock('@/lib/creator-payout', () => ({ isLogisticsPayoutEnabled: () => true, payPartner: h.payPartner }))
vi.mock('@/lib/payout-threshold', () => ({ payoutMinCents: () => 1000 }))
vi.mock('@/lib/creator-account', () => ({ isCreatorEnabled: () => true }))
vi.mock('@/lib/logistics-account', () => ({ isLogisticsEnabled: () => true }))
vi.mock('@/lib/creator-roles', () => ({ readCreatorRoles: vi.fn(async () => ({ isChef: true, isInfluencer: true })) }))
vi.mock('@/lib/dish-submit', () => ({ runDishVetting: vi.fn() }))
vi.mock('@/lib/trusted-origin', () => ({ trustedOrigin: () => 'http://localhost' }))

import { resolveSessionAccount, sameAccountEmail } from '@/lib/session-account'
import { GET as partnerBalance } from '@/app/api/partner/balance/route'
import { GET as partnerPayouts } from '@/app/api/partner/payouts/route'
import { GET as logisticsEarnings } from '@/app/api/logistics/earnings/route'
import { GET as creatorConnect } from '@/app/api/creator/connect/route'
import { POST as createDish } from '@/app/api/creators/dishes/route'
import { POST as logisticsWithdraw } from '@/app/api/logistics/withdraw/route'

type Op = { id: string; email: string; role: string; status: string; operatorRoles: Array<{ role: string }> }

let ops: Record<string, Op>
// Profiles keyed by e-mail. B owns everything on old@ ; A owns its own on a-new@.
const PROFILES = {
  'old@grubano.test':   { creator: 'cr_B', supplier: 'sp_B', courier: 'lp_B' },
  'a-new@grubano.test': { creator: 'cr_A', supplier: null as string | null, courier: 'lp_A' },
} as Record<string, { creator: string | null; supplier: string | null; courier: string | null }>

const byEmail = (kind: 'creator' | 'supplier' | 'courier') =>
  async ({ where }: { where: { email?: string } }) => {
    const p = where.email ? PROFILES[where.email.toLowerCase()] : undefined
    const id = p?.[kind]
    return id ? { id, email: where.email, stripeAccountId: null, payoutStatus: 'none', referralCode: null, referralLinkSlug: null } : null
  }

// A's OLD JWT: its own stable id, but the e-mail it had at sign-in — now B's.
const STALE_A = { id: 'op_A', email: 'old@grubano.test', role: 'creator', roles: ['creator'] }

beforeEach(() => {
  vi.clearAllMocks()
  ops = {
    op_A: { id: 'op_A', email: 'a-new@grubano.test', role: 'creator', status: 'active', operatorRoles: [{ role: 'logistics' }] },
    op_B: { id: 'op_B', email: 'old@grubano.test',   role: 'creator', status: 'active', operatorRoles: [{ role: 'supplier' }, { role: 'logistics' }] },
  }
  h.session.mockResolvedValue({ user: STALE_A })
  h.opFindUnique.mockImplementation(async ({ where }: { where: { id?: string; email?: string } }) => {
    if (where.email !== undefined) throw new Error('R95 violation: operator looked up by e-mail')
    return where.id ? ops[where.id] ?? null : null
  })
  h.creatorFind.mockImplementation(byEmail('creator'))
  h.supplierFind.mockImplementation(byEmail('supplier'))
  h.logisticsFind.mockImplementation(byEmail('courier'))
  h.restaurantMany.mockImplementation(async ({ where }: { where: { operatorId: string } }) =>
    where.operatorId === 'op_A' ? [{ id: 'r_A', name: 'Resto A' }] : [{ id: 'r_B', name: 'Resto B' }])
  h.payoutMany.mockImplementation(async ({ where }: { where: { creatorId: string } }) =>
    [{ id: `po_${where.creatorId}`, amountCents: 100, currency: 'eur', status: 'paid', paidAt: null, stripeTransferId: null, createdAt: new Date(0) }])
  h.earningMany.mockResolvedValue([])
  h.balance.mockImplementation(async (kind: string, id: string) => ({ kind, id, earnedCents: 0, paidCents: 0, availableCents: 0 }))
  h.syncConnect.mockResolvedValue('none')
})

const touchedIds = (spy: ReturnType<typeof vi.fn>) => JSON.stringify(spy.mock.calls)

describe('R95 — resolveSessionAccount', () => {
  it('stale JWT e-mail is ignored: the account is A with A’s CURRENT DB e-mail', async () => {
    const r = await resolveSessionAccount()
    expect(r).toEqual({ ok: true, account: expect.objectContaining({ id: 'op_A', email: 'a-new@grubano.test' }) })
  })

  it.each([
    ['no session',             () => h.session.mockResolvedValue(null),                                     401],
    ['session without id',     () => h.session.mockResolvedValue({ user: { email: 'old@grubano.test' } }), 401],
    ['client-shaped id object', () => h.session.mockResolvedValue({ user: { id: { $ne: null } } }),         401],
    ['unknown operator',       () => { delete ops.op_A },                                                    401],
    ['suspended',              () => { ops.op_A.status = 'suspended' },                                      403],
    ['pending (cannot sign in)', () => { ops.op_A.status = 'pending' },                                      403],
    ['unusable DB e-mail',     () => { ops.op_A.email = 'not-an-email' },                                    403],
    ['DB error',               () => h.opFindUnique.mockRejectedValue(new Error('down')),                    503],
    ['session decode error',   () => h.session.mockRejectedValue(new Error('jwt')),                          503],
  ])('%s → refused (%s)', async (_l, arrange, status) => {
    ;(arrange as () => void)()
    expect(await resolveSessionAccount()).toEqual({ ok: false, status })
  })

  it('role option: multi-role account keeps a SECONDARY role; a role not held is refused', async () => {
    expect((await resolveSessionAccount({ role: 'logistics' })).ok).toBe(true)
    expect(await resolveSessionAccount({ role: 'supplier' })).toEqual({ ok: false, status: 403 })
  })

  it('sameAccountEmail is case-insensitive and rejects non-strings', () => {
    expect(sameAccountEmail('A-New@Grubano.test', 'a-new@grubano.test')).toBe(true)
    expect(sameAccountEmail(null, 'a@b')).toBe(false)
    expect(sameAccountEmail('b@b', 'a@b')).toBe(false)
  })
})

describe('R95 — GET /api/partner/balance (A vs B)', () => {
  it('A with a stale JWT sees ONLY A’s creator + A’s restaurants, never B’s creator / supplier / restaurants', async () => {
    const res = await partnerBalance()
    expect(res.status).toBe(200)
    const ids = touchedIds(h.balance)
    expect(ids).toContain('cr_A')
    expect(ids).toContain('r_A')
    expect(ids).not.toMatch(/cr_B|sp_B|r_B/)
    expect(h.restaurantMany).toHaveBeenCalledWith(expect.objectContaining({ where: { operatorId: 'op_A', archivedAt: null } }))
  })

  it('B sees B’s own balances (legit owner)', async () => {
    h.session.mockResolvedValue({ user: { id: 'op_B', email: 'old@grubano.test' } })
    await partnerBalance()
    const ids = touchedIds(h.balance)
    expect(ids).toContain('cr_B')
    expect(ids).toContain('sp_B')
    expect(ids).not.toMatch(/cr_A|r_A/)
  })

  it.each([
    ['suspended A', () => { ops.op_A.status = 'suspended' }, 403],
    ['no id',       () => h.session.mockResolvedValue({ user: { email: 'old@grubano.test' } }), 401],
    ['DB error',    () => h.opFindUnique.mockRejectedValue(new Error('down')), 503],
  ])('%s → %s and no balance is computed', async (_l, arrange, status) => {
    ;(arrange as () => void)()
    expect((await partnerBalance()).status).toBe(status)
    expect(h.balance).not.toHaveBeenCalled()
    expect(h.restaurantMany).not.toHaveBeenCalled()
  })

  it('a profile row whose e-mail does not match the account is ignored (ambiguous ownership)', async () => {
    h.creatorFind.mockResolvedValue({ id: 'cr_X', email: 'someone-else@grubano.test' })
    await partnerBalance()
    expect(touchedIds(h.balance)).not.toContain('cr_X')
  })
})

describe('R95 — GET /api/partner/payouts', () => {
  it('stale JWT: A gets A’s payouts only', async () => {
    const body = await (await partnerPayouts()).json()
    expect(body.payouts.map((p: { id: string }) => p.id)).toEqual(['po_cr_A'])
    expect(touchedIds(h.payoutMany)).not.toContain('cr_B')
  })

  it('suspended → 403, nothing read', async () => {
    ops.op_A.status = 'suspended'
    expect((await partnerPayouts()).status).toBe(403)
    expect(h.payoutMany).not.toHaveBeenCalled()
  })
})

describe('R95 — GET /api/logistics/earnings', () => {
  it('stale JWT: earnings read for courier lp_A only', async () => {
    expect((await logisticsEarnings()).status).toBe(200)
    expect(touchedIds(h.earningMany)).toContain('lp_A')
    expect(touchedIds(h.earningMany)).not.toContain('lp_B')
  })

  it('no id / DB error → refused, no earnings read', async () => {
    h.session.mockResolvedValue({ user: { email: 'old@grubano.test' } })
    expect((await logisticsEarnings()).status).toBe(401)
    h.session.mockResolvedValue({ user: STALE_A })
    h.opFindUnique.mockRejectedValue(new Error('down'))
    expect((await logisticsEarnings()).status).not.toBe(200)
    expect(h.earningMany).not.toHaveBeenCalled()
  })
})

describe('R95 — GET /api/creator/connect (Stripe Connect state)', () => {
  it('stale JWT: Connect sync runs for cr_A, never cr_B', async () => {
    expect((await creatorConnect()).status).toBe(200)
    expect(touchedIds(h.syncConnect)).toContain('cr_A')
    expect(touchedIds(h.syncConnect)).not.toContain('cr_B')
  })

  it('suspended → refused, no Stripe sync', async () => {
    ops.op_A.status = 'suspended'
    expect((await creatorConnect()).status).toBe(401)
    expect(h.syncConnect).not.toHaveBeenCalled()
  })
})

describe('R95 — POST /api/creators/dishes (find-or-create Creator)', () => {
  const body = () => new Request('http://localhost/api/creators/dishes', {
    // A VALID draft body: the Creator lookup / create happens AFTER zod parsing (review R95: an
    // empty body 400s before the lookup and made this test vacuous).
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: 'Gnocchi test', description: 'Recette fictive de test R95', ingredients: ['pomme de terre'],
      cuisineType: 'italienne', suggestedPrice: 12, saveAsDraft: true,
    }),
  })

  it('a stale JWT never creates a Creator row on B’s address, nor attaches to B’s creator', async () => {
    const seen: string[] = []
    h.creatorFind.mockImplementation(async ({ where }: { where: { email: string } }) => { seen.push(where.email); return null })
    h.creatorCreate.mockImplementation(async ({ data }: { data: { email: string } }) => ({ id: 'cr_new', email: data.email }))
    h.dishCreate.mockResolvedValue({ id: 'dish_1' })
    const res = await createDish(body())
    expect(res.status).toBeLessThan(300)
    expect(seen).toEqual(['a-new@grubano.test'])
    expect(h.creatorCreate).toHaveBeenCalledTimes(1)
    expect(h.creatorCreate.mock.calls[0][0].data.email).toBe('a-new@grubano.test')
    expect(h.dishCreate.mock.calls[0][0].data.creatorId).toBe('cr_new')
  })

  it.each([
    ['suspended', () => { ops.op_A.status = 'suspended' }],
    ['DB error',  () => h.opFindUnique.mockRejectedValue(new Error('down'))],
  ])('%s → refused before any Creator / dish write', async (_l, arrange) => {
    ;(arrange as () => void)()
    const res = await createDish(body())
    expect(res.status).toBeGreaterThanOrEqual(401)
    expect(h.creatorCreate).not.toHaveBeenCalled()
    expect(h.dishCreate).not.toHaveBeenCalled()
  })
})

// Review R95: the ONLY route in scope that MOVES money. A stale JWT must pay A's courier profile
// (resolved through A's current DB e-mail), never B's; any identity failure → no payPartner.
describe('R95 — POST /api/logistics/withdraw (money)', () => {
  const FISCAL = { registeredAddress: '1 rue fictive', taxId: 'FR000', taxIdCountry: 'FR', dateOfBirth: new Date(0), sellerType: 'individual' }
  beforeEach(() => {
    Object.assign(ops.op_A, FISCAL); Object.assign(ops.op_B, FISCAL)
    h.balance.mockImplementation(async (kind: string, id: string) => ({ kind, id, earnedCents: 5000, paidCents: 0, availableCents: 5000 }))
    h.syncConnect.mockResolvedValue('active')
    h.payPartner.mockResolvedValue({ status: 'paid', amountCents: 5000, stripeTransferId: 'tr_fake' })
  })

  it('stale JWT carrying B’s old address pays A’s profile (lp_A), never lp_B', async () => {
    const res = await logisticsWithdraw()
    expect(res.status).toBe(200)
    expect(h.payPartner).toHaveBeenCalledTimes(1)
    expect(h.payPartner).toHaveBeenCalledWith('logistics', 'lp_A')
    expect(touchedIds(h.balance)).not.toContain('lp_B')
    expect(touchedIds(h.syncConnect)).not.toContain('lp_B')
  })

  it.each([
    ['DB error',      () => h.opFindUnique.mockRejectedValue(new Error('down'))],
    ['suspended',     () => { ops.op_A.status = 'suspended' }],
    ['no session id', () => h.session.mockResolvedValue({ user: { email: 'old@grubano.test' } })],
  ])('%s → refused, payPartner never called, no balance / Stripe read', async (_l, arrange) => {
    ;(arrange as () => void)()
    const res = await logisticsWithdraw()
    expect(res.status).toBe(401)
    expect(h.payPartner).not.toHaveBeenCalled()
    expect(h.balance).not.toHaveBeenCalled()
    expect(h.syncConnect).not.toHaveBeenCalled()
  })
})
