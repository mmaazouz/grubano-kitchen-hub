import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NextRequest } from 'next/server'
import { Prisma } from '@prisma/client'

// R36 — the verification token must NEVER be e-mailed towards a third-party host.
// R34 probe: PARTNER_REGISTER_ALLOW_HOST='*' and no PARTNER_APP_URL ⇒ a forged
// X-Forwarded-Host / Host (client-controlled on o2switch, V-5) became the host of
// the link in a genuine Grubano e-mail ⇒ token theft on click.
// Mocks only: no DB, SMTP, DNS or HTTP; every address / host is fictitious.
const SECRET = 'r36-secret-token-DO-NOT-LEAK'
const { db, mail, alert, makeToken } = vi.hoisted(() => ({
  db: {
    operator: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    emailLog: { create: vi.fn() },
  },
  mail: { sendMail: vi.fn() },
  alert: vi.fn(),
  makeToken: vi.fn(() => ({ token: 'r36-secret-token-DO-NOT-LEAK', hash: 'fakehash', expiry: new Date(8.64e15) })),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/partner-verification', () => ({ createVerificationToken: makeToken }))
vi.mock('@/lib/transactional-emails', () => ({ sendAdminNewPartnerEmail: alert }))
vi.mock('nodemailer', () => ({ default: { createTransport: () => mail } }))
vi.mock('dns', () => ({ promises: {
  resolveMx: vi.fn().mockResolvedValue([{ exchange: 'fake.example', priority: 10 }]),
  resolve: vi.fn().mockResolvedValue(['192.0.2.1']),
} }))

import { POST } from '@/app/api/partners/register/route'
import { partnerRegisterLimiter } from '@/lib/partner-register-rate-limit'

const GOOD = { name: 'QA R36', email: 'qa-r36@example.com', consent: true, formStartedAt: 0 }
let n = 0
function register(headers: Record<string, string>) {
  n += 1 // fresh fictitious client per call: these cases are not about the quota
  return POST(new Request('https://business.grubano.com/api/partners/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': `198.18.36.${n % 250}`, ...headers },
    body: JSON.stringify(GOOD),
  }) as unknown as NextRequest)
}
const sentLink = () => /href="([^"]+)"/.exec(mail.sendMail.mock.calls[0][0].html as string)![1]
const CANON = `https://business.grubano.com/api/partners/verify-email?token=${SECRET}`

type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void }
let spies: Spy[] = []
beforeEach(() => {
  vi.clearAllMocks()
  partnerRegisterLimiter.reset()
  delete process.env.PARTNER_APP_URL
  delete process.env.PARTNER_REGISTER_ALLOW_HOST
  process.env.SMTP_PASS = 'fake-test-only'
  db.operator.findUnique.mockResolvedValue(null)
  db.operator.create.mockResolvedValue({ id: 'fake-operator' })
  db.operator.update.mockResolvedValue({})
  db.emailLog.create.mockResolvedValue({})
  mail.sendMail.mockResolvedValue({})
  alert.mockResolvedValue(undefined)
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
    (k) => vi.spyOn(console, k).mockImplementation(() => {}) as unknown as Spy)
})
afterEach(() => {
  // No console channel may ever carry the token (nor the forged host's link).
  for (const s of spies) {
    for (const c of s.mock.calls) {
      const text = c.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')
      expect(text).not.toContain(SECRET)
    }
    s.mockRestore()
  }
  delete process.env.PARTNER_APP_URL
  delete process.env.PARTNER_REGISTER_ALLOW_HOST
})

