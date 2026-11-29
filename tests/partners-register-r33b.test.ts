import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isIPv6 as nodeIsIPv6, isIPv4 as nodeIsIPv4 } from 'node:net'
import type { NextRequest } from 'next/server'

// R33-B — fixes after independent review. Mocks only (no DB / SMTP / DNS /
// HTTP); every address and host is fictitious or a documentation range.
const { db, mail, alert, makeToken } = vi.hoisted(() => ({
  db: {
    operator: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    emailLog: { create: vi.fn() },
  },
  mail: { sendMail: vi.fn() },
  alert: vi.fn(),
  makeToken: vi.fn(() => ({ token: 'fake', hash: 'fakehash', expiry: new Date(8.64e15) })),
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
import { isIPv6Literal, isIPv4Literal, isIPLiteral } from '@/lib/ip-literal'
import { resolveClientIp, rateLimitExceeded, __resetRateLimit } from '@/lib/rate-limit'

const GOOD = { name: 'QA Test', email: 'qa-r33b@example.com', consent: true, formStartedAt: 0 }
let n = 0
function register(headers: Record<string, string>) {
  n += 1
  return POST(new Request('https://business.grubano.com/api/partners/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': `198.18.70.${n % 250}`, ...headers },
    body: JSON.stringify(GOOD),
  }) as unknown as NextRequest)
}
const sentLink = () => /href="([^"]+)"/.exec(mail.sendMail.mock.calls[0][0].html as string)![1]

beforeEach(() => {
  vi.clearAllMocks()
  partnerRegisterLimiter.reset()
  __resetRateLimit()
  delete process.env.PARTNER_APP_URL
  delete process.env.PARTNER_REGISTER_ALLOW_HOST
  delete process.env.RATE_LIMIT_TRUSTED_IP_HEADER
  process.env.SMTP_PASS = 'fake-test-only'
  db.operator.findUnique.mockResolvedValue(null)
  db.operator.create.mockResolvedValue({ id: 'fake-operator' })
  db.operator.update.mockResolvedValue({})
  db.emailLog.create.mockResolvedValue({})
  mail.sendMail.mockResolvedValue({})
  alert.mockResolvedValue(undefined)
})
afterEach(() => {
  // Restore ONLY the console spy: restoreAllMocks would also wipe the dns mock.
  const w = console.warn as unknown as { mockRestore?: () => void }
  w.mockRestore?.()
  delete process.env.PARTNER_REGISTER_ALLOW_HOST
  delete process.env.RATE_LIMIT_TRUSTED_IP_HEADER
  delete process.env.RATE_LIMIT_ENABLED
})

