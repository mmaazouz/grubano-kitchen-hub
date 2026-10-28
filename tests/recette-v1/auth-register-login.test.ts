import { describe, it, expect, beforeEach, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { NextRequest } from 'next/server'

// ── RECETTE V1 · R-A1…R-A4 — SIGN-UP, SIGN-IN AND THE IDENTITY A SESSION CARRIES ────────────────────
//
// Executes the REAL POST /api/auth/register handler and the REAL CredentialsProvider `authorize`
// (lib/auth.ts — `providers[0].options.authorize`, NOT the provider's top-level stub) plus the real
// `jwt` / `session` callbacks. Only Prisma, nodemailer and the role-set reader are mocked.
//
// What the manual recette (R-C1) checks in a browser, proven here for every branch:
//   R-A1  sign-up creates a CONSUMER, whatever the body says (no role/status escalation), bcrypt-hashed
//         at cost 12, no hash in the answer, 409 on an existing e-mail, 400 on invalid input;
//   R-A2  sign-in by password refuses: wrong password, suspended, pending (unverified partner),
//         passwordless account, legacy plaintext column; and never touches the DB without both fields;
//   R-A3  the session exposes the id the JWT was minted for (`sub`) and its role — the identity the
//         account-switch gates compare against;
//   R-A4  the welcome e-mail is best-effort: no SMTP ⇒ account still created, audit row `skipped`.
//
// Fixtures are manifestly fictitious (@example.test, no real person).

const { db, mailer } = vi.hoisted(() => ({
  db: {
    operator:        { findUnique: vi.fn(), create: vi.fn() },
    loyaltyCustomer: { upsert: vi.fn() },
    emailLog:        { create: vi.fn() },
    operatorRole:    { findMany: vi.fn() },
  },
  mailer: { sendMail: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('nodemailer', () => ({ default: { createTransport: () => mailer } }))

import { POST as register } from '@/app/api/auth/register/route'
import { authOptions } from '@/lib/auth'

type AuthorizeFn = (c: Record<string, string> | undefined, req?: unknown) => Promise<{ id: string; role: string; roles?: string[] } | null>
const authorize = (authOptions.providers[0] as unknown as { options: { authorize: AuthorizeFn } }).options.authorize

const post = (body: unknown) =>
  new NextRequest('http://localhost/api/auth/register', {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
  })

const EMAIL = 'qa-alpha@example.test'
const PASSWORD = 'Recette-V1-unique-passphrase'

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.RATE_LIMIT_ENABLED
  delete process.env.SMTP_PASS
  db.operator.findUnique.mockResolvedValue(null)
  db.operator.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'op-new', ...data }))
  db.loyaltyCustomer.upsert.mockResolvedValue({})
  db.emailLog.create.mockResolvedValue({})
  db.operatorRole.findMany.mockResolvedValue([])
  mailer.sendMail.mockResolvedValue({})
})

describe('[R-A1] POST /api/auth/register — always a consumer, never an escalation', () => {
  it('a body asking for admin / restaurant / active flags still creates role consumer, status active', async () => {
    const res = await register(post({
      name: 'QA Alpha', email: EMAIL, password: PASSWORD,
      role: 'admin', roles: ['admin', 'restaurant'], status: 'active', isAdmin: true, emailVerified: true,
    }))
    expect(res.status).toBe(201)
    expect(db.operator.create).toHaveBeenCalledTimes(1)
    const data = db.operator.create.mock.calls[0][0].data
    expect(Object.keys(data).sort()).toEqual(['email', 'name', 'password', 'role', 'status'])
    expect(data.role).toBe('consumer')
    expect(data.status).toBe('active')
    const body = await res.json()
    expect(body).toEqual({ id: 'op-new', email: EMAIL, role: 'consumer' })
  })

  it('the password is stored as a bcrypt hash of cost 12, never in clear, never echoed', async () => {
    const res = await register(post({ name: 'QA Alpha', email: EMAIL, password: PASSWORD }))
    const stored = db.operator.create.mock.calls[0][0].data.password as string
    expect(stored).not.toBe(PASSWORD)
    expect(stored).toMatch(/^\$2[aby]\$12\$/)
    expect(await bcrypt.compare(PASSWORD, stored)).toBe(true)
    expect(JSON.stringify(await res.json())).not.toContain('$2')
  })

  it('an existing e-mail → 409, nothing created, no e-mail sent', async () => {
    db.operator.findUnique.mockResolvedValue({ id: 'op-existing', email: EMAIL })
    const res = await register(post({ name: 'QA Alpha', email: EMAIL, password: PASSWORD }))
    expect(res.status).toBe(409)
    expect(db.operator.create).not.toHaveBeenCalled()
    expect(mailer.sendMail).not.toHaveBeenCalled()
  })

  it.each([
    ['invalid e-mail', { name: 'QA Alpha', email: 'not-an-email', password: PASSWORD }],
    ['short password', { name: 'QA Alpha', email: EMAIL, password: 'short' }],
    ['short name', { name: 'Q', email: EMAIL, password: PASSWORD }],
    ['missing password', { name: 'QA Alpha', email: EMAIL }],
  ])('%s → 400, no DB write', async (_label, body) => {
    const res = await register(post(body))
    expect(res.status).toBe(400)
    expect(db.operator.create).not.toHaveBeenCalled()
  })
})