// ── 1. Reproduction R34 (red on 0cbac35e) ────────────────────────────────────
describe('R36 / wildcard "*" never authorises the host of the verification link', () => {
  it.each([
    ['X-Forwarded-Host', { 'x-forwarded-host': 'evil.example' }],
    ['Host', { host: 'evil.example' }],
    ['X-Forwarded-Host with port', { 'x-forwarded-host': 'evil.example:8443' }],
    ['upper-case X-Forwarded-Host', { 'x-forwarded-host': 'EVIL.Example' }],
    ['X-Forwarded-Host list', { 'x-forwarded-host': 'evil.example, business.grubano.com' }],
    ['Host + forged http proto', { host: 'evil.example', 'x-forwarded-proto': 'http' }],
  ])('NEGATIVE: "*" + forged %s → canonical partner link, never evil.example', async (_l, h) => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    const res = await register(h as Record<string, string>)
    if (res.status === 404) { // a malformed authority is refused outright: also safe
      expect(mail.sendMail).not.toHaveBeenCalled()
      return
    }
    expect(res.status).toBe(200)
    expect(mail.sendMail).toHaveBeenCalledTimes(1)
    const link = sentLink()
    expect(link).toBe(CANON)
    expect(link.toLowerCase()).not.toContain('evil')
  })

  it('NEGATIVE: "*" among explicit hosts is still not an authorisation for a foreign host', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'staging.example, *'
    await register({ 'x-forwarded-host': 'evil.example' })
    expect(sentLink()).toBe(CANON)
  })

  it('NEGATIVE: "*" + loopback is not explicit (canonical https link, R33-B kept)', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ host: 'localhost:3000', 'x-forwarded-proto': 'http' })
    expect(sentLink()).toBe(CANON)
  })

  it('NEGATIVE: X-Forwarded-Host wins over Host and is still pinned', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ host: 'business.grubano.com', 'x-forwarded-host': 'evil.example' })
    expect(sentLink()).toBe(CANON)
  })

  it('POSITIVE: "*" + a first-party Grubano host keeps its portal (https, no port)', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ 'x-forwarded-host': 'app.grubano.com:8443', 'x-forwarded-proto': 'http' })
    expect(sentLink()).toBe(`https://app.grubano.com/api/partners/verify-email?token=${SECRET}`)
  })
})

// ── 2. Malformed authorities (userinfo / trailing dot / bad port) ────────────
describe('R36 / malformed authorities never reach the mailer, even with "*"', () => {
  it.each([
    'business.grubano.com:@evil.example',
    'evil.example@business.grubano.com',
    'business.grubano.com.',
    'evil.example.',
    'evil.example:99999',
    'evil.example/x',
  ])('NEGATIVE: %s → 404, no account, no mail', async (xfh) => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    const res = await register({ 'x-forwarded-host': xfh })
    expect(res.status).toBe(404)
    expect(db.operator.create).not.toHaveBeenCalled()
    expect(mail.sendMail).not.toHaveBeenCalled()
  })
})

