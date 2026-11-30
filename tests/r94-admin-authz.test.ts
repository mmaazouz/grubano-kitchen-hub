import { describe, it, expect, vi, beforeEach } from 'vitest'

// R94 — admin authorization re-read from the DB by the STABLE session id.
// A JWT is filled at sign-in and never refreshed: a revoked or suspended admin, or a session
// whose e-mail now belongs to someone else, must not reach any money / irreversible / PII route.
// Every refusal must happen BEFORE any financial effect (engine spies never called).

const h = vi.hoisted(() => ({
  session:          vi.fn(),
  opFindUnique:     vi.fn(),
  roleFindMany:     vi.fn(),
  orderFindUnique:  vi.fn(),
  audit:            vi.fn(),
  executeRefund:    vi.fn(),
  payCreator:       vi.fn(),
  runCreator:       vi.fn(),
  settleFranchisor: vi.fn(),
  runFranchise:     vi.fn(),
  dac7Aggregate:    vi.fn(),
}))

vi.mock('next-auth', () => ({ getServerSession: h.session }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    operator:     { findUnique: h.opFindUnique },
    operatorRole: { findMany: h.roleFindMany },
    order:        { findUnique: h.orderFindUnique },
  },
}))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: () => null }))
vi.mock('@/lib/admin-audit', () => ({ recordAdminAudit: h.audit, CRON_ACTOR_ID: 'cron' }))
vi.mock('@/lib/refund', () => ({ isRefundsEnabled: () => true, executeRefund: h.executeRefund }))
vi.mock('@/lib/refund-dispute-guard', () => ({ assertChargeNotDisputed: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/refund-preflight', () => ({ preflightRefundFunding: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/transactional-emails', () => ({
  sendRefundConfirmation: vi.fn(),
  refundEmailDedupeKey: vi.fn(() => 'k'),
}))
vi.mock('@/lib/creator-payout', () => ({
  isCreatorPayoutEnabled: () => true,
  payCreator: h.payCreator,
  runCreatorPayouts: h.runCreator,
}))
vi.mock('@/lib/creator-account', () => ({ isCreatorEnabled: () => true }))
vi.mock('@/lib/franchise-settlement', () => ({
  isFranchiseSettlementEnabled: () => true,
  settleFranchisor: h.settleFranchisor,
  runFranchiseSettlements: h.runFranchise,
}))
vi.mock('@/lib/franchise-account', () => ({ isFranchiseEnabled: () => true }))
vi.mock('@/lib/dac7', () => ({ aggregateDac7Year: h.dac7Aggregate, toDac7Csv: () => 'csv' }))

import { checkAdmin } from '@/lib/admin-guard'
import { requireRefundAdmin } from '@/lib/refund-route-guard'
import { POST as refundsRun } from '@/app/api/admin/refunds/run/route'
import { POST as creatorPayoutsRun } from '@/app/api/admin/creator-payouts/run/route'
import { POST as franchiseSettlementsRun } from '@/app/api/admin/franchise-settlements/run/route'
import { GET as dac7Export } from '@/app/api/admin/dac7/export/route'

type Row = { id: string; role: string; name: string | null; email: string; status: string }

// The DB: op_A is the caller. op_B is a REAL admin who now owns the e-mail op_A's JWT carries.
let rows: Record<string, Row>
let roleRows: Record<string, string[]>

const ADMIN_A: Row = { id: 'op_A', role: 'admin', name: 'A', email: 'a-db@grubano.test', status: 'active' }

function sessionFor(user: Record<string, unknown> | null) {
  h.session.mockResolvedValue(user === null ? null : { user })
}

const JWT_ADMIN_A = { id: 'op_A', role: 'admin', roles: ['admin'], email: 'boss@grubano.test' }

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.INTERNAL_CRON_TOKEN
  rows = {
    op_A: { ...ADMIN_A },
    op_B: { id: 'op_B', role: 'admin', name: 'B', email: 'boss@grubano.test', status: 'active' },
  }
  roleRows = {}
  h.opFindUnique.mockImplementation(async ({ where }: { where: { id?: string; email?: string } }) => {
    if (where.id !== undefined) return rows[where.id] ?? null
    if (where.email !== undefined) return Object.values(rows).find((r) => r.email === where.email) ?? null
    return null
  })
  h.roleFindMany.mockImplementation(async ({ where }: { where: { operatorId: string } }) =>
    (roleRows[where.operatorId] ?? []).map((role) => ({ role })))
  h.orderFindUnique.mockResolvedValue({ stripePaymentIntentId: null })
  h.executeRefund.mockResolvedValue({ ok: false, status: 409, error: 'stub' })
  h.payCreator.mockResolvedValue({ ok: true })
  h.runCreator.mockResolvedValue({ ok: true, results: [] })
  h.settleFranchisor.mockResolvedValue({ ok: true })
  h.runFranchise.mockResolvedValue({ ok: true, results: [] })
  h.dac7Aggregate.mockResolvedValue({ year: 2025, sellers: [] })
  sessionFor(JWT_ADMIN_A)
})

