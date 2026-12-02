import { describe, it, expect, vi, beforeEach } from 'vitest'

// R123 — regression lock: lib/session-account.resolveAccountById (R95/R98) is the identity source of the
// consumer money routes (POST /api/orders, loyalty wallet/history, partner routes). It had no DIRECT unit
// test: every caller mocked it or exercised one branch. Locked here:
//   • the DB is read by the STABLE id only (never by e-mail) and the JWT e-mail/role are never consulted;
//   • unusable ids (non-string, empty, padded, > 191) → 401 with NO query;
//   • unknown operator / id mismatch → 401; suspended / pending / unknown status → 403;
//   • a role the account does not hold → 403; an unusable DB e-mail → 403; a DB throw → 503 (never a grant);
//   • the returned e-mail is the CURRENT DB e-mail (the key of the loyalty wallet).

const { findUniqueMock } = vi.hoisted(() => ({ findUniqueMock: vi.fn() }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/prisma', () => ({ prisma: { operator: { findUnique: findUniqueMock } } }))

import { resolveAccountById } from '@/lib/session-account'

const ROW = { id: 'op_a', email: 'current-a@exemple.invalid', role: 'consumer', status: 'active', operatorRoles: [] }

beforeEach(() => {
  vi.clearAllMocks()
  findUniqueMock.mockResolvedValue({ ...ROW })
})

describe('resolveAccountById — stable id, DB truth, fail-closed', () => {
  it('reads by id only and returns the CURRENT DB e-mail', async () => {
    const r = await resolveAccountById('op_a')
    expect(r).toEqual({ ok: true, account: { id: 'op_a', email: 'current-a@exemple.invalid', role: 'consumer', roles: ['consumer'], status: 'active' } })
    const arg = findUniqueMock.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(arg.where).toEqual({ id: 'op_a' })
  })

  it('unusable ids → 401 without touching the DB', async () => {
    for (const id of [undefined, null, 42, '', '   ', ' op_a', 'op_a ', 'x'.repeat(192)]) {
      expect(await resolveAccountById(id)).toEqual({ ok: false, status: 401 })
    }
    expect(findUniqueMock).not.toHaveBeenCalled()
  })

  it('unknown operator or a row whose id differs → 401', async () => {
    findUniqueMock.mockResolvedValueOnce(null)
    expect(await resolveAccountById('op_a')).toEqual({ ok: false, status: 401 })
    findUniqueMock.mockResolvedValueOnce({ ...ROW, id: 'op_b' })
    expect(await resolveAccountById('op_a')).toEqual({ ok: false, status: 401 })
  })

  it('suspended / pending / unknown status → 403 (a still-valid JWT cannot act)', async () => {
    for (const status of ['suspended', 'pending', 'deleted', '']) {
      findUniqueMock.mockResolvedValueOnce({ ...ROW, status })
      expect(await resolveAccountById('op_a')).toEqual({ ok: false, status: 403 })
    }
  })

  it('role not held → 403; secondary role row → allowed', async () => {
    expect(await resolveAccountById('op_a', { role: 'admin' })).toEqual({ ok: false, status: 403 })
    findUniqueMock.mockResolvedValueOnce({ ...ROW, operatorRoles: [{ role: 'creator' }] })
    const r = await resolveAccountById('op_a', { role: 'creator' })
    expect(r.ok).toBe(true)
  })

  it('unusable DB e-mail → 403; DB error → 503', async () => {
    for (const email of [null, '', 'no-at-sign', 'a @b']) {
      findUniqueMock.mockResolvedValueOnce({ ...ROW, email })
      expect(await resolveAccountById('op_a')).toEqual({ ok: false, status: 403 })
    }
    findUniqueMock.mockRejectedValueOnce(new Error('db down'))
    expect(await resolveAccountById('op_a')).toEqual({ ok: false, status: 503 })
  })
})
