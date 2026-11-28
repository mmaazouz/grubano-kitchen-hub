import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NextRequest } from 'next/server'

// R33 — host / scheme used to BUILD the verification link. No real DB, SMTP,
// DNS or HTTP: everything below is a mock and every address is fictitious.
// Proven context (Mission 5, V-5): the o2switch front end does NOT rewrite the
// forwarding headers, so X-Forwarded-Host / X-Forwarded-Proto reach the app as
// the client sent them. A value that passes the host gate must therefore never
// be able to point the e-mailed link at another domain.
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

const GOOD = { name: 'QA Test', email: 'qa-r33@example.com', consent: true, formStartedAt: 0 }
let n = 0
function request(headers: Record<string, string>, body: Record<string, unknown> = GOOD) {
  n += 1 // a fresh fictitious client per call: these cases are not about the quota
  return POST(new Request('https://business.grubano.com/api/partners/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': `198.18.40.${n}`, ...headers },
    body: JSON.stringify(body),
  }) as unknown as NextRequest)
}
const sentLink = () => {
  const html = mail.sendMail.mock.calls[0][0].html as string
  return /href="([^"]+)"/.exec(html)![1]
}

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.PARTNER_APP_URL
  delete process.env.PARTNER_REGISTER_ALLOW_HOST
  process.env.SMTP_PASS = 'fake-test-only'
  db.operator.findUnique.mockResolvedValue(null)
  db.operator.create.mockResolvedValue({ id: 'fake-operator' })
  db.operator.update.mockResolvedValue({})
  db.emailLog.create.mockResolvedValue({})
  mail.sendMail.mockResolvedValue({})
  alert.mockResolvedValue(undefined)
})
afterEach(() => {
  delete process.env.PARTNER_REGISTER_ALLOW_HOST
})

describe('R33 / verification link cannot be pointed at a foreign host', () => {
  it('legitimate partner host: link, account fields and RGPD consent are unchanged', async () => {
    const res = await request({ 'x-forwarded-host': 'business.grubano.com', 'x-forwarded-proto': 'https' })
    expect(res.status).toBe(200)
    expect(sentLink()).toBe('https://business.grubano.com/api/partners/verify-email?token=fake')
    const data = db.operator.create.mock.calls[0][0].data
    expect(data).toMatchObject({ role: 'restaurant', status: 'pending', password: null, email: 'qa-r33@example.com' })
    expect(data.consentAt).toBeInstanceOf(Date)
  })

  it('userinfo trick "business.grubano.com:@evil.example" is refused (404, no account, no mail)', async () => {
    const res = await request({ 'x-forwarded-host': 'business.grubano.com:@evil.example' })
    expect(res.status).toBe(404)
    expect(db.operator.create).not.toHaveBeenCalled()
    expect(mail.sendMail).not.toHaveBeenCalled()
  })

  it.each([
    'business.grubano.com:443@evil.example',
    'business.grubano.com:/evil.example',
    'business.grubano.com:#@evil.example',
    'business.grubano.com:80/x',
    'business.grubano.com:99999',
  ])('malformed authority %s never reaches the mailer', async (xfh) => {
    const res = await request({ 'x-forwarded-host': xfh })
    expect(res.status).toBe(404)
    expect(mail.sendMail).not.toHaveBeenCalled()
  })

  it('a forged non-http(s) scheme cannot change the link scheme', async () => {
    const res = await request({ 'x-forwarded-host': 'business.grubano.com', 'x-forwarded-proto': 'javascript' })
    expect(res.status).toBe(200)
    expect(sentLink().startsWith('https://business.grubano.com/')).toBe(true)
  })

  it('a valid explicit port is still accepted and kept (dev / staging parity)', async () => {
    const res = await request({ 'x-forwarded-host': 'business.grubano.com:443' })
    expect(res.status).toBe(200)
    expect(sentLink()).toBe('https://business.grubano.com:443/api/partners/verify-email?token=fake')
  })

  it('PARTNER_APP_URL still takes precedence over any request header', async () => {
    process.env.PARTNER_APP_URL = 'https://business.grubano.com/'
    const res = await request({ 'x-forwarded-host': 'business.grubano.com:443', 'x-forwarded-proto': 'http' })
    expect(res.status).toBe(200)
    expect(sentLink()).toBe('https://business.grubano.com/api/partners/verify-email?token=fake')
  })

  it('a wildcard allow-list (staging) still cannot smuggle a foreign host through userinfo', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = '*'
    const res = await request({ 'x-forwarded-host': 'staging.example:@evil.example' })
    expect(res.status).toBe(404)
    expect(mail.sendMail).not.toHaveBeenCalled()
  })

  it('allow-listed dev host with port keeps working', async () => {
    process.env.PARTNER_REGISTER_ALLOW_HOST = 'localhost'
    const res = await request({ host: 'localhost:3000', 'x-forwarded-proto': 'http' })
    expect(res.status).toBe(200)
    expect(sentLink()).toBe('http://localhost:3000/api/partners/verify-email?token=fake')
  })
})
