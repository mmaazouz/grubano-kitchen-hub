import { describe, it, expect, vi, beforeEach } from 'vitest'

// R93 — resolveAdmin: the admin is resolved by the STABLE session id and re-read from the DB
// (status + role set), never from the mutable e-mail nor from the JWT claims.

const { sessionMock, findUniqueMock, findManyMock } = vi.hoisted(() => ({
  sessionMock:    vi.fn(),
  findUniqueMock: vi.fn(),
  findManyMock:   vi.fn(),
}))

vi.mock('next-auth', () => ({ getServerSession: sessionMock }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    operator:     { findUnique: findUniqueMock },
    operatorRole: { findMany: findManyMock },
  },
}))

import { resolveAdmin } from '@/lib/admin-guard'

const ADMIN_ROW = { id: 'op_admin', role: 'admin', name: 'Ada Min', email: 'db-admin@grubano.test', status: 'active' }

beforeEach(() => {
  vi.clearAllMocks()
  sessionMock.mockResolvedValue({ user: { id: 'op_admin', role: 'admin', roles: ['admin'], email: 'jwt-stale@grubano.test' } })
  findUniqueMock.mockResolvedValue({ ...ADMIN_ROW })
  findManyMock.mockResolvedValue([])
})

describe('resolveAdmin — lookup by stable id', () => {
  it('queries by session.user.id (never by e-mail) and selects id/role/name/email/status', async () => {
    await resolveAdmin()
    expect(findUniqueMock).toHaveBeenCalledTimes(1)
    expect(findUniqueMock).toHaveBeenCalledWith({
      where:  { id: 'op_admin' },
      select: { id: true, role: true, name: true, email: true, status: true },
    })
    const arg = findUniqueMock.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(arg.where).not.toHaveProperty('email')
  })

  it('returns the e-mail / name / role from the DB, not from the JWT, and does not expose status', async () => {
    const admin = await resolveAdmin()
    expect(admin).toEqual({ id: 'op_admin', role: 'admin', name: 'Ada Min', email: 'db-admin@grubano.test' })
    expect(admin).not.toHaveProperty('status')
  })

  it('stale session e-mail now owned by admin B: session A resolves A (non-admin) → null, B is never reached', async () => {
    sessionMock.mockResolvedValue({ user: { id: 'op_A', role: 'admin', roles: ['admin'], email: 'b-admin@grubano.test' } })
    findUniqueMock.mockResolvedValue({ id: 'op_A', role: 'consumer', name: 'A', email: 'a-new@grubano.test', status: 'active' })
    expect(await resolveAdmin()).toBeNull()
    expect(findUniqueMock).toHaveBeenCalledTimes(1)
    expect(findUniqueMock).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'op_A' } }))
  })

  it('a row whose id differs from the session id is refused (defence in depth)', async () => {
    findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, id: 'op_other' })
    expect(await resolveAdmin()).toBeNull()
  })
})

describe('resolveAdmin — session / id validation (no DB call)', () => {
  it.each([
    ['no session', null],
    ['no user', {}],
    ['user without id', { user: { email: 'x@grubano.test', role: 'admin' } }],
    ['empty id', { user: { id: '' } }],
    ['blank id', { user: { id: '   ' } }],
    ['id with surrounding whitespace', { user: { id: ' op_admin ' } }],
    ['numeric id', { user: { id: 42 } }],
    ['object id', { user: { id: { $ne: null } } }],
    ['oversized id', { user: { id: 'x'.repeat(192) } }],
  ])('%s → null and the DB is not queried', async (_label, session) => {
    sessionMock.mockResolvedValue(session)
    expect(await resolveAdmin()).toBeNull()
    expect(findUniqueMock).not.toHaveBeenCalled()
  })

  it('getServerSession throwing → null (fail closed)', async () => {
    sessionMock.mockRejectedValue(new Error('boom'))
    expect(await resolveAdmin()).toBeNull()
    expect(findUniqueMock).not.toHaveBeenCalled()
  })
})

describe('resolveAdmin — DB is the source of truth', () => {
  it('nonexistent operator id → null', async () => {
    findUniqueMock.mockResolvedValue(null)
    expect(await resolveAdmin()).toBeNull()
  })

  it('DB unavailable (findUnique rejects) → null', async () => {
    findUniqueMock.mockRejectedValue(new Error('db down'))
    expect(await resolveAdmin()).toBeNull()
    expect(findManyMock).not.toHaveBeenCalled()
  })

  it('admin downgraded in DB while the JWT still says admin → null', async () => {
    findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, role: 'restaurant' })
    findManyMock.mockResolvedValue([{ role: 'restaurant' }])
    expect(await resolveAdmin()).toBeNull()
  })

  it.each(['suspended', 'pending', 'pending_review', 'banned', '', null, undefined])(
    'status %j (even with the admin role in DB and JWT) → null',
    async (status) => {
      findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, status })
      expect(await resolveAdmin()).toBeNull()
      expect(findManyMock).not.toHaveBeenCalled()
    },
  )

  it('status check is exact: "ACTIVE" / " active" are refused', async () => {
    for (const status of ['ACTIVE', ' active', 'active ']) {
      findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, status })
      expect(await resolveAdmin()).toBeNull()
    }
  })
})

describe('resolveAdmin — multi-role (OperatorRole)', () => {
  it('primary role not admin but an OperatorRole admin row exists → admin', async () => {
    findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, role: 'restaurant' })
    findManyMock.mockResolvedValue([{ role: 'creator' }, { role: 'admin' }])
    const admin = await resolveAdmin()
    expect(admin).toEqual({ id: 'op_admin', role: 'restaurant', name: 'Ada Min', email: 'db-admin@grubano.test' })
    expect(findManyMock).toHaveBeenCalledWith({ where: { operatorId: 'op_admin' }, select: { role: true } })
  })

  it('primary admin + extra roles → admin', async () => {
    findManyMock.mockResolvedValue([{ role: 'franchise' }, { role: 'creator' }])
    expect(await resolveAdmin()).toMatchObject({ id: 'op_admin', role: 'admin' })
  })

  it('OperatorRole admin row only, role table read fails → falls back to primary role → null (fail closed)', async () => {
    findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, role: 'restaurant' })
    findManyMock.mockRejectedValue(new Error('table missing'))
    expect(await resolveAdmin()).toBeNull()
  })

  it('primary admin, role table read fails → readOperatorRoles keeps the primary role → still admin', async () => {
    findManyMock.mockRejectedValue(new Error('table missing'))
    expect(await resolveAdmin()).toMatchObject({ id: 'op_admin' })
  })

  it('a legacy NULL primary role degrades to consumer, never to admin', async () => {
    findUniqueMock.mockResolvedValue({ ...ADMIN_ROW, role: null })
    expect(await resolveAdmin()).toBeNull()
  })
})