const post = (body: unknown) =>
  new Request('http://localhost/api/x', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })

const moneyRoutes = [
  { name: 'refunds/run',             call: () => refundsRun(post({ orderId: 'ord_1', amountCents: 100 })),         spies: () => [h.executeRefund] },
  { name: 'creator-payouts/run',     call: () => creatorPayoutsRun(post({ creatorId: 'cr_1' })),                   spies: () => [h.payCreator, h.runCreator] },
  { name: 'franchise-settlements/run', call: () => franchiseSettlementsRun(post({ operatorId: 'op_F' })),         spies: () => [h.settleFranchisor, h.runFranchise] },
]

function expectNoMoney(spies: Array<ReturnType<typeof vi.fn>>) {
  for (const s of spies) expect(s).not.toHaveBeenCalled()
}

describe('R94 — checkAdmin never trusts the JWT', () => {
  it('never queries the operator by e-mail', async () => {
    await checkAdmin()
    await checkAdmin({ primaryOnly: true })
    for (const [arg] of h.opFindUnique.mock.calls) expect(arg.where).toEqual({ id: 'op_A' })
  })

  it('503 (refused, never granted) when the DB lookup throws', async () => {
    h.opFindUnique.mockRejectedValue(new Error('db down'))
    expect(await checkAdmin()).toMatchObject({ ok: false, status: 503 })
    expect(await checkAdmin({ primaryOnly: true })).toMatchObject({ ok: false, status: 503 })
  })

  it('503 when getServerSession itself throws', async () => {
    h.session.mockRejectedValue(new Error('jwt decode'))
    expect(await checkAdmin()).toMatchObject({ ok: false, status: 503 })
    expect(h.opFindUnique).not.toHaveBeenCalled()
  })

  it('primaryOnly keeps the historical primary-role rule: a SECONDARY-only admin is refused', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    roleRows.op_A = ['admin']
    expect(await checkAdmin()).toMatchObject({ ok: true })
    expect(await checkAdmin({ primaryOnly: true })).toMatchObject({ ok: false, status: 403 })
    expect(h.roleFindMany).toHaveBeenCalledTimes(1) // primaryOnly never consults the role set
  })

  it('primaryRoles allow-list is honoured verbatim and nothing else', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    expect(await checkAdmin({ primaryOnly: true, primaryRoles: ['admin', 'restaurant'] })).toMatchObject({ ok: true })
    rows.op_A = { ...ADMIN_A, role: 'creator' }
    expect(await checkAdmin({ primaryOnly: true, primaryRoles: ['admin', 'restaurant'] })).toMatchObject({ ok: false, status: 403 })
  })

  it('returns the DB identity, not the JWT one', async () => {
    const g = await checkAdmin()
    expect(g).toEqual({ ok: true, admin: { id: 'op_A', role: 'admin', name: 'A', email: 'a-db@grubano.test' } })
  })
})

