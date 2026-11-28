import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { NextRequest } from 'next/server'
import { Prisma } from '@prisma/client'

// ── R31 — POST /api/partners/register under CONCURRENT same-email signups ─────────
// Two submissions for the same email can both pass the findUnique pre-check (each sees
// "no account") before either create() lands. The DB @unique(email) then rejects the
// second create with P2002. That loser must get the SAME generic anti-enumeration 200
// (never a 500 that tells it "this email just got taken"), and must NOT send a second
// verification email / admin alert. Any OTHER error must still surface as a 500.
//
// Everything is mocked: an in-memory Operator table with a real unique-email constraint
// (throws a genuine Prisma P2002), nodemailer, DNS, admin-alert emails. No DB, no SMTP.

const { db, mailer, adminAlert, makeToken, state } = vi.hoisted(() => {
  const state = {
    emails: new Set<string>(),
    nextId: 0,
    // When set, every findUnique waits on this gate — lets the test hold all requests
    // past the pre-check (all see "no account") before any create runs.
    gate: null as Promise<void> | null,
    arrived: 0,
  }
  return {
    state,
    db: {
      operator: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
      emailLog: { create: vi.fn() },
    },
    mailer: { sendMail: vi.fn() },
    adminAlert: vi.fn(),
    makeToken: vi.fn(),
  }
})
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/partner-verification', () => ({ createVerificationToken: makeToken }))
vi.mock('@/lib/transactional-emails', () => ({ sendAdminNewPartnerEmail: adminAlert }))
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: mailer.sendMail }) } }))
vi.mock('dns', () => ({ promises: {
  resolveMx: vi.fn().mockResolvedValue([{ exchange: 'mx.example', priority: 10 }]),
  resolve:   vi.fn().mockResolvedValue(['1.2.3.4']),
} }))

import { POST } from '@/app/api/partners/register/route'

function p2002(target: unknown) {
  return new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed on the constraint: `' + String(target) + '`',
    { code: 'P2002', clientVersion: '5.22.0', meta: { target } },
  )
}

let ip = 0
function post(body: Record<string, unknown>) {
  ip++
  const req = new Request('http://business.grubano.com/api/partners/register', {
    method:  'POST',
    headers: {
      'content-type':     'application/json',
      'x-forwarded-host': 'business.grubano.com',
      'x-forwarded-for':  `10.31.0.${ip}`,
    },
    body: JSON.stringify(body),
  })
  return POST(req as unknown as NextRequest)
}

const VALID = { name: 'Marco Pizzeria', email: 'marco@grubano.com', consent: true, formStartedAt: 0 }

// Fire `n` identical requests; all of them pass findUnique (no account yet) before any
// create() is allowed to run — the exact interleaving of the race.
async function raceSameEmail(n: number, body = VALID) {
  let release!: () => void
  state.gate = new Promise<void>(r => { release = r })
  const pending = Array.from({ length: n }, () => post(body))
  // Wait until every request is parked inside findUnique, then release them together.
  await vi.waitFor(() => expect(state.arrived).toBe(n))
  release()
  return Promise.all(pending)
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SMTP_PASS = 'x'
  state.emails.clear()
  state.nextId = 0
  state.gate = null
  state.arrived = 0
  makeToken.mockImplementation((id: string) => ({ token: `tok.${id}`, hash: `hash.${id}`, expiry: new Date(8.64e15) }))
  db.operator.findUnique.mockImplementation(async ({ where }: { where: { email: string } }) => {
    state.arrived++
    if (state.gate) await state.gate
    return state.emails.has(where.email) ? { id: 'existing' } : null
  })
  db.operator.create.mockImplementation(async ({ data }: { data: { email: string } }) => {
    await Promise.resolve() // async like a real round-trip
    if (state.emails.has(data.email)) throw p2002('Operator_email_key') // MySQL reports the index name
    state.emails.add(data.email)
    return { id: `op${++state.nextId}` }
  })
  db.operator.update.mockResolvedValue({})
  db.emailLog.create.mockResolvedValue({})
  mailer.sendMail.mockResolvedValue({})
  adminAlert.mockResolvedValue(undefined)
})

