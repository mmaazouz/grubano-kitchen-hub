import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { encode } from 'next-auth/jwt'

// ── MISSION 5 · AGENT 1 — THE MIDDLEWARE TRUSTS ONLY A JWE SEALED WITH THE SERVER SECRET ─────────────
//
// tests/middleware.test.ts drives the role matrix with `getToken` MOCKED. This suite leaves next-auth's
// REAL `getToken` in place (next-auth 4.24.14, JWE A256GCM over an HKDF-derived key) and feeds the real
// middleware with cookies and headers an attacker can actually send:
//   • a session cookie sealed with ANOTHER secret, a cookie whose ciphertext was altered, a plaintext
//     JSON "token" claiming role=admin, an EXPIRED session → all refused: redirect to /login, no 500;
//   • the role carried by a genuine cookie is enforced (consumer on /admin or /dashboard → sent home);
//   • `Authorization: Bearer <jwe>` is an alternate carrier of the SAME sealed token — it cannot carry
//     a forged one either;
//   • the one known soft spot of 4.24.14 is PINNED: a Bearer value that is not valid percent-encoding
//     makes `getToken` throw `URIError` (decodeURIComponent runs outside its try/catch), i.e. a 500 for
//     THAT request only — no bypass, no other request affected. The pin flips when next-auth ≥ 4.24.15
//     lands, which is the signal to delete it.
// Only next-intl's handler is replaced (a marker response), exactly as tests/middleware.test.ts does.

vi.mock('next-intl/middleware', () => ({
  default: () => () => new Response(null, { status: 200, headers: { 'x-mw': 'intl-pass' } }),
}))

import { middleware, config } from '@/middleware'

const ORIGIN = 'https://app.grubano.test'
const SECRET = 'm5-audit-secret-0123456789abcdef0123456789abcdef'
const OTHER_SECRET = 'another-secret-that-is-not-the-server-one-ffffffff'
const COOKIE = '__Secure-next-auth.session-token' // NEXTAUTH_URL is https → secure cookie name

const CONSUMER = { sub: 'user-consumer-1', role: 'consumer', roles: ['consumer'], email: 'c@example.invalid', name: 'C' }
const ADMIN    = { sub: 'user-admin-1',    role: 'admin',    roles: ['admin'],    email: 'a@example.invalid', name: 'A' }

const withCookie = (path: string, jwe: string) =>
  new NextRequest(`${ORIGIN}${path}`, { headers: { cookie: `${COOKIE}=${jwe}` } })
const withBearer = (path: string, value: string) =>
  new NextRequest(`${ORIGIN}${path}`, { headers: { authorization: `Bearer ${value}` } })

const passed = (res: Response) => res.status === 200 && res.headers.get('x-mw') === 'intl-pass'
const redirectedTo = (res: Response) => {
  const loc = res.headers.get('location')
  return loc ? new URL(loc).pathname : null
}

let consumerJwe = ''
let adminJwe = ''

beforeAll(async () => {
  process.env.NEXTAUTH_SECRET = SECRET
  process.env.NEXTAUTH_URL = ORIGIN
  consumerJwe = await encode({ token: CONSUMER, secret: SECRET })
  adminJwe    = await encode({ token: ADMIN,    secret: SECRET })
})

describe('genuine cookies — the role inside the sealed token is what the middleware enforces', () => {
  it('consumer on /fr/account → through', async () => {
    expect(passed(await middleware(withCookie('/fr/account', consumerJwe)))).toBe(true)
  })
  it('consumer on /fr/dashboard → sent to the public consumer app, never to the operator screen', async () => {
    const res = await middleware(withCookie('/fr/dashboard', consumerJwe))
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).toBe('/fr/eat')
  })
  it('consumer on /fr/admin → sent to the home of its own role (not /admin, not /login)', async () => {
    const res = await middleware(withCookie('/fr/admin', consumerJwe))
    expect(res.status).toBe(307)
    const to = redirectedTo(res)
    expect(to).not.toMatch(/\/admin/)
    expect(to).not.toMatch(/\/login/)
  })
  it('admin on /fr/admin → through', async () => {
    expect(passed(await middleware(withCookie('/fr/admin', adminJwe)))).toBe(true)
  })
})