describe.each(moneyRoutes)('R94 — POST /api/admin/$name', ({ call, spies }) => {
  it('stale admin JWT (DB role is now consumer) → 403, no money', async () => {
    rows.op_A = { ...ADMIN_A, role: 'consumer' }
    const res = await call()
    expect(res.status).toBe(403)
    expectNoMoney(spies())
  })

  it('revoked admin (primary role demoted, no role rows) → 403, no money', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    const res = await call()
    expect(res.status).toBe(403)
    expectNoMoney(spies())
  })

  it('suspended admin → 403, no money', async () => {
    rows.op_A = { ...ADMIN_A, status: 'suspended' }
    const res = await call()
    expect(res.status).toBe(403)
    expectNoMoney(spies())
  })

  it('pending_review admin → 403, no money', async () => {
    rows.op_A = { ...ADMIN_A, status: 'pending_review' }
    expect((await call()).status).toBe(403)
    expectNoMoney(spies())
  })

  it('session without id (e-mail + role admin only) → 401, DB never read, no money', async () => {
    sessionFor({ email: 'boss@grubano.test', role: 'admin', roles: ['admin'] })
    const res = await call()
    expect(res.status).toBe(401)
    expect(h.opFindUnique).not.toHaveBeenCalled()
    expectNoMoney(spies())
  })

  it('no session → 401, no money', async () => {
    sessionFor(null)
    expect((await call()).status).toBe(401)
    expectNoMoney(spies())
  })

  it('old e-mail re-assigned to admin B: caller A (now consumer) is refused, B is never reached', async () => {
    rows.op_A = { ...ADMIN_A, role: 'consumer', email: 'a-new@grubano.test' }
    const res = await call()
    expect(res.status).toBe(403)
    for (const [arg] of h.opFindUnique.mock.calls) expect(arg.where).not.toHaveProperty('email')
    expectNoMoney(spies())
  })

  it('operator row vanished (deleted account) → 403, no money', async () => {
    delete rows.op_A
    expect((await call()).status).toBe(403)
    expectNoMoney(spies())
  })

  it('DB error during the admin lookup → 503, no money', async () => {
    h.opFindUnique.mockRejectedValue(new Error('ECONNRESET'))
    expect((await call()).status).toBe(503)
    expectNoMoney(spies())
  })

  it('secondary-only admin (role row) → 403: the primary-role rule of this money route is NOT widened', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    roleRows.op_A = ['admin']
    expect((await call()).status).toBe(403)
    expectNoMoney(spies())
  })

  it('valid active admin → the engine runs exactly once', async () => {
    await call()
    const called = spies().filter((s) => s.mock.calls.length > 0)
    expect(called).toHaveLength(1)
    expect(called[0]).toHaveBeenCalledTimes(1)
  })

})

describe('R94 — refunds/run audit actor comes from the DB row', () => {
  it('valid admin → engine called once with the request amounts; identity resolved by id only', async () => {
    await refundsRun(post({ orderId: 'ord_1', amountCents: 100 }))
    expect(h.executeRefund).toHaveBeenCalledTimes(1)
    expect(h.executeRefund.mock.calls[0][0]).toMatchObject({ orderId: 'ord_1', amountCents: 100 })
    expect(h.opFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'op_A' } }))
  })

  it('cron token opens it; a wrong token falls back to the session gate', async () => {
    process.env.INTERNAL_CRON_TOKEN = 'tok-test-1234567890'
    sessionFor(null)
    const ok = post({ orderId: 'ord_1', amountCents: 100 })
    ok.headers.set('x-internal-token', 'tok-test-1234567890')
    await refundsRun(ok)
    expect(h.executeRefund).toHaveBeenCalledTimes(1)
    expect(h.opFindUnique).not.toHaveBeenCalled()

    h.executeRefund.mockClear()
    const bad = post({ orderId: 'ord_1', amountCents: 100 })
    bad.headers.set('x-internal-token', 'tok-test-WRONG')
    expect((await refundsRun(bad)).status).toBe(401)
    expect(h.executeRefund).not.toHaveBeenCalled()
  })
})