// ── 3. Legitimate configurations are unchanged ───────────────────────────────
describe('R36 / legitimate configurations keep their link', () => {
  it('POSITIVE: no allow-list, production host → unchanged canonical link', async () => {
    const res = await register({ 'x-forwarded-host': 'business.grubano.com' })
    expect(res.status).toBe(200)
    expect(sentLink()).toBe(CANON)
  })

  it('NEGATIVE: config absent + foreign host → 404 (gate unchanged), no mail', async () => {
    const res = await register({ 'x-forwarded-host': 'evil.example' })
    expect(res.status).toBe(404)
    expect(mail.sendMail).not.toHaveBeenCalled()
  })

  it('POSITIVE: valid PARTNER_APP_URL wins over "*" and any forged header', async () => {
    process.env.PARTNER_APP_URL = 'https://business.grubano.com/'
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' })
    expect(sentLink()).toBe(CANON)
  })

  it('POSITIVE: explicit allowlisted staging PARTNER_APP_URL preserves its verified origin', async () => {
    process.env.PARTNER_APP_URL = 'https://staging.example'
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'staging.example, *'
    await register({ host: 'evil.example' })
    expect(sentLink()).toBe(`https://staging.example/api/partners/verify-email?token=${SECRET}`)
  })

  it.each([
    'javascript:alert(1)',
    'ftp://staging.example',
    'https://user:pw@evil.example',
    'https://business.grubano.com@evil.example',
    'not a url',
  ])('NEGATIVE: invalid PARTNER_APP_URL %j is ignored → safe fallback', async (bad) => {
    process.env.PARTNER_APP_URL = bad
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ 'x-forwarded-host': 'evil.example' })
    expect(sentLink()).toBe(CANON)
  })

  it.each([
    'http://evil.example',
    'https://evil.example',
    'https://staging.example',
    'http://business.grubano.com',
    'https://business.grubano.com/#x',
    'https://business.grubano.com/?q=1',
    'https://business.grubano.com/some-path',
    'https://business.grubano.com/" data-x="x',
    'https://business.grubano.com/%22data-x',
    'https://user:pw@business.grubano.com',
    'https://business.grubano.com.evil.example',
  ])('NEGATIVE: unsafe configured PARTNER_APP_URL %j never controls token destination', async (bad) => {
    process.env.PARTNER_APP_URL = bad
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ 'x-forwarded-host': 'business.grubano.com' })
    expect(sentLink()).toBe(CANON)
  })

  it('NEGATIVE: wildcard does not trust a configured third-party domain', async () => {
    process.env.PARTNER_APP_URL = 'https://staging.example'
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ host: 'business.grubano.com' })
    expect(sentLink()).toBe(CANON)
  })

  it('POSITIVE: explicitly allowed local HTTP origin is retained for offline dev only', async () => {
    process.env.PARTNER_APP_URL = 'http://localhost:3000/'
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'localhost'
    await register({ host: 'localhost:3000' })
    expect(sentLink()).toBe(`http://localhost:3000/api/partners/verify-email?token=${SECRET}`)
  })

  it('POSITIVE: host named EXPLICITLY in the allow-list keeps its link (staging parity)', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'staging.example'
    await register({ 'x-forwarded-host': 'STAGING.example:8443' })
    expect(sentLink()).toBe(`https://staging.example:8443/api/partners/verify-email?token=${SECRET}`)
  })

  it('POSITIVE: explicit loopback dev host keeps its http link (R33-B)', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'localhost'
    await register({ host: 'localhost:3000', 'x-forwarded-proto': 'http' })
    expect(sentLink()).toBe(`http://localhost:3000/api/partners/verify-email?token=${SECRET}`)
  })

  it('NEGATIVE: an explicit host does not open another one', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'staging.example'
    const res = await register({ 'x-forwarded-host': 'evil.example' })
    expect(res.status).toBe(404)
    expect(mail.sendMail).not.toHaveBeenCalled()
  })
})

// ── 4. Anti-enumeration: the HTTP answer does not depend on the host outcome ──
describe('R36 / response is identical whatever the link host became', () => {
  it('forged host, legit host, existing e-mail and P2002 race → same 200 body', async () => {
    const bodies: string[] = []
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    const cases: Record<string, string>[] = [{ 'x-forwarded-host': 'evil.example' }, { host: 'evil.example' }, { 'x-forwarded-host': 'business.grubano.com' }]
    for (const h of cases) {
      const res = await register(h)
      expect(res.status).toBe(200)
      bodies.push(await res.text())
    }
    db.operator.findUnique.mockResolvedValueOnce({ id: 'already' })
    const existing = await register({ 'x-forwarded-host': 'evil.example' })
    expect(existing.status).toBe(200)
    bodies.push(await existing.text())
    // R31 race loser (P2002 on Operator.email) on a forged host: same body, no mail.
    mail.sendMail.mockClear()
    db.operator.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed', { code: 'P2002', clientVersion: '5.22.0', meta: { target: 'Operator_email_key' } }))
    const race = await register({ host: 'evil.example' })
    expect(race.status).toBe(200)
    bodies.push(await race.text())
    expect(mail.sendMail).not.toHaveBeenCalled()
    expect(new Set(bodies).size).toBe(1)
    expect(bodies[0]).not.toContain(SECRET)
    expect(bodies[0]).not.toContain('evil')
  })

  it('mail failure on a forged host: still the generic 200, token not logged', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    mail.sendMail.mockRejectedValueOnce(new Error('smtp down'))
    const res = await register({ 'x-forwarded-host': 'evil.example' })
    expect(res.status).toBe(200)
    expect((await res.json()).ok).toBe(true)
    expect(db.emailLog.create.mock.calls[0][0].data.status).toBe('failed')
    // console spies are checked for the token in afterEach
  })

  it('the admin alert never carries the token nor the forged host', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ 'x-forwarded-host': 'evil.example' })
    const payload = JSON.stringify(alert.mock.calls)
    expect(payload).not.toContain(SECRET)
    expect(payload).not.toContain('evil')
  })
})
