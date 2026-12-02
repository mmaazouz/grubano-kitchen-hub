import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── AUDIT M5 — public reviews never print a name DERIVED FROM THE E-MAIL ───────────────────────────
//
// GET /api/restaurants/[id]/reviews is PUBLIC and exposes the author as a « first name only ». But an
// account provisioned at checkout (passwordless, lib/consumer-signup.ts) is created with
// `name = email.split('@')[0]` — e.g. « prenom.nom » — and the first-name split only cuts on spaces, so
// the whole local part of the customer's address was published next to their review. The route now
// reads the e-mail SERVER-SIDE (never serialised) and drops a name equal to its local part: the page
// already renders `authorName: null` as « anonyme ».

const { db } = vi.hoisted(() => ({
  db: { review: { findMany: vi.fn() } },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))

import { GET } from '@/app/api/restaurants/[id]/reviews/route'

const row = (operator: { name: string | null; email: string | null }) => ({
  id: 'rv1', rating: 5, text: 'Très bon', tags: [], createdAt: new Date('2026-10-01T12:00:00Z'), operator,
})

const get = async () => {
  const res = await GET(new Request('http://x/api/restaurants/r1/reviews'), { params: { id: 'r1' } })
  const raw = await res.text()
  return { status: res.status, body: JSON.parse(raw), raw }
}

beforeEach(() => { vi.clearAllMocks() })

describe('GET /api/restaurants/[id]/reviews — author name privacy', () => {
  it('an account provisioned at checkout (name = local part of the e-mail) is published as anonymous', async () => {
    db.review.findMany.mockResolvedValue([row({ name: 'prenom.nom', email: 'prenom.nom@exemple.invalid' })])
    const { status, body, raw } = await get()
    expect(status).toBe(200)
    expect(body.reviews[0].authorName).toBeNull()
    expect(raw).not.toContain('prenom.nom')
    expect(raw).not.toContain('exemple.invalid')
  })

  it('the comparison ignores case and surrounding spaces', async () => {
    db.review.findMany.mockResolvedValue([row({ name: ' Prenom.Nom ', email: 'prenom.nom@exemple.invalid' })])
    const { body } = await get()
    expect(body.reviews[0].authorName).toBeNull()
  })

  it('a name that still looks like an address is never published', async () => {
    db.review.findMany.mockResolvedValue([row({ name: 'autre@exemple.invalid', email: 'x@exemple.invalid' })])
    const { body, raw } = await get()
    expect(body.reviews[0].authorName).toBeNull()
    expect(raw).not.toContain('@')
  })

  it('a real name still shows its first name only, and the e-mail is never serialised', async () => {
    db.review.findMany.mockResolvedValue([row({ name: 'Jeanne Fictive', email: 'jf1987@exemple.invalid' })])
    const { body, raw } = await get()
    expect(body.reviews[0].authorName).toBe('Jeanne')
    expect(raw).not.toContain('jf1987')
    expect(raw).not.toContain('exemple.invalid')
  })

  it('the query reads the e-mail server-side only (select), never the whole operator', async () => {
    db.review.findMany.mockResolvedValue([])
    await get()
    const arg = db.review.findMany.mock.calls[0][0] as { select: { operator: { select: Record<string, boolean> } } }
    expect(arg.select.operator.select).toEqual({ name: true, email: true })
  })
})
