import { describe, it, expect, beforeEach, vi } from 'vitest'

// R95 - operator resolution by the stable session id, never the e-mail.
// Two fictitious accounts: A (op_A, restaurant rA) and B (op_B, restaurant rB). A changed
// its e-mail and B later took A's OLD e-mail: A's JWT still carries that stale e-mail.
// Locks, per route: A cannot read/modify B's data; the lookup is `where: { id }` and never
// `where: { email }`; suspended / unknown / no-id / DB-error callers are refused with no
// write and no Stripe call; the legitimate owner and the DB admin still succeed.

const { db, sessionMock, stripe } = vi.hoisted(() => ({
  db: {
    operator:    { findUnique: vi.fn(), update: vi.fn() },
    restaurant:  { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    ledgerEntry: { findMany: vi.fn() },
    invoice:     { findMany: vi.fn() },
  },
  sessionMock: vi.fn(),
  stripe: {
    createExpressAccount: vi.fn(), createOnboardingLink: vi.fn(),
    retrieveAccount: vi.fn(), mapAccountStatus: vi.fn(),
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: sessionMock }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/stripe', () => stripe)
vi.mock('next/headers', () => ({ cookies: () => ({ get: () => undefined }) }))

import { GET as summaryGET } from '@/app/api/restaurants/[id]/finance/summary/route'
import { GET as invoicesGET } from '@/app/api/restaurants/[id]/invoices/route'
import { GET as connectGET, POST as connectPOST } from '@/app/api/restaurants/[id]/connect/route'
import { GET as dac7GET, POST as dac7POST } from '@/app/api/operator/dac7/route'
import { resolveEstablishmentScope } from '@/lib/establishment-scope'

const SHARED_EMAIL = 'shared@example.com' // A's old e-mail, now B's

const restaurantOf = (operatorId: string) => ({
  id: operatorId === 'op_A' ? 'rA' : 'rB', operatorId, name: 'R', address: 'x', city: 'y',
  stripeAccountId: 'acct_1', stripeAccountStatus: 'active', stripeOnboardedAt: new Date(),
  commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null,
})

const base = { registeredAddress: '', taxId: '', taxIdCountry: '', dateOfBirth: null, sellerType: null }
const OPS: Record<string, Record<string, unknown>> = {
  op_A:     { id: 'op_A',     role: 'restaurant', status: 'active', ...base },
  op_B:     { id: 'op_B',     role: 'restaurant', status: 'active', ...base },
  op_ADMIN: { id: 'op_ADMIN', role: 'admin',      status: 'active', ...base },
}

const call = () => new Request('http://t/x')
const ctx = (id: string) => ({ params: { id } })
const sessionOf = (id: string | undefined, email = SHARED_EMAIL) =>
  sessionMock.mockResolvedValue({ user: { ...(id ? { id } : {}), email } })

function noEmailLookup() {
  for (const [args] of db.operator.findUnique.mock.calls as Array<[{ where: Record<string, unknown> }]>) {
    expect(args.where).not.toHaveProperty('email')
  }
}
function noWriteNoStripe() {
  expect(db.restaurant.update).not.toHaveBeenCalled()
  expect(db.operator.update).not.toHaveBeenCalled()
  expect(stripe.createExpressAccount).not.toHaveBeenCalled()
  expect(stripe.createOnboardingLink).not.toHaveBeenCalled()
  expect(stripe.retrieveAccount).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  OPS.op_A.status = 'active'
  OPS.op_A.role = 'restaurant'
  db.operator.findUnique.mockImplementation(({ where }: { where: { id?: string; email?: string } }) =>
    Promise.resolve(where.id ? (OPS[where.id] ?? null) : null))
  db.restaurant.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
    Promise.resolve(where.id === 'rA' ? restaurantOf('op_A') : where.id === 'rB' ? restaurantOf('op_B') : null))
  db.restaurant.findMany.mockImplementation(({ where }: { where: { operatorId: string } }) =>
    Promise.resolve(where.operatorId === 'op_A' ? [{ id: 'rA' }] : where.operatorId === 'op_B' ? [{ id: 'rB' }] : []))
  db.ledgerEntry.findMany.mockResolvedValue([])
  db.invoice.findMany.mockResolvedValue([])
  db.operator.update.mockResolvedValue({ ...base })
  stripe.retrieveAccount.mockResolvedValue({ charges_enabled: true, payouts_enabled: true, details_submitted: true })
  stripe.mapAccountStatus.mockReturnValue('active')
  stripe.createOnboardingLink.mockResolvedValue({ url: 'https://stripe/x' })
})

const restaurantRoutes: Array<[string, (rid: string) => Promise<Response | undefined>]> = [
  ['finance/summary GET', (rid) => summaryGET(call(), ctx(rid))],
  ['invoices GET',        (rid) => invoicesGET(call(), ctx(rid))],
  ['connect GET',         (rid) => connectGET(call(), ctx(rid))],
  ['connect POST',        (rid) => connectPOST(call(), ctx(rid))],
]

describe.each(restaurantRoutes)('%s', (_name, run) => {
  it("A's session cannot reach B's restaurant: 403, no read, no write, no Stripe call", async () => {
    sessionOf('op_A')
    const res = await run('rB')
    expect(res?.status).toBe(403)
    expect(db.ledgerEntry.findMany).not.toHaveBeenCalled()
    expect(db.invoice.findMany).not.toHaveBeenCalled()
    noWriteNoStripe()
  })

  it("stale e-mail: session { id: op_A, email: B's e-mail } resolves A, never B", async () => {
    sessionOf('op_A', SHARED_EMAIL)
    expect((await run('rB'))?.status).toBe(403)
    expect((await run('rA'))?.status).toBe(200)
    expect(db.operator.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'op_A' } }))
    noEmailLookup()
  })

  it('suspended A: 401, restaurant never read, nothing written', async () => {
    OPS.op_A.status = 'suspended'
    sessionOf('op_A')
    const res = await run('rA')
    expect(res?.status).toBe(401)
    expect(db.restaurant.findUnique).not.toHaveBeenCalled()
    noWriteNoStripe()
  })

  it('session without id (e-mail only): 401, no lookup', async () => {
    sessionOf(undefined)
    expect((await run('rA'))?.status).toBe(401)
    expect(db.operator.findUnique).not.toHaveBeenCalled()
    noWriteNoStripe()
  })

  it('no session: 401', async () => {
    sessionMock.mockResolvedValue(null)
    expect((await run('rA'))?.status).toBe(401)
    noWriteNoStripe()
  })

  it('DB error on the operator lookup: refused, no 200, no write', async () => {
    sessionOf('op_A')
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    const res = await run('rA')
    expect(res?.status).toBe(401)
    noWriteNoStripe()
  })

  it('legit owner A on rA: 200', async () => {
    sessionOf('op_A')
    expect((await run('rA'))?.status).toBe(200)
    noEmailLookup()
  })

  it("DB admin keeps the admin bypass on B's restaurant", async () => {
    sessionOf('op_ADMIN', 'admin@example.com')
    expect((await run('rB'))?.status).toBe(200)
  })

  it('a JWT-claimed admin role is ignored: the DB role decides', async () => {
    sessionMock.mockResolvedValue({ user: { id: 'op_A', email: 'a@x', role: 'admin' } })
    expect((await run('rB'))?.status).toBe(403)
  })
})

