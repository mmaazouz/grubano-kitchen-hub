import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── POST /api/admin/prestataires/coherence — admin clears the visibility gate (Agent 112, D2) ──
// Calque of /api/admin/suppliers/coherence. The admin override for the coherence review queue:
// approve a status='active' but still marketplaceCoherencePending=true prestataire → pending=false
// (visible). FLAG-gated (404 when OFF), then admin-only, idempotent, one-directional (clear only),
// NON-money / NON-status (flips ONLY the visibility flag). Real isPrestataireEnabled (env-toggled).

const { db, getSession } = vi.hoisted(() => ({
  db: { operator: { findUnique: vi.fn() }, operatorRole: { findMany: vi.fn() }, prestataireProfile: { findUnique: vi.fn(), update: vi.fn() } },
  getSession: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: getSession }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))

import { POST } from '@/app/api/admin/prestataires/coherence/route'

// R94 — admin re-read from the DB by session id (JWT role/roles claims no longer trusted).
// `caller` models the DB state of the signed-in operator (primary role + OperatorRole rows).
const caller: { row: Record<string, unknown> | null; roles: string[] } = { row: null, roles: [] }
function asUser(sess: { mockResolvedValue: (v: unknown) => unknown }, user: { role?: string; roles?: string[] } | null) {
  sess.mockResolvedValue(user ? { user: { id: 'u1', email: 'jwt@x.fr' } } : null)
  caller.row   = user ? { id: 'u1', role: user.role ?? 'consumer', name: 'U', email: 'u@x.fr', status: 'active' } : null
  caller.roles = user?.roles ?? []
}

const ON  = () => { process.env.PRESTATAIRE_ENABLED = 'true' }
const OFF = () => { delete process.env.PRESTATAIRE_ENABLED }
const post = (body: unknown) =>
  POST(new Request('http://x/api/admin/prestataires/coherence', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))

beforeEach(() => {
  vi.clearAllMocks()
  db.operator.findUnique.mockImplementation(async () => caller.row)
  db.operatorRole.findMany.mockImplementation(async () => caller.roles.map(role => ({ role })))
  ON()
  db.prestataireProfile.update.mockResolvedValue({})
})
afterEach(() => { OFF() })

describe('POST /api/admin/prestataires/coherence', () => {
  it('FLAG OFF → 404 (role does not exist), no write', async () => {
    OFF()
    asUser(getSession, { role: 'admin' })
    const res = await post({ email: 'a@b.fr' })
    expect(res.status).toBe(404)
    expect(db.prestataireProfile.update).not.toHaveBeenCalled()
  })

  it('401 when not authenticated', async () => {
    getSession.mockResolvedValue(null)
    const res = await post({ email: 'a@b.fr' })
    expect(res.status).toBe(401)
    expect(db.prestataireProfile.update).not.toHaveBeenCalled()
  })

  it('403 for a non-admin', async () => {
    asUser(getSession, { role: 'prestataire' })
    const res = await post({ email: 'a@b.fr' })
    expect(res.status).toBe(403)
    expect(db.prestataireProfile.update).not.toHaveBeenCalled()
  })

  it('admin + pending → clears the flag (pending=false → visible)', async () => {
    asUser(getSession, { role: 'admin' })
    db.prestataireProfile.findUnique.mockResolvedValue({ id: 'pp1', marketplaceCoherencePending: true })
    const res = await post({ email: 'A@B.fr' })
    expect(res.status).toBe(200)
    expect(db.prestataireProfile.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'pp1' }, data: { marketplaceCoherencePending: false },
    })
  })

  it('idempotent: already cleared → no write', async () => {
    asUser(getSession, { roles: ['admin'] })
    db.prestataireProfile.findUnique.mockResolvedValue({ id: 'pp1', marketplaceCoherencePending: false })
    const res = await post({ email: 'a@b.fr' })
    expect(res.status).toBe(200)
    expect(db.prestataireProfile.update).not.toHaveBeenCalled()
  })

  it('404 when the prestataire does not exist', async () => {
    asUser(getSession, { role: 'admin' })
    db.prestataireProfile.findUnique.mockResolvedValue(null)
    const res = await post({ email: 'a@b.fr' })
    expect(res.status).toBe(404)
  })

  it('NON-money / NON-status: clears ONLY the visibility flag (never status/payout)', async () => {
    asUser(getSession, { role: 'admin' })
    db.prestataireProfile.findUnique.mockResolvedValue({ id: 'pp1', marketplaceCoherencePending: true })
    await post({ email: 'a@b.fr' })
    const data = db.prestataireProfile.update.mock.calls[0][0].data
    expect(Object.keys(data)).toEqual(['marketplaceCoherencePending'])
  })
})