// ── 1. Verification link scheme ──────────────────────────────────────────────
describe('R33-B / X-Forwarded-Proto cannot downgrade the verification link', () => {
  it.each(['http', 'HTTP', ' http', 'http, https', 'http,https'])(
    'NEGATIVE: business.grubano.com + X-Forwarded-Proto "%s" → https link', async (xfp) => {
      const res = await register({ 'x-forwarded-host': 'business.grubano.com', 'x-forwarded-proto': xfp })
      expect(res.status).toBe(200)
      expect(sentLink()).toBe('https://business.grubano.com/api/partners/verify-email?token=fake')
    })

  it('NEGATIVE: the partner host stays https even if someone allow-lists it explicitly', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'business.grubano.com,localhost'
    await register({ 'x-forwarded-host': 'business.grubano.com:443', 'x-forwarded-proto': 'http' })
    expect(sentLink()).toBe('https://business.grubano.com:443/api/partners/verify-email?token=fake')
  })

  it('NEGATIVE: a non-loopback allow-listed staging host stays https', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'staging.example'
    await register({ 'x-forwarded-host': 'staging.example', 'x-forwarded-proto': 'http' })
    expect(sentLink()).toBe('https://staging.example/api/partners/verify-email?token=fake')
  })

  it('NEGATIVE: the "*" wildcard is not an explicit authorisation for http, even on localhost', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    await register({ host: 'localhost:3000', 'x-forwarded-proto': 'http' })
    // R36: '*' no longer authorises the link HOST either → canonical https base.
    expect(sentLink()).toBe('https://business.grubano.com/api/partners/verify-email?token=fake')
  })

  it('NEGATIVE: look-alike hosts are not loopback', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'localhost.evil.example,127.0.0.1.evil.example'
    await register({ 'x-forwarded-host': 'localhost.evil.example', 'x-forwarded-proto': 'http' })
    expect(sentLink().startsWith('https://')).toBe(true)
    mail.sendMail.mockClear()
    await register({ 'x-forwarded-host': '127.0.0.1.evil.example', 'x-forwarded-proto': 'http' })
    expect(sentLink().startsWith('https://')).toBe(true)
  })

  it.each([
    ['localhost', 'localhost:3000'],
    ['127.0.0.1', '127.0.0.1:3000'],
    ['[::1]', '[::1]:3000'],
    ['partner.localhost', 'partner.localhost:3000'],
  ])('POSITIVE: explicitly allow-listed loopback %s keeps an http link', async (allowed, hostHeader) => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = allowed
    const res = await register({ host: hostHeader, 'x-forwarded-proto': 'http' })
    expect(res.status).toBe(200)
    expect(sentLink()).toBe(`http://${hostHeader}/api/partners/verify-email?token=fake`)
  })

  it('POSITIVE: loopback without an http proto still gets https (unchanged default)', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'localhost'
    await register({ host: 'localhost:3000' })
    expect(sentLink()).toBe('https://localhost:3000/api/partners/verify-email?token=fake')
  })

  it('POSITIVE: PARTNER_APP_URL still wins (an explicit http dev URL is honoured)', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'localhost'
    process.env.PARTNER_APP_URL = 'http://localhost:3000/'
    await register({ 'x-forwarded-host': 'business.grubano.com', 'x-forwarded-proto': 'https' })
    expect(sentLink()).toBe('http://localhost:3000/api/partners/verify-email?token=fake')
  })
})

