import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JWT } from 'next-auth/jwt'
import type { Session } from 'next-auth'

const { db, getSession } = vi.hoisted(() => ({
  db: { operator: { findUnique: vi.fn() } },
  getSession: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: getSession }))
// Keep the REAL authOptions callbacks, isolating unrelated sign-in dependencies.
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }))
vi.mock('@/lib/magic-link', () => ({ authorizeMagicLink: vi.fn() }))
vi.mock('@/lib/email-otp', () => ({ authorizeEmailOtpLogin: vi.fn(), isEmailOtpEnabled: () => false }))
vi.mock('@/lib/operator-roles', () => ({ readOperatorRoles: vi.fn() }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitExceeded: () => false }))

import { authOptions } from '@/lib/auth'
import { callerOperator, callerScopedOperator } from '@/lib/operator-session'

const A = 'operator-A', B = 'operator-B'
const OLD_EMAIL = 'reassigned@example.test'
const actor = () => ({
  id: A, email: 'new-a@example.test', role: 'restaurant', status: 'active',
  operatorRoles: [{ role: 'creator' }, { role: 'restaurant' }, { role: 'creator' }],
})

beforeEach(() => {
  vi.resetAllMocks()
  getSession.mockResolvedValue({ user: { id: A, email: OLD_EMAIL, role: 'admin', roles: ['admin'] } })
  // The address was released by A and now belongs to B. An email lookup MUST
  // resolve B here, so replacing the resolver with the vulnerable code fails.
  const rows = [actor(), { ...actor(), id: B, email: OLD_EMAIL, role: 'admin', operatorRoles: [] }]
  db.operator.findUnique.mockImplementation(async ({ where }) =>
    rows.find((row) => where.id !== undefined ? row.id === where.id : row.email === where.email) ?? null,
  )
})

describe('stable server-session identity', () => {
  it('stale email owned by B resolves only A, with current DB roles and exact public shapes', async () => {
    expect(await callerOperator()).toEqual({ id: A, role: 'restaurant', status: 'active' })
    expect(await callerScopedOperator()).toEqual({ id: A, roles: ['restaurant', 'creator'] })
    expect(getSession).toHaveBeenCalledWith(authOptions)
    expect(db.operator.findUnique.mock.calls.map(([query]) => query.where)).toEqual([{ id: A }, { id: A }])
    expect(db.operator.findUnique).toHaveBeenNthCalledWith(1, {
      where: { id: A }, select: { id: true, role: true, status: true },
    })
    expect(db.operator.findUnique).toHaveBeenNthCalledWith(2, {
      where: { id: A },
      select: { id: true, role: true, status: true, operatorRoles: { select: { role: true } } },
    })
  })

  it('a verified id works without any session email', async () => {
    getSession.mockResolvedValue({ user: { id: A } })
    expect(await callerOperator()).toEqual({ id: A, role: 'restaurant', status: 'active' })
    expect(await callerScopedOperator()).toEqual({ id: A, roles: ['restaurant', 'creator'] })
  })

  it.each([null, {}, { user: null }, { user: {} }])('absent session/user/id denies without a lookup: %j', async (session) => {
    getSession.mockResolvedValue(session)
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it.each([undefined, null, '', '   ', 42, {}])('invalid id denies even with B email and admin JWT roles: %j', async (id) => {
    getSession.mockResolvedValue({ user: { id, email: OLD_EMAIL, role: 'admin', roles: ['admin'] } })
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it('deleted/unknown id denies without falling back to B email', async () => {
    getSession.mockResolvedValue({ user: { id: 'deleted-A', email: OLD_EMAIL } })
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
    expect(db.operator.findUnique.mock.calls.map(([query]) => query.where)).toEqual([
      { id: 'deleted-A' }, { id: 'deleted-A' },
    ])
  })

  it('DB failure denies both resolvers without an email or JWT-role fallback', async () => {
    db.operator.findUnique.mockRejectedValue(new Error('DB unavailable'))
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
    expect(db.operator.findUnique).toHaveBeenCalledTimes(2)
  })
})

describe('live DB authorization and compatibility', () => {
  it.each(['pending', 'suspended', 'unknown', '', undefined, null])('disallowed/missing status denies: %j', async (status) => {
    db.operator.findUnique.mockResolvedValue({ ...actor(), status })
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
  })

  it.each(['active', 'pending_review'])('preserves every legitimate primary role for %s accounts', async (status) => {
    for (const role of ['restaurant', 'franchise', 'creator', 'consumer', 'admin', 'supplier', 'logistics', 'affiliate', 'prestataire']) {
      db.operator.findUnique.mockResolvedValue({ ...actor(), role, status, operatorRoles: [] })
      expect(await callerOperator()).toEqual({ id: A, role, status }) // R98: status exposed (additive)
      expect(await callerScopedOperator()).toEqual({ id: A, roles: [role] })
    }
  })

  it('re-reads suspension and role revocation for an already-issued session', async () => {
    expect(await callerOperator()).toEqual({ id: A, role: 'restaurant', status: 'active' })
    db.operator.findUnique.mockResolvedValue({ ...actor(), role: 'consumer', operatorRoles: [] })
    expect(await callerOperator()).toEqual({ id: A, role: 'consumer', status: 'active' })
    expect(await callerScopedOperator()).toEqual({ id: A, roles: ['consumer'] })
    db.operator.findUnique.mockResolvedValue({ ...actor(), status: 'suspended' })
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
  })
})

describe('actual NextAuth JWT/session callbacks', () => {
  it('a JWT refresh retains stale email but maps the stable subject to session.user.id', async () => {
    const jwt = authOptions.callbacks!.jwt!
    const session = authOptions.callbacks!.session!
    // NextAuth supplies sub from the authenticated user at issuance. No user is
    // supplied on refresh: these real callbacks leave the old email/roles intact.
    // Refresh events omit user/account at runtime; the NextAuth callback type requires sign-in fields.
    const token = await jwt({ token: { sub: A, email: OLD_EMAIL, role: 'admin', roles: ['admin'] } } as unknown as Parameters<typeof jwt>[0])
    expect(token.sub).toBe(A)
    expect(token.email).toBe(OLD_EMAIL)
    const verified = await session({
      session: { user: { email: OLD_EMAIL }, expires: '2099-01-01T00:00:00.000Z' }, token,
    } as Parameters<typeof session>[0])
    expect(verified.user).toMatchObject({ id: A, email: OLD_EMAIL, role: 'admin', roles: ['admin'] })
    getSession.mockResolvedValue(verified)
    expect(await callerOperator()).toEqual({ id: A, role: 'restaurant', status: 'active' })
    expect(await callerScopedOperator()).toEqual({ id: A, roles: ['restaurant', 'creator'] })
  })

  it('a token with no subject cannot authenticate via its email', async () => {
    const session = authOptions.callbacks!.session!
    const token: JWT = { email: OLD_EMAIL, role: 'admin' }
    const input: Session = { user: { email: OLD_EMAIL }, expires: '2099-01-01T00:00:00.000Z' }
    getSession.mockResolvedValue(await session({ session: input, token } as Parameters<typeof session>[0]))
    expect(await callerOperator()).toBeNull()
    expect(await callerScopedOperator()).toBeNull()
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })
})