describe('forged or damaged cookies — refused with a redirect to /login, never a 500, never a pass', () => {
  it('a session sealed with ANOTHER secret (attacker-minted admin) → /login', async () => {
    const forged = await encode({ token: ADMIN, secret: OTHER_SECRET })
    const res = await middleware(withCookie('/fr/admin', forged))
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).toBe('/fr/login')
  })
  it('a genuine admin cookie whose authentication tag was altered by one character → /login', async () => {
    // Alter the FIRST character of the GCM tag (last segment), where all 6 bits are significant. The
    // LAST character only carries 2 bits of the 128-bit tag (the rest is base64url padding): swapping it
    // re-encodes the same bytes 1 time in 4, which left the token valid and made this case flaky.
    const tagStart = adminJwe.lastIndexOf('.') + 1
    const c = adminJwe[tagStart]
    const altered = adminJwe.slice(0, tagStart) + (c === 'A' ? 'B' : 'A') + adminJwe.slice(tagStart + 1)
    const res = await middleware(withCookie('/fr/admin', altered))
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).toBe('/fr/login')
  })
  it('a plaintext JSON "token" claiming role=admin (base64url) → /login', async () => {
    const plaintext = Buffer.from(JSON.stringify(ADMIN)).toString('base64url')
    const res = await middleware(withCookie('/fr/admin', plaintext))
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).toBe('/fr/login')
  })
  it('an EXPIRED genuine session (exp one hour in the past, beyond the 15 s tolerance) → /login', async () => {
    const expired = await encode({ token: CONSUMER, secret: SECRET, maxAge: -3600 })
    const res = await middleware(withCookie('/fr/account', expired))
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).toBe('/fr/login')
  })
  it('no cookie at all on a protected page → /login', async () => {
    const res = await middleware(new NextRequest(`${ORIGIN}/fr/account`))
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).toBe('/fr/login')
  })
})

describe('Authorization: Bearer — an alternate carrier of the SAME sealed token, nothing more', () => {
  it('a genuine JWE in the Bearer header (no cookie) is accepted like the cookie', async () => {
    expect(passed(await middleware(withBearer('/fr/account', consumerJwe)))).toBe(true)
  })
  it('a Bearer sealed with another secret → /login', async () => {
    const forged = await encode({ token: ADMIN, secret: OTHER_SECRET })
    const res = await middleware(withBearer('/fr/admin', forged))
    expect(redirectedTo(res)).toBe('/fr/login')
  })
  it('an opaque Bearer string → /login', async () => {
    const res = await middleware(withBearer('/fr/account', 'not-a-token'))
    expect(redirectedTo(res)).toBe('/fr/login')
  })
  it('the cookie wins over the header when both are present (the header is read only when no cookie)', async () => {
    const forged = await encode({ token: ADMIN, secret: OTHER_SECRET })
    const req = new NextRequest(`${ORIGIN}/fr/admin`, {
      headers: { cookie: `${COOKIE}=${consumerJwe}`, authorization: `Bearer ${forged}` },
    })
    const res = await middleware(req)
    // the consumer cookie is the identity: /admin is refused for it, and it is NOT /login (the forged
    // header did not demote the request to anonymous either)
    expect(res.status).toBe(307)
    expect(redirectedTo(res)).not.toMatch(/\/admin|\/login/)
  })
  it('PIN (next-auth 4.24.14) — a Bearer value that is not valid percent-encoding makes getToken throw URIError (500 for that request, no bypass)', async () => {
    // decodeURIComponent("%E0%A4%A") runs before the try/catch in next-auth/jwt getToken.
    await expect(middleware(withBearer('/fr/account', '%E0%A4%A'))).rejects.toBeInstanceOf(URIError)
  })
})

describe('matcher — /api is outside the middleware; every API route carries its own getToken/session check', () => {
  it('config.matcher excludes api, _next, _vercel and files', () => {
    expect(config.matcher).toHaveLength(1)
    expect(config.matcher[0]).toContain('(?!api|_next|_vercel|.*\\..*)')
  })
})