describe('R94 — DAC7 export (PII, role-set rule preserved)', () => {
  const get = () => dac7Export(new Request('http://localhost/api/admin/dac7/export?year=2025'))

  it('valid admin → 200 and the aggregate is read', async () => {
    expect((await get()).status).toBe(200)
    expect(h.dac7Aggregate).toHaveBeenCalledTimes(1)
  })

  it('multi-role admin (secondary admin row) is still accepted — same rule as the JWT roles check', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    roleRows.op_A = ['admin']
    expect((await get()).status).toBe(200)
  })

  it.each([
    ['stale JWT (DB consumer)', () => { rows.op_A = { ...ADMIN_A, role: 'consumer' } }, 403],
    ['revoked secondary admin', () => { rows.op_A = { ...ADMIN_A, role: 'restaurant' }; roleRows.op_A = [] }, 403],
    ['suspended', () => { rows.op_A = { ...ADMIN_A, status: 'suspended' } }, 403],
    ['no id', () => sessionFor({ email: 'boss@grubano.test', role: 'admin' }), 401],
    ['DB error', () => h.opFindUnique.mockRejectedValue(new Error('down')), 503],
  ])('%s → refused and NO personal data is read', async (_l, arrange, status) => {
    ;(arrange as () => void)()
    expect((await get()).status).toBe(status)
    expect(h.dac7Aggregate).not.toHaveBeenCalled()
  })
})

describe('R94 — requireRefundAdmin (orders/tickets/reservations refund rails)', () => {
  const req = () => new Request('http://localhost/api/orders/ord_1/refund', { method: 'POST' })
  const audit = { route: '/api/orders/[id]/refund', targetType: 'order', targetId: 'ord_1' }

  it('valid admin → ok, actor = DB id + DB e-mail', async () => {
    expect(await requireRefundAdmin(req(), audit)).toEqual({ ok: true, actorId: 'op_A', actorEmail: 'a-db@grubano.test' })
  })

  it('multi-role admin accepted (rule unchanged)', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    roleRows.op_A = ['admin']
    expect((await requireRefundAdmin(req(), audit)).ok).toBe(true)
  })

  it('stale JWT admin → 403 and the denial is audited with the session id, reason not_admin', async () => {
    rows.op_A = { ...ADMIN_A, role: 'restaurant' }
    const g = await requireRefundAdmin(req(), audit)
    expect(g.ok).toBe(false)
    if (!g.ok) expect(g.res.status).toBe(403)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'op_A', action: 'refund.denied', metadata: expect.objectContaining({ reason: 'not_admin' }),
    }))
  })

  it('suspended → 403', async () => {
    rows.op_A = { ...ADMIN_A, status: 'suspended' }
    const g = await requireRefundAdmin(req(), audit)
    expect(!g.ok && g.res.status).toBe(403)
  })

  it('no id → 401 audited as unauthenticated', async () => {
    sessionFor({ email: 'boss@grubano.test', role: 'admin' })
    const g = await requireRefundAdmin(req(), audit)
    expect(!g.ok && g.res.status).toBe(401)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'anonymous', metadata: expect.objectContaining({ reason: 'unauthenticated' }) }))
  })

  it('DB error → 503, audited as unavailable, never ok', async () => {
    h.opFindUnique.mockRejectedValue(new Error('down'))
    const g = await requireRefundAdmin(req(), audit)
    expect(!g.ok && g.res.status).toBe(503)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ reason: 'unavailable' }) }))
  })
})
