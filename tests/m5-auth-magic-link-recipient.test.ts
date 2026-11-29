import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── MISSION 5 · AGENT 1 — THE MAGIC LINK IS SENT TO THE ADDRESS ON FILE, NEVER TO THE ONE TYPED ────────
//
// POST /api/auth/magic-link looks the account up with `prisma.operator.findUnique({ where: { email } })`,
// where `email` is the TYPED address (trimmed + lower-cased). The column is a MySQL/MariaDB
// `varchar(191) utf8mb4_unicode_ci` (prisma/manual-migrations/phase1-loyalty-refund.sql:23), so the
// equality is case- AND accent-insensitive: `jean@éxample.invalid` matches the row `jean@example.invalid`.
// Before this lot the route then e-mailed the sign-in link (and the 6-digit login code when the OTP is
// enabled) to the TYPED string — i.e. to a mailbox that is NOT the account's: whoever controls an
// accent-variant domain receives a one-click sign-in to the victim's account, without any password.
//
// The guard: the recipient and the OTP binding are the STORED `operator.email`, the address the account
// proved it owns. The typed string decides nothing after the lookup. This suite EXECUTES the real route
// (Prisma, nodemailer and the OTP issuer mocked) and feeds it a lookup that behaves like the database.
//
// RED before the fix: the two "variant" cases send to `jean@éxample.invalid`.

const { db, sendMail, issueEmailOtp } = vi.hoisted(() => ({
  db: { operator: { findUnique: vi.fn(), update: vi.fn() } },
  sendMail: vi.fn(),
  issueEmailOtp: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }))
vi.mock('@/i18n', () => ({ locales: ['fr', 'en', 'es', 'ar', 'it'], defaultLocale: 'fr' }))
vi.mock('@/lib/magic-link', () => ({
  createMagicLinkToken: () => ({ token: 'op1.deadbeef', hash: 'h', expiry: new Date(Date.now() + 900_000) }),
  MAGIC_TTL_MS: 15 * 60 * 1000,
}))
vi.mock('@/lib/email-otp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email-otp')>()
  return { ...actual, issueEmailOtp, isEmailOtpEnabled: () => process.env.AUTH_EMAIL_OTP_ENABLED === 'true' }
})

import { POST } from '@/app/api/auth/magic-link/route'

const STORED = 'jean@example.invalid'          // the address on file (the one the account owns)
const VARIANT = 'jean@éxample.invalid'         // collates EQUAL under utf8mb4_unicode_ci, a different mailbox
const ROW = { id: 'op1', name: 'Jean', status: 'active', email: STORED }

const post = (email: string) =>
  POST(new Request('https://app.grubano.com/api/auth/magic-link', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, locale: 'fr' }),
  }) as never)

/** The database as the route sees it: an accent-insensitive unique lookup on `email`. */
const collationInsensitiveLookup = (args: { where: { email: string } }) => {
  const asked = args.where.email.normalize('NFD').replace(new RegExp('\\p{M}', 'gu'), '').toLowerCase()
  const have = STORED.normalize('NFD').replace(new RegExp('\\p{M}', 'gu'), '').toLowerCase()
  return Promise.resolve(asked === have ? ROW : null)
}

const ENV = { ...process.env }
beforeEach(() => {
  vi.clearAllMocks()
  db.operator.findUnique.mockImplementation(collationInsensitiveLookup)
  db.operator.update.mockResolvedValue({})
  issueEmailOtp.mockResolvedValue({ ok: true, code: '123456' })
  process.env.SMTP_PASS = 'x'
  process.env.NEXTAUTH_URL = 'https://app.grubano.com'
  delete process.env.AUTH_EMAIL_OTP_ENABLED
  delete process.env.RATE_LIMIT_ENABLED
})
afterEach(() => { process.env = { ...ENV } })

describe('POST /api/auth/magic-link — recipient = the address on file', () => {
  it('typed accent-variant that collates equal → the link goes to the STORED address, not the typed one', async () => {
    const res = await post(VARIANT)
    expect((await res.json()).ok).toBe(true)                 // generic answer, unchanged
    // the lookup was made with the typed (normalised) string — that is the database's job to match
    expect(db.operator.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { email: VARIANT } }))
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(sendMail.mock.calls[0][0].to).toBe(STORED)
    expect(sendMail.mock.calls[0][0].to).not.toBe(VARIANT)
  })

  it('with the login OTP enabled, the code is BOUND to the stored address and travels to it only', async () => {
    process.env.AUTH_EMAIL_OTP_ENABLED = 'true'
    await post(VARIANT)
    expect(issueEmailOtp).toHaveBeenCalledTimes(1)
    expect(issueEmailOtp.mock.calls[0][0]).toBe(STORED)
    expect(sendMail).toHaveBeenCalledTimes(1)
    const mail = sendMail.mock.calls[0][0]
    expect(mail.to).toBe(STORED)
    expect(mail.html).toContain('123456')                    // the code is in the mail — hence the recipient matters
  })

  it('CONTROL — exact address typed: same recipient as before, one mail, one lookup', async () => {
    await post(STORED)
    expect(db.operator.findUnique).toHaveBeenCalledTimes(1)
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(sendMail.mock.calls[0][0].to).toBe(STORED)
  })

  it('CONTROL — Unicode homoglyph that JS lower-cases to ASCII (Kelvin sign K → k): the typed string is normalised BEFORE the lookup, and the mail still goes to the address on file', async () => {
    // "K" (KELVIN SIGN).toLowerCase() === "k" — the class of the next-auth e-mail advisory. This app
    // has no EmailProvider; its own passwordless path normalises first, then trusts the row, not the input.
    const kelvin = `Kevin@example.invalid`
    db.operator.findUnique.mockImplementation((args: { where: { email: string } }) =>
      Promise.resolve(args.where.email === 'kevin@example.invalid' ? { ...ROW, email: 'kevin@example.invalid' } : null))
    await post(kelvin)
    expect(db.operator.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { email: 'kevin@example.invalid' } }))
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(sendMail.mock.calls[0][0].to).toBe('kevin@example.invalid')
  })

  it('CONTROL — unknown address: no lookup match, no mail, same generic body (anti-enumeration kept)', async () => {
    const res = await post('nobody@example.invalid')
    expect((await res.json()).ok).toBe(true)
    expect(sendMail).not.toHaveBeenCalled()
    expect(issueEmailOtp).not.toHaveBeenCalled()
  })
})
