import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── R93 — /api/{supplier,prestataire,creators}/profile : identity from the DB, not the JWT ─
//
// These profiles are keyed by the SHARED e-mail. The JWT e-mail can be stale: operator A
// changes e-mail, the old address is reassigned to operator B (who owns a profile keyed by
// it). The routes must resolve the caller by the stable session id → Operator row (DB e-mail,
// status, role set) and NEVER by the JWT e-mail, so A can no longer GET/PATCH B's profile.
// In-memory fake DB: lookups behave like the real unique-key reads (case-insensitive e-mail,
// like the MySQL collation), writes mutate the row so cross-account leaks are observable.

type Row = Record<string, unknown>

const { state, fakeDb, getSession, coherence } = vi.hoisted(() => {
  const state = {
    operators: {} as Record<string, Row | undefined>,
    rows: { supplierProfile: [] as Row[], prestataireProfile: [] as Row[], creator: [] as Row[] },
    operatorError: false,
  }
  const model = (key: 'supplierProfile' | 'prestataireProfile' | 'creator') => ({
    findUnique: vi.fn(async ({ where }: { where: { email?: string; id?: string } }) => {
      const rows = state.rows[key]
      const hit = where.email !== undefined
        ? rows.find((r) => String(r.email).toLowerCase() === where.email!.toLowerCase())
        : rows.find((r) => r.id === where.id)
      return hit ? { ...hit } : null
    }),
    update: vi.fn(async ({ where, data }: { where: { id?: string; email?: string }; data: Row }) => {
      const hit = state.rows[key].find((r) => (where.id !== undefined ? r.id === where.id : String(r.email) === where.email))
      if (!hit) throw new Error('record not found')
      Object.assign(hit, data)
      return { ...hit }
    }),
  })
  const fakeDb = {
    operator: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (state.operatorError) throw new Error('db down')
        const op = state.operators[where.id]
        return op ? { ...op } : null
      }),
    },
    supplierProfile: model('supplierProfile'),
    prestataireProfile: model('prestataireProfile'),
    creator: model('creator'),
  }
  return { state, fakeDb, getSession: vi.fn(), coherence: vi.fn() }
})