// ── 2. IPv6 literal validation ───────────────────────────────────────────────
describe('R33-B / isIPv6Literal is a real syntax check (pure code)', () => {
  const VALID = [
    '::', '::1', '1::', '2001:db8::1', '2001:DB8:0:0:8:800:200C:417A', '1:2:3:4:5:6:7:8',
    '1:2:3:4:5:6:7::', '::2:3:4:5:6:7:8', 'fe80::', '::ffff:192.0.2.1', '64:ff9b::192.0.2.33',
    '1:2:3:4:5:6:192.0.2.1', '::192.0.2.1', '0:0:0:0:0:0:0:0',
  ]
  const INVALID = [
    'a:b', ':', ':::', '1:', ':1', '1::2::3', '::1:', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8::',
    '12345::', 'g::1', '1.2.3.4', '::1.2.3', '::256.1.1.1', '1.2.3.4::', '::1.2.3.4:5',
    'fe80::1%eth0', '[::1]', '::1/128', ' ::1', '', '..', ':.', 'a:b:c', '1:2:3:4:5:6:7',
    '::ffff:01.2.3.4', 'abcd:'.repeat(9),
  ]
  it.each(VALID)('accepts %s', (s) => expect(isIPv6Literal(s)).toBe(true))
  it.each(INVALID)('rejects %j', (s) => expect(isIPv6Literal(s)).toBe(false))

  it('agrees with node:net isIPv6 on the corpus (zone ids excluded on purpose)', () => {
    for (const s of [...VALID, ...INVALID]) {
      if (s.includes('%')) continue
      expect([s, isIPv6Literal(s)]).toEqual([s, nodeIsIPv6(s)])
    }
  })

  it('agrees with node:net on 20 000 random strings over the IPv6 alphabet', () => {
    let seed = 0x5eed
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
    const alpha = '0123456789abcdefg:.'
    for (let i = 0; i < 20_000; i++) {
      const len = 1 + Math.floor(rnd() * 24)
      let s = ''
      for (let j = 0; j < len; j++) s += alpha[Math.floor(rnd() * alpha.length)]
      if (isIPv6Literal(s) !== nodeIsIPv6(s)) throw new Error('divergence on ' + JSON.stringify(s))
    }
  })

  it('IPv4 literal agrees with node:net (no leading zeros, ≤ 255)', () => {
    for (const s of ['192.0.2.1', '0.0.0.0', '255.255.255.255', '256.1.1.1', '01.2.3.4', '1.2.3', '1.2.3.4.5', 'a.b.c.d'])
      expect([s, isIPv4Literal(s)]).toEqual([s, nodeIsIPv4(s)])
    expect(isIPLiteral('a:b')).toBe(false)
  })

  it('lib/ip-literal and lib/rate-limit pull in no Node built-in', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of ['lib/ip-literal.ts', 'lib/rate-limit.ts']) {
      const src = readFileSync(f, 'utf8')
      expect(src).not.toMatch(/from ['"](node:)?(net|dns|fs|crypto|os)['"]/)
      expect(src).not.toMatch(/require\(/)
    }
  })
})

// ── 3. Trusted header enabled but absent / invalid (option NOT activated anywhere) ──
describe('R33-B / RATE_LIMIT_TRUSTED_IP_HEADER enabled, header absent or invalid', () => {
  const req = (h: Record<string, string>) => new Request('http://t/x', { method: 'POST', headers: h })

  it('"a:b" in the trusted header is rejected → historical resolution', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveClientIp(req({ 'x-grubano-client-ip': 'a:b', 'x-forwarded-for': '198.18.71.1' }))).toBe('198.18.71.1')
  })

  it.each(['a:b', ':::', 'fe80::1%eth0', '[2001:db8::1]', '2001:db8::1/64', '198.18.71.2:443',
    '198.18.71.2, 203.0.113.9', 'unknown', '::1.2.3'])(
    'invalid value %j → fallback, never used as a key', (v) => {
      process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(resolveClientIp(req({ 'x-grubano-client-ip': v, 'x-forwarded-for': '198.18.71.3' }))).toBe('198.18.71.3')
    })

  it('valid IPv6 is accepted and lower-cased (one bucket per spelling case)', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '2001:DB8::A' }))).toBe('2001:db8::a')
  })

  it('absent / empty header → fallback (fail-open) and ONE warning per reason, value never logged', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveClientIp(req({ 'x-forwarded-for': '198.18.71.4' }))).toBe('198.18.71.4')
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '   ', 'x-forwarded-for': '198.18.71.5' }))).toBe('198.18.71.5')
    expect(resolveClientIp(req({}))).toBe('unknown')
    resolveClientIp(req({ 'x-grubano-client-ip': 'evil-secret-marker' }))
    resolveClientIp(req({ 'x-grubano-client-ip': 'evil-secret-marker-2' }))
    expect(warn).toHaveBeenCalledTimes(2) // 'absent' once + 'invalid' once
    for (const c of warn.mock.calls) expect(String(c[0])).not.toContain('evil-secret-marker')
  })

  it('bad header NAME → fallback with a single warning', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'bad name!'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 3; i++) expect(resolveClientIp(req({ 'x-forwarded-for': '198.18.71.6' }))).toBe('198.18.71.6')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('OFF (unset or blank): no warning at all, behaviour byte-identical', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '192.0.2.9', 'x-forwarded-for': '198.18.71.7' }))).toBe('198.18.71.7')
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = '   '
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '192.0.2.9', 'x-forwarded-for': '198.18.71.7' }))).toBe('198.18.71.7')
    expect(warn).not.toHaveBeenCalled()
  })

  it('enabled + header absent: rate limiting still applies (fallback keys), no lock-out', () => {
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = (ip: string) => ({ 'x-forwarded-for': ip })
    for (let i = 0; i < 2; i++) expect(rateLimitExceeded(h('198.18.71.8'), 'r33b_probe', { limitDefault: 2 })).toBe(false)
    expect(rateLimitExceeded(h('198.18.71.8'), 'r33b_probe', { limitDefault: 2 })).toBe(true)
    expect(rateLimitExceeded(h('198.18.71.9'), 'r33b_probe', { limitDefault: 2 })).toBe(false) // others unaffected
  })
})
