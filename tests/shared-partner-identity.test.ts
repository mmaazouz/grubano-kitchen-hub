import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { getServerSession } from 'next-auth'

// ── R93 — partner identity gate (callerSupplierProfile / callerPrestataireProfile) ─
// Both resolvers must identify the caller by the STABLE session id (token.sub →
// Operator.id) and re-read the Operator from the DB. A JWT e-mail that another account
// now owns must NEVER resolve to that account's profile (stale A → B reclaim). Every
// failure path returns null. Only Prisma and next-auth are mocked; the real gate runs.

const { db } = vi.hoisted(() => ({
  db: {
    operator:           { findUnique: vi.fn() },
    supplierProfile:    { findUnique: vi.fn() },
    prestataireProfile: { findUnique: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))

import { callerSupplierProfile } from '@/lib/supplier-account'
import { callerPrestataireProfile } from '@/lib/prestataire-account'

type ProfileModel = 'supplierProfile' | 'prestataireProfile'
type ProfileRow = { id: string; email: string; status: string }

const partners = [
  { name: 'supplier',    role: 'supplier',    model: 'supplierProfile' as ProfileModel,    resolve: callerSupplierProfile },
  { name: 'prestataire', role: 'prestataire', model: 'prestataireProfile' as ProfileModel, resolve: callerPrestataireProfile },
]

// Session as next-auth returns it: `user.id` is the stable token.sub; `user.email` is the
// JWT snapshot, which may be stale.
const sessionOf = (user: Record<string, unknown> | null) =>
  vi.mocked(getServerSession).mockResolvedValue((user ? { user, expires: '2099-01-01T00:00:00.000Z' } : null) as never)

// Operator row as the DB returns it (select: id, email, role, status, operatorRoles).
const operatorRow = (over: Record<string, unknown> = {}) => ({
  id: 'op-b', email: 'b@x.fr', role: 'restaurant', status: 'active', operatorRoles: [], ...over,
})

// Profile table keyed by its unique e-mail, exactly like the real `where: { email }`.
const wireProfiles = (model: ProfileModel, rows: Record<string, ProfileRow>) =>
  db[model].findUnique.mockImplementation(async ({ where }: { where: { email: string } }) => rows[where.email] ?? null)

describe.each(partners)('R93 identity gate — $name', (p) => {
  beforeEach(() => {
    vi.resetAllMocks()
    sessionOf({ id: 'op-b', email: 'b@x.fr' })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('valid: the operator’s own profile → {id, status} only (public shape unchanged)', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: p.role }))
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'active' } })

    const r = await p.resolve()

    expect(r).toEqual({ id: 'prof-b', status: 'active' })
    expect(Object.keys(r ?? {})).toEqual(['id', 'status'])
    expect(db.operator.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'op-b' } }))
  })

  it('valid multi-role: a restaurant that also holds the partner role resolves', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: 'restaurant', operatorRoles: [{ role: p.role }] }))
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'active' } })

    expect(await p.resolve()).toEqual({ id: 'prof-b', status: 'active' })
  })

  it('pending_review operator keeps profile access, like the login', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: p.role, status: 'pending_review' }))
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'pending' } })

    expect(await p.resolve()).toEqual({ id: 'prof-b', status: 'pending' })
  })

  it('STALE JWT: A still carries old e-mail a@old.fr, now reclaimed by B → null, never B’s profile', async () => {
    sessionOf({ id: 'op-a', email: 'a@old.fr' }) // A's token: stale e-mail, stable id op-a
    db.operator.findUnique.mockResolvedValue(operatorRow({ id: 'op-a', email: 'a@new.fr', role: p.role }))
    // B now owns a@old.fr and its profile is keyed by it.
    wireProfiles(p.model, { 'a@old.fr': { id: 'prof-b', email: 'a@old.fr', status: 'active' } })

    expect(await p.resolve()).toBeNull()
    // The operator is found by the stable id, and only A's CURRENT e-mail keys the profile lookup.
    expect(db.operator.findUnique.mock.calls[0][0].where).toEqual({ id: 'op-a' })
    expect(db[p.model].findUnique.mock.calls.map(([arg]) => arg.where.email)).toEqual(['a@new.fr'])
  })

  it('SUSPENDED operator → null, no profile lookup at all', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: p.role, status: 'suspended' }))
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'active' } })

    expect(await p.resolve()).toBeNull()
    expect(db[p.model].findUnique).not.toHaveBeenCalled()
  })

  it('pending operator (registered, not approved / login-blocked) → null', async () => {
    // Legacy: ensureSupplierOperator / ensurePrestataireOperator create the Operator as
    // 'pending' before approval. The old email-only lookup would have returned the profile.
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: p.role, status: 'pending' }))
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'pending' } })

    expect(await p.resolve()).toBeNull()
    expect(db[p.model].findUnique).not.toHaveBeenCalled()
  })

  it('REVOKED / NOT GRANTED role: no partner role as primary or in the set → null, no profile lookup', async () => {
    // The partner role enters OperatorRole only on approval; a registered-but-unapproved
    // partner, or one whose role was revoked, must not resolve.
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: 'restaurant', operatorRoles: [] }))
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'active' } })
    expect(await p.resolve()).toBeNull()

    db.operator.findUnique.mockResolvedValue(operatorRow({ role: 'restaurant', operatorRoles: [{ role: 'logistics' }] }))
    expect(await p.resolve()).toBeNull()

    expect(db[p.model].findUnique).not.toHaveBeenCalled()
  })

  it('AMBIGUOUS e-mail: the profile row’s e-mail differs from the operator e-mail → null', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ email: 'c@x.fr', role: p.role }))
    wireProfiles(p.model, { 'c@x.fr': { id: 'prof-x', email: 'other@x.fr', status: 'active' } })

    expect(await p.resolve()).toBeNull()
  })

  it('same address, different casing / padding → profile returned (case-insensitive compare)', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ email: 'c@x.fr', role: p.role }))
    wireProfiles(p.model, { 'c@x.fr': { id: 'prof-x', email: 'C@X.FR', status: 'active' } })

    expect(await p.resolve()).toEqual({ id: 'prof-x', status: 'active' })
  })

  it('MISSING profile for the operator’s e-mail → null', async () => {
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: p.role }))
    wireProfiles(p.model, {})

    expect(await p.resolve()).toBeNull()
  })

  it('INVALID current e-mail in the DB → null, no profile lookup', async () => {
    for (const email of ['', '   ', 'not-an-email']) {
      db.operator.findUnique.mockResolvedValue(operatorRow({ email, role: p.role }))
      expect(await p.resolve()).toBeNull()
    }
    expect(db[p.model].findUnique).not.toHaveBeenCalled()
  })

  it('MISSING session id → null, even when the JWT e-mail maps to a valid profile (no e-mail fallback)', async () => {
    sessionOf({ email: 'b@x.fr' }) // no id
    wireProfiles(p.model, { 'b@x.fr': { id: 'prof-b', email: 'b@x.fr', status: 'active' } })

    expect(await p.resolve()).toBeNull()
    expect(db.operator.findUnique).not.toHaveBeenCalled()
    expect(db[p.model].findUnique).not.toHaveBeenCalled()
  })

  it('blank session id and no session at all → null', async () => {
    sessionOf({ id: '   ', email: 'b@x.fr' })
    expect(await p.resolve()).toBeNull()

    sessionOf(null)
    expect(await p.resolve()).toBeNull()

    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })

  it('OPERATOR DB outage → null (fail closed), and the e-mail is not logged', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    db.operator.findUnique.mockRejectedValue(new Error('db down'))

    expect(await p.resolve()).toBeNull()
    expect(spy).toHaveBeenCalled()
    expect(JSON.stringify(spy.mock.calls)).not.toContain('b@x.fr')
  })

  it('PROFILE DB outage → null (fail closed)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.operator.findUnique.mockResolvedValue(operatorRow({ role: p.role }))
    db[p.model].findUnique.mockRejectedValue(new Error('db down'))

    expect(await p.resolve()).toBeNull()
  })

  it('SESSION read failure → null (fail closed)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(getServerSession).mockRejectedValue(new Error('jwt decode failed'))

    expect(await p.resolve()).toBeNull()
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })
})