vi.mock('@/lib/prisma', () => ({ prisma: fakeDb }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('next-auth', () => ({ getServerSession: getSession }))
vi.mock('@/lib/supplier-coherence', () => ({ maybeRunSupplierCoherenceCheck: coherence }))
vi.mock('@/lib/prestataire-coherence', () => ({ maybeRunPrestataireCoherenceCheck: coherence }))

import * as supplierRoute from '@/app/api/supplier/profile/route'
import * as prestataireRoute from '@/app/api/prestataire/profile/route'
import * as creatorRoute from '@/app/api/creators/profile/route'

interface Case {
  name: string
  flag: string
  role: string
  model: 'supplierProfile' | 'prestataireProfile' | 'creator'
  route: { GET: () => Promise<Response>; PATCH: (req: Request) => Promise<Response> }
  labelField: string // field carrying the owner label in the response/row
  row: (id: string, email: string, label: string) => Row
  body: (label: string) => Record<string, unknown>
}

const CASES: Case[] = [
  {
    name: 'supplier', flag: 'SUPPLIER_ENABLED', role: 'supplier', model: 'supplierProfile', route: supplierRoute,
    labelField: 'companyName',
    row: (id, email, label) => ({
      id, email, companyName: label, contactName: 'C', phone: null, city: null, categories: [], deliveryZones: [],
      minimumOrderCents: 0, leadTimeDays: 1, paymentTerms: null, siren: null, officialName: null,
      verificationStatus: null, status: 'active',
    }),
    body: (label) => ({ companyName: label, contactName: 'Contact' }),
  },
  {
    name: 'prestataire', flag: 'PRESTATAIRE_ENABLED', role: 'prestataire', model: 'prestataireProfile', route: prestataireRoute,
    labelField: 'companyName',
    row: (id, email, label) => ({
      id, email, companyName: label, contactName: 'C', phone: null, city: null, serviceCategories: [], coverageZones: [],
      modality: 'on_site', indicativeRate: null, siren: null, officialName: null, verificationStatus: null, status: 'active',
    }),
    body: (label) => ({ companyName: label, contactName: 'Contact' }),
  },
  {
    name: 'creator', flag: 'CREATOR_ENABLED', role: 'creator', model: 'creator', route: creatorRoute,
    labelField: 'name',
    row: (id, email, label) => ({
      id, email, name: label, bio: 'Bio de test assez longue', instagram: null, tiktok: null, youtube: null,
      verified: false, isChef: true, isInfluencer: true,
    }),
    body: (label) => ({ name: label, bio: 'Bio de test assez longue' }),
  },
]

const OLD = 'old@x.fr'   // address A used to own, now reassigned to B
const A2 = 'a2@x.fr'     // A's new address
const operator = (id: string, email: string, role: string, extra: Row = {}): Row => (
  { id, email, role, status: 'active', operatorRoles: [], ...extra }
)
const patchReq = (body: unknown) => new Request('http://x/profile', {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

describe.each(CASES)('R93 identity — $name profile route', (c) => {
  const db = () => fakeDb[c.model]
  const rows = () => state.rows[c.model]
  const asSession = (id: string | null, jwtEmail = OLD) =>
    getSession.mockResolvedValue(id === null ? null : { user: { id, email: jwtEmail } })

  beforeEach(() => {
    vi.clearAllMocks()
    process.env[c.flag] = 'true'
    state.operatorError = false
    state.operators = {
      // A changed e-mail OLD → A2 (JWT still says OLD). B now holds OLD and owns that profile row.
      opA: operator('opA', A2, c.role),
      opB: operator('opB', OLD, c.role),
    }
    state.rows.supplierProfile = []
    state.rows.prestataireProfile = []
    state.rows.creator = []
    rows().push(c.row('p-B', OLD, 'OWNED-BY-B'))
  })
  afterEach(() => { delete process.env[c.flag] })

  // ── The vulnerability: A (stale JWT e-mail = OLD) must not reach B's profile ─────────────
  it('A with a STALE JWT e-mail cannot GET B\'s profile (403, nothing leaked)', async () => {
    asSession('opA')
    const res = await c.route.GET()
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).not.toContain('OWNED-BY-B')
    // Only the DB e-mail was ever used to select a profile — never the JWT one.
    for (const call of db().findUnique.mock.calls) expect(call[0].where.email).toBe(A2)
  })

  it('A with a STALE JWT e-mail cannot PATCH B\'s profile (403, no write at all)', async () => {
    asSession('opA')
    const res = await c.route.PATCH(patchReq(c.body('HIJACK')))
    expect(res.status).toBe(403)
    expect(db().update).not.toHaveBeenCalled()
    expect(rows()[0][c.labelField]).toBe('OWNED-BY-B')
    expect(coherence).not.toHaveBeenCalled()
  })

  it('B (current holder of the address) reads and edits its OWN profile only', async () => {
    asSession('opB', 'whatever@jwt.fr') // B's JWT e-mail is irrelevant too
    const get = await c.route.GET()
    expect(get.status).toBe(200)
    expect((await get.json()).profile[c.labelField === 'name' ? 'name' : 'companyName']).toBe('OWNED-BY-B')

    const res = await c.route.PATCH(patchReq(c.body('B-RENAMED')))
    expect(res.status).toBe(200)
    expect(db().update.mock.calls[0][0].where).toEqual({ id: 'p-B' })
    expect(rows()[0][c.labelField]).toBe('B-RENAMED')
  })

  it('A with a profile keyed by its CURRENT e-mail edits that one, never B\'s', async () => {
    rows().push(c.row('p-A', A2, 'OWNED-BY-A'))
    asSession('opA')
    expect((await c.route.GET()).status).toBe(200)
    expect((await c.route.PATCH(patchReq(c.body('A-RENAMED')))).status).toBe(200)
    expect(db().update.mock.calls[0][0].where).toEqual({ id: 'p-A' })
    expect(rows().find((r) => r.id === 'p-A')![c.labelField]).toBe('A-RENAMED')
    expect(rows().find((r) => r.id === 'p-B')![c.labelField]).toBe('OWNED-BY-B')
  })

  it('the write is addressed by profile id, never by e-mail (id/email in the body are ignored)', async () => {
    asSession('opB')
    await c.route.PATCH(patchReq({ ...c.body('B2'), id: 'p-other', email: 'evil@x.fr' }))
    expect(db().update.mock.calls[0][0].where).toEqual({ id: 'p-B' })
    expect(db().update.mock.calls[0][0].data).not.toHaveProperty('email')
    expect(db().update.mock.calls[0][0].data).not.toHaveProperty('id')
  })

  // ── Session / operator fail-closed ───────────────────────────────────────────────────────
  it.each([
    ['no session', null],
    ['session without id', undefined],
    ['blank id', '   '],
    ['empty id', ''],
    ['non-string id', 123 as unknown as string],
  ])('%s → 401, no DB access, no write', async (_label, id) => {
    getSession.mockResolvedValue(id === null ? null : { user: { id, email: OLD } })
    expect((await c.route.GET()).status).toBe(401)
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(401)
    expect(fakeDb.operator.findUnique).not.toHaveBeenCalled()
    expect(db().findUnique).not.toHaveBeenCalled()
    expect(db().update).not.toHaveBeenCalled()
  })

  it('unknown / deleted operator id → 401, nothing read or written', async () => {
    asSession('ghost')
    expect((await c.route.GET()).status).toBe(401)
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(401)
    expect(db().findUnique).not.toHaveBeenCalled()
    expect(db().update).not.toHaveBeenCalled()
  })

  it('operator DB error → 500, fails closed (no fallback to the JWT e-mail, no profile read)', async () => {
    asSession('opB')
    state.operatorError = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await c.route.GET()).status).toBe(500)
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(500)
    spy.mockRestore()
    expect(db().findUnique).not.toHaveBeenCalled()
    expect(db().update).not.toHaveBeenCalled()
  })

  it.each(['suspended', 'pending', 'rejected', 'weird', '', undefined])(
    'operator status %j → 403, no profile read, no write', async (status) => {
      state.operators.opB = operator('opB', OLD, c.role, { status })
      asSession('opB')
      expect((await c.route.GET()).status).toBe(403)
      expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(403)
      expect(db().findUnique).not.toHaveBeenCalled()
      expect(db().update).not.toHaveBeenCalled()
    })

  it.each(['active', 'pending_review'])('operator status %s keeps profile access', async (status) => {
    state.operators.opB = operator('opB', OLD, c.role, { status })
    asSession('opB')
    expect((await c.route.GET()).status).toBe(200)
    expect((await c.route.PATCH(patchReq(c.body('OK')))).status).toBe(200)
  })

  // ── Role set (primary role ∪ OperatorRole) ───────────────────────────────────────────────
  it('role revoked (primary role changed, no OperatorRole left) → 403 even though the e-mail still has a profile', async () => {
    state.operators.opB = operator('opB', OLD, 'restaurant')
    asSession('opB')
    expect((await c.route.GET()).status).toBe(403)
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(403)
    expect(db().findUnique).not.toHaveBeenCalled()
    expect(db().update).not.toHaveBeenCalled()
  })

  it('other roles only (OperatorRole rows without the expected one) → 403', async () => {
    state.operators.opB = operator('opB', OLD, 'restaurant', { operatorRoles: [{ role: 'franchise' }, { role: 'affiliate' }] })
    asSession('opB')
    expect((await c.route.GET()).status).toBe(403)
    expect(db().update).not.toHaveBeenCalled()
  })

  it('multi-role: expected role granted through OperatorRole (primary role differs) → allowed', async () => {
    state.operators.opB = operator('opB', OLD, 'restaurant', { operatorRoles: [{ role: c.role }] })
    asSession('opB')
    expect((await c.route.GET()).status).toBe(200)
    expect((await c.route.PATCH(patchReq(c.body('MULTI')))).status).toBe(200)
    expect(rows()[0][c.labelField]).toBe('MULTI')
  })

  it('each endpoint demands ITS role: another partner role is not enough', async () => {
    const other = CASES.find((o) => o.role !== c.role)!.role
    state.operators.opB = operator('opB', OLD, other)
    asSession('opB')
    expect((await c.route.GET()).status).toBe(403)
  })

  // ── Ownership ambiguity & hygiene ────────────────────────────────────────────────────────
  it('row e-mail ≠ operator DB e-mail (ambiguous ownership) → 403, nothing written', async () => {
    // Defensive: a lookup that returns a row keyed by another address must never be served.
    fakeDb[c.model].findUnique.mockResolvedValueOnce(c.row('p-X', 'someone-else@x.fr', 'OWNED-BY-X'))
    asSession('opB')
    const res = await c.route.GET()
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).not.toContain('OWNED-BY-X')

    fakeDb[c.model].findUnique.mockResolvedValueOnce(c.row('p-X', 'someone-else@x.fr', 'OWNED-BY-X'))
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(403)
    expect(db().update).not.toHaveBeenCalled()
  })

  it('e-mail case differences (DB collation is case-insensitive) do not lock the owner out', async () => {
    state.operators.opB = operator('opB', 'OLD@X.FR', c.role)
    asSession('opB')
    expect((await c.route.GET()).status).toBe(200)
    expect((await c.route.PATCH(patchReq(c.body('CASE')))).status).toBe(200)
  })

  it('no profile for the operator DB e-mail → 403 (never falls back to another row)', async () => {
    rows().length = 0
    asSession('opB')
    expect((await c.route.GET()).status).toBe(403)
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(403)
    expect(db().update).not.toHaveBeenCalled()
  })

  it('invalid body is still rejected (400) after the identity gate, no write', async () => {
    asSession('opB')
    expect((await c.route.PATCH(patchReq({ nope: true }))).status).toBe(400)
    expect(db().update).not.toHaveBeenCalled()
  })

  // ── Business flag stays the very first gate ──────────────────────────────────────────────
  it('role flag OFF → 404 before any session / DB access', async () => {
    delete process.env[c.flag]
    asSession('opB')
    expect((await c.route.GET()).status).toBe(404)
    expect((await c.route.PATCH(patchReq(c.body('X')))).status).toBe(404)
    expect(getSession).not.toHaveBeenCalled()
    expect(fakeDb.operator.findUnique).not.toHaveBeenCalled()
    expect(db().update).not.toHaveBeenCalled()
  })

  it('the operator is read with a minimal select (id, email, role, status, operatorRoles) by session id', async () => {
    asSession('opB')
    await c.route.GET()
    const arg = fakeDb.operator.findUnique.mock.calls[0][0] as { where: { id: string }; select: Record<string, unknown> }
    expect(arg.where).toEqual({ id: 'opB' })
    expect(Object.keys(arg.select).sort()).toEqual(['email', 'id', 'operatorRoles', 'role', 'status'])
  })
})