describe('R31 — concurrent same-email partner signups', () => {
  it('two simultaneous requests, both see no account → ONE account, ONE email flow, two identical generic 200s', async () => {
    const [a, b] = await raceSameEmail(2)

    // Both pre-checks really saw "no account" (the race happened).
    expect(db.operator.findUnique).toHaveBeenCalledTimes(2)
    expect(db.operator.create).toHaveBeenCalledTimes(2)

    // Exactly one account persisted.
    expect(Array.from(state.emails)).toEqual(['marco@grubano.com'])

    // Exactly one email flow: one token write, one verification mail, one audit log, one admin alert.
    expect(db.operator.update).toHaveBeenCalledTimes(1)
    expect(mailer.sendMail).toHaveBeenCalledTimes(1)
    expect(mailer.sendMail.mock.calls[0][0].to).toBe('marco@grubano.com')
    expect(db.emailLog.create).toHaveBeenCalledTimes(1)
    expect(adminAlert).toHaveBeenCalledTimes(1)

    // Non-revealing: both 200, byte-identical bodies (winner and loser indistinguishable).
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    const [ja, jb] = [await a.text(), await b.text()]
    expect(ja).toBe(jb)
    expect(JSON.parse(ja).ok).toBe(true)
  })

  it('the loser body equals the response for an already-registered email (no enumeration signal)', async () => {
    const [a, b] = await raceSameEmail(2)
    const raced = [await a.text(), await b.text()]

    // Later sequential attempt on the now-existing email (pre-check finds it).
    const later = await post(VALID)
    expect(later.status).toBe(200)
    const existingBody = await later.text()
    expect(raced).toEqual([existingBody, existingBody])
    expect(mailer.sendMail).toHaveBeenCalledTimes(1) // still one, total
  })

  it('five simultaneous requests → still one account and one email, no 500', async () => {
    const res = await raceSameEmail(5)
    expect(res.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    expect(state.emails.size).toBe(1)
    expect(mailer.sendMail).toHaveBeenCalledTimes(1)
    expect(adminAlert).toHaveBeenCalledTimes(1)
    expect(db.operator.update).toHaveBeenCalledTimes(1)
  })

  it('case variants of the same email race onto the same normalized row', async () => {
    let release!: () => void
    state.gate = new Promise<void>(r => { release = r })
    const p1 = post({ ...VALID, email: 'Marco@Grubano.com' })
    const p2 = post({ ...VALID, email: 'MARCO@grubano.com' })
    await vi.waitFor(() => expect(state.arrived).toBe(2))
    release()
    const [a, b] = await Promise.all([p1, p2])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(Array.from(state.emails)).toEqual(['marco@grubano.com'])
    expect(mailer.sendMail).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['field list ["email"]', ['email']],
    ['legacy Prisma 2 index name', 'Operator.email_unique'],
    ['bare field name', 'email'],
  ])('P2002 with the email target reported as %s is also absorbed', async (_label, target) => {
    db.operator.findUnique.mockResolvedValue(null)
    db.operator.create.mockRejectedValueOnce(p2002(target))
    const res = await post(VALID)
    expect(res.status).toBe(200)
    expect(db.operator.update).not.toHaveBeenCalled()
    expect(mailer.sendMail).not.toHaveBeenCalled()
    expect(adminAlert).not.toHaveBeenCalled()
    expect(db.emailLog.create).not.toHaveBeenCalled()
  })
})

describe('R31 — the P2002 absorption is targeted, other errors are NOT masked', () => {
  beforeEach(() => {
    db.operator.findUnique.mockResolvedValue(null)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('P2002 on a different unique constraint → 500 (not swallowed)', async () => {
    db.operator.create.mockRejectedValueOnce(p2002('Operator_referralCode_key'))
    const res = await post(VALID)
    expect(res.status).toBe(500)
    expect(mailer.sendMail).not.toHaveBeenCalled()
  })

  it.each([
    ['a non-email field list', ['id']],
    ['a composite list that includes email', ['email', 'brandId']],
    ['a lookalike index name', 'Operator_email_backup_key'],
    ['the primary key', 'PRIMARY'],
  ])('P2002 with %s → 500', async (_label, target) => {
    db.operator.create.mockRejectedValueOnce(p2002(target))
    const res = await post(VALID)
    expect(res.status).toBe(500)
  })

  it('P2002 with no target metadata → 500 (cannot prove it is the email)', async () => {
    db.operator.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '5.22.0' }),
    )
    const res = await post(VALID)
    expect(res.status).toBe(500)
  })

  it('a non-unique Prisma error on create (e.g. P2000) → 500', async () => {
    db.operator.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Value too long', { code: 'P2000', clientVersion: '5.22.0', meta: { target: 'email' } }),
    )
    const res = await post(VALID)
    expect(res.status).toBe(500)
  })

  it('a plain object that merely looks like P2002 (not a Prisma error) → 500', async () => {
    db.operator.create.mockRejectedValueOnce({ code: 'P2002', meta: { target: 'Operator_email_key' } })
    const res = await post(VALID)
    expect(res.status).toBe(500)
  })

  it('a P2002 raised AFTER create (e.g. token update) is not treated as a duplicate signup → 500', async () => {
    db.operator.create.mockResolvedValueOnce({ id: 'op1' })
    db.operator.update.mockRejectedValueOnce(p2002('Operator_email_key'))
    const res = await post(VALID)
    expect(res.status).toBe(500)
    expect(mailer.sendMail).not.toHaveBeenCalled()
  })
})