describe('operator/dac7 (self-scoped read + write)', () => {
  const post = () =>
    dac7POST(new Request('http://t/x', { method: 'POST', body: JSON.stringify({ taxId: 'T1' }) }))

  it('stale e-mail resolves A by id: the write targets op_A only, never B', async () => {
    sessionOf('op_A', SHARED_EMAIL)
    expect((await dac7GET()).status).toBe(200)
    expect((await post()).status).toBe(200)
    expect(db.operator.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'op_A' } }))
    noEmailLookup()
  })

  it.each([
    ['suspended', () => { OPS.op_A.status = 'suspended'; sessionOf('op_A') }],
    ['no id', () => sessionOf(undefined)],
    ['no session', () => sessionMock.mockResolvedValue(null)],
    ['DB error', () => { sessionOf('op_A'); db.operator.findUnique.mockRejectedValue(new Error('db down')) }],
  ])('%s: 401 on GET and POST, no write', async (_n, arrange) => {
    arrange()
    const g = await dac7GET()
    const p = await post()
    expect(g.status).toBe(401)
    expect(p.status).toBe(401)
    expect(db.operator.update).not.toHaveBeenCalled()
  })
})

describe('lib/establishment-scope', () => {
  it("stale e-mail: resolves A by id and scopes to A's establishments only", async () => {
    sessionOf('op_A', SHARED_EMAIL)
    const scope = await resolveEstablishmentScope()
    expect(scope).toMatchObject({ ok: true, operatorId: 'op_A', ownedIds: ['rA'], restaurantId: 'rA' })
    noEmailLookup()
  })

  it("A cannot target B's establishment explicitly: 403", async () => {
    sessionOf('op_A')
    expect(await resolveEstablishmentScope('rB')).toMatchObject({ ok: false, status: 403 })
  })

  it('suspended: 401', async () => {
    OPS.op_A.status = 'suspended'
    sessionOf('op_A')
    expect(await resolveEstablishmentScope()).toMatchObject({ ok: false, status: 401 })
  })

  it('no id / no session / DB error: 401', async () => {
    sessionOf(undefined)
    expect(await resolveEstablishmentScope()).toMatchObject({ ok: false, status: 401 })
    sessionMock.mockResolvedValue(null)
    expect(await resolveEstablishmentScope()).toMatchObject({ ok: false, status: 401 })
    sessionOf('op_A')
    db.operator.findUnique.mockRejectedValue(new Error('db down'))
    expect(await resolveEstablishmentScope()).toMatchObject({ ok: false, status: 401 })
  })

  it('role gate kept: a non-restaurant DB role is 403; admin allowed', async () => {
    OPS.op_A.role = 'consumer'
    sessionOf('op_A')
    expect(await resolveEstablishmentScope()).toMatchObject({ ok: false, status: 403 })
    sessionOf('op_ADMIN')
    expect(await resolveEstablishmentScope()).toMatchObject({ ok: true, role: 'admin' })
  })
})