describe('[R-A4] welcome e-mail is best-effort and audited', () => {
  it('no SMTP_PASS ⇒ account created (201), no mail attempted, audit row `skipped`', async () => {
    const res = await register(post({ name: 'QA Alpha', email: EMAIL, password: PASSWORD }))
    expect(res.status).toBe(201)
    expect(mailer.sendMail).not.toHaveBeenCalled()
    expect(db.emailLog.create.mock.calls[0][0].data).toMatchObject({ trigger: 'consumer_welcome', status: 'skipped' })
  })

  it('SMTP failure ⇒ still 201, audit row `failed`', async () => {
    process.env.SMTP_PASS = 'fake-smtp-pass-for-test'
    mailer.sendMail.mockRejectedValue(new Error('smtp down'))
    const res = await register(post({ name: 'QA Alpha', email: EMAIL, password: PASSWORD }))
    expect(res.status).toBe(201)
    expect(db.emailLog.create.mock.calls[0][0].data.status).toBe('failed')
  })

  it('a loyalty wallet at 0 point is opened for the new consumer (best-effort)', async () => {
    await register(post({ name: 'QA Alpha', email: EMAIL, password: PASSWORD }))
    expect(db.loyaltyCustomer.upsert.mock.calls[0][0]).toMatchObject({ where: { email: EMAIL }, create: { pointsBalance: 0 } })
  })
})

describe('[R-A2] password sign-in — every refusal branch', () => {
  // Low bcrypt cost for fixtures only: compare() honours whatever cost the hash carries.
  const row = async (over: Record<string, unknown> = {}) => ({
    id: 'op-A', name: 'QA Alpha', email: EMAIL, role: 'consumer', status: 'active',
    password: await bcrypt.hash(PASSWORD, 4), ...over,
  })

  it('active consumer + right password → the consumer identity (positive control)', async () => {
    db.operator.findUnique.mockResolvedValue(await row())
    const u = await authorize({ email: EMAIL, password: PASSWORD })
    expect(u).toMatchObject({ id: 'op-A', role: 'consumer', roles: ['consumer'] })
  })

  it('wrong password → null', async () => {
    db.operator.findUnique.mockResolvedValue(await row())
    expect(await authorize({ email: EMAIL, password: PASSWORD + 'x' })).toBeNull()
  })

  it('unknown e-mail → null', async () => {
    expect(await authorize({ email: 'nobody@example.test', password: PASSWORD })).toBeNull()
  })

  it.each(['suspended', 'pending'])('status %s + right password → null', async (status) => {
    db.operator.findUnique.mockResolvedValue(await row({ status }))
    expect(await authorize({ email: EMAIL, password: PASSWORD })).toBeNull()
  })

  it('status pending_review (e-mail verified, onboarding) + right password → allowed', async () => {
    db.operator.findUnique.mockResolvedValue(await row({ status: 'pending_review', role: 'restaurant' }))
    expect(await authorize({ email: EMAIL, password: PASSWORD })).toMatchObject({ id: 'op-A', role: 'restaurant' })
  })

  it.each(['', PASSWORD, 'anything'])('passwordless account (password null) never signs in by password (given %j)', async (given) => {
    db.operator.findUnique.mockResolvedValue(await row({ password: null }))
    expect(await authorize({ email: EMAIL, password: given })).toBeNull()
  })

  it('legacy plaintext column equal to the given password → null (bcrypt only)', async () => {
    db.operator.findUnique.mockResolvedValue(await row({ password: PASSWORD }))
    expect(await authorize({ email: EMAIL, password: PASSWORD })).toBeNull()
  })

  it.each([
    ['no credentials', undefined],
    ['e-mail only', { email: EMAIL }],
    ['password only', { password: PASSWORD }],
  ])('%s → null without any DB lookup', async (_label, creds) => {
    expect(await authorize(creds as Record<string, string> | undefined)).toBeNull()
    expect(db.operator.findUnique).not.toHaveBeenCalled()
  })
})

describe('[R-A3] the session carries exactly the identity the JWT was minted for', () => {
  const jwt = authOptions.callbacks!.jwt! as unknown as (a: { token: Record<string, unknown>; user?: Record<string, unknown> }) => Promise<Record<string, unknown>>
  const session = authOptions.callbacks!.session! as unknown as (a: { session: { user: Record<string, unknown> }; token: Record<string, unknown> }) => Promise<{ user: Record<string, unknown> }>

  it('sign-in as A then sign-in as B in the same browser ⇒ the session id follows `sub`, role follows the user', async () => {
    const tA = await jwt({ token: { sub: 'op-A' }, user: { id: 'op-A', role: 'consumer', roles: ['consumer'] } })
    const sA = await session({ session: { user: { name: 'QA Alpha' } }, token: tA })
    expect(sA.user).toMatchObject({ id: 'op-A', role: 'consumer', roles: ['consumer'] })

    const tB = await jwt({ token: { sub: 'op-B' }, user: { id: 'op-B', role: 'consumer', roles: ['consumer'] } })
    const sB = await session({ session: { user: { name: 'QA Bravo' } }, token: tB })
    expect(sB.user.id).toBe('op-B')
    expect(sB.user.id).not.toBe(sA.user.id)
  })

  it('a token refresh (no user) keeps the minted role — it is never upgraded by the client', async () => {
    const t = await jwt({ token: { sub: 'op-A', role: 'consumer', roles: ['consumer'] } })
    expect(t).toMatchObject({ sub: 'op-A', role: 'consumer', roles: ['consumer'] })
  })

  it('a user without a role (OAuth / legacy) defaults to consumer, never to an operator role', async () => {
    const t = await jwt({ token: { sub: 'op-O' }, user: { id: 'op-O' } })
    expect(t.role).toBe('consumer')
    expect(t.roles).toEqual(['consumer'])
  })

  it('the sign-in page is the single consumer auth page', () => {
    expect(authOptions.pages?.signIn).toBe('/eat/auth')
    expect(authOptions.session?.strategy).toBe('jwt')
  })
})
