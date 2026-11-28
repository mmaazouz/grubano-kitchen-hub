import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NextRequest } from 'next/server'

// R33 — bounded limiter, key normalisation, proxy topologies, forged headers,
// restart, memory cap, and the CONDITIONAL trusted-header hook (default OFF).
// Mocks only: no DB, SMTP, DNS or HTTP; every address is a documentation /
// benchmark range (192.0.2.0/24, 198.18.0.0/15, 2001:db8::/32).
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
import {
  createSlidingWindowLimiter, normalizeIpKey, partnerRegisterLimiter,
  PARTNER_REGISTER_MAX_KEYS,
} from '@/lib/partner-register-rate-limit'
import { resolveClientIp, rateLimitExceeded, __resetRateLimit } from '@/lib/rate-limit'

const BAD = { name: 'QA Test', email: 'not-an-email', consent: true, formStartedAt: 0 }
const GOOD = { name: 'QA Test', email: 'qa-r33@example.com', consent: true, formStartedAt: 0 }

function request(headers: Record<string, string>, body: Record<string, unknown> = BAD) {
  return POST(new Request('https://business.grubano.com/api/partners/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-host': 'business.grubano.com', ...headers },
    body: JSON.stringify(body),
  }) as unknown as NextRequest)
}
async function statuses(n: number, headersFor: (i: number) => Record<string, string>) {
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push((await request(headersFor(i))).status)
  return out
}

beforeEach(() => {
  vi.clearAllMocks()
  partnerRegisterLimiter.reset()
  __resetRateLimit()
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
  vi.useRealTimers()
  delete process.env.RATE_LIMIT_TRUSTED_IP_HEADER
  delete process.env.RATE_LIMIT_ENABLED
})

// ── Unit: the bounded sliding window ─────────────────────────────────────────
describe('createSlidingWindowLimiter', () => {
  const T = 1_800_000_000_000
  it('allows max hits per window, refuses the next, re-allows once the window slides', () => {
    const l = createSlidingWindowLimiter({ max: 5, windowMs: 1000, maxKeys: 10 })
    for (let i = 0; i < 5; i++) expect(l.hit('a', T + i)).toBe(false)
    expect(l.hit('a', T + 10)).toBe(true)
    expect(l.hit('a', T + 999)).toBe(true)
    expect(l.hit('a', T + 1000)).toBe(false) // first hit (T) has left the window
  })

  it('hard cap: distinct keys never exceed maxKeys, oldest-active evicted first', () => {
    const l = createSlidingWindowLimiter({ max: 5, windowMs: 1e9, maxKeys: 100 })
    for (let i = 0; i < 1000; i++) l.hit('k' + i, T + i)
    expect(l.size()).toBe(100)
    expect(l.__keys()[0]).toBe('k900')
    expect(l.__keys()[99]).toBe('k999')
  })

  it('a recorded hit refreshes recency; a refused hit does not', () => {
    const l = createSlidingWindowLimiter({ max: 1, windowMs: 1e9, maxKeys: 3 })
    l.hit('a', T); l.hit('b', T + 1); l.hit('c', T + 2)
    expect(l.hit('a', T + 3)).toBe(true) // refused: 'a' stays oldest
    expect(l.__keys()).toEqual(['a', 'b', 'c'])
    l.hit('d', T + 4)
    expect(l.__keys()).toEqual(['b', 'c', 'd'])
  })

  it('expired keys are swept from the front without waiting for the cap', () => {
    const l = createSlidingWindowLimiter({ max: 5, windowMs: 1000, maxKeys: 1000 })
    for (let i = 0; i < 50; i++) l.hit('k' + i, T + i)
    l.hit('fresh', T + 1049) // keys k0..k49 last hit ≤ T+49 → all expired
    expect(l.__keys()).toEqual(['fresh'])
  })

  it('per-key memory is bounded by max (refused hits store nothing new)', () => {
    const l = createSlidingWindowLimiter({ max: 5, windowMs: 1e9, maxKeys: 10 })
    for (let i = 0; i < 10_000; i++) l.hit('same', T + i)
    expect(l.size()).toBe(1)
  })

  it('clock going backwards neither throws nor breaks the cap', () => {
    const l = createSlidingWindowLimiter({ max: 5, windowMs: 1000, maxKeys: 20 })
    for (let i = 0; i < 100; i++) expect(() => l.hit('k' + i, T - i * 500)).not.toThrow()
    expect(l.size()).toBeLessThanOrEqual(20)
  })

  // R34 — the complexity check is a COUNT, not a stopwatch. The former assertion
  // (50 000 hits < 2000 ms) measured 1842 ms alone and 2313 ms beside a running
  // tsc: it judged the machine's load, not the algorithm. What made the original
  // code quadratic is that every hit walked the whole Map; so we count the Map
  // elements visited (iterators, for…of, spread, forEach) during the run. That
  // number does not depend on CPU load. The canaries below run the SAME counter
  // on the original 567d0414 limiter and on a plausible regression, and must fail
  // the bounds — the detector is proven not to be vacuous.
  // Not counted: V8's internal skipping of deleted slots when an iterator starts
  // at the front of a Map. It is bounded by the table capacity (≤ ~2× maxKeys),
  // so linear in hits; measured ≈ 34 µs/hit saturated at maxKeys = 10 000 (R34).
  it('stays linear: Map elements visited grow linearly with hits, at the production cap', () => {
    const run = (n: number, maxKeys: number) => {
      const l = createSlidingWindowLimiter({ max: 5, windowMs: 3_600_000, maxKeys })
      const visits = countMapVisits(() => { for (let i = 0; i < n; i++) l.hit(benchKey(i), T + i) })
      return { visits, size: l.size() }
    }
    const t0 = performance.now()
    const a = run(25_000, PARTNER_REGISTER_MAX_KEYS)
    const elapsed = performance.now() - t0
    expect(a.size).toBe(PARTNER_REGISTER_MAX_KEYS)
    expect(a.visits).toBeLessThanOrEqual(LINEAR_VISITS_PER_HIT * 25_000)
    // Growth with n, saturated regime on both sides (n ≥ 2 × cap).
    const small = run(4_000, 2_000), big = run(8_000, 2_000)
    expect(big.visits / 8_000 / (small.visits / 4_000)).toBeLessThanOrEqual(MAX_PER_HIT_GROWTH)
    // Backstop only, ~60× the expected time: catches a pathology outside Map
    // iteration without judging an ordinary loaded machine.
    expect(elapsed).toBeLessThan(15_000)
  }, 60_000)

  it('canary: the original 567d0414 limiter (full forEach prune) fails the same bounds', () => {
    const run = (n: number) => {
      const legacy = legacyLimiter()
      return countMapVisits(() => { for (let i = 0; i < n; i++) legacy(benchKey(i), T + i) }) / n
    }
    const perHitSmall = run(2_500), perHitBig = run(5_000)
    expect(perHitBig).toBeGreaterThan(LINEAR_VISITS_PER_HIT)
    expect(perHitBig / perHitSmall).toBeGreaterThan(MAX_PER_HIT_GROWTH)
  }, 60_000)

  it('canary: a sweep that scans the whole Map on every hit fails the linear bound', () => {
    const l = fullScanLimiter({ max: 5, windowMs: 3_600_000, maxKeys: 1_000 })
    const n = 5_000
    const visits = countMapVisits(() => { for (let i = 0; i < n; i++) l(benchKey(i), T + i) })
    expect(visits).toBeGreaterThan(LINEAR_VISITS_PER_HIT * n)
  }, 60_000)
})

// ── R34 helpers: deterministic work counter + reference (bad) limiters ───────
const LINEAR_VISITS_PER_HIT = 3 // current code: ≈ 1.6 (one front peek + one eviction)
const MAX_PER_HIT_GROWTH = 1.5  // per-hit work when n doubles: linear ≈ 1, quadratic ≈ 2+

function benchKey(i: number): string {
  return '198.18.' + (i >> 8) + '.' + (i & 255) + '#' + i
}

/** Counts Map elements visited while `fn` runs (synchronous). Restores Map.prototype. */
function countMapVisits(fn: () => void): number {
  type AnyFn = (...args: unknown[]) => unknown
  const P = Map.prototype as unknown as Record<string | symbol, AnyFn>
  const names: (string | symbol)[] = ['entries', 'keys', 'values', Symbol.iterator]
  const saved = new Map<string | symbol, AnyFn>(names.map((n) => [n, P[n]]))
  const savedForEach = P.forEach
  let visits = 0
  try {
    for (const n of names) {
      const orig = saved.get(n) as AnyFn
      P[n] = function (this: unknown) {
        const it = orig.call(this) as Iterator<unknown>
        const wrapped = {
          next() { const r = it.next(); if (!r.done) visits++; return r },
          [Symbol.iterator]() { return wrapped },
        }
        return wrapped
      }
    }
    P.forEach = function (this: unknown, cb: unknown, thisArg?: unknown) {
      const f = cb as AnyFn
      return savedForEach.call(this, (v: unknown, k: unknown, m: unknown) => { visits++; return f.call(thisArg, v, k, m) })
    }
    fn()
  } finally {
    for (const n of names) P[n] = saved.get(n) as AnyFn
    P.forEach = savedForEach
  }
  return visits
}

/** Verbatim logic of the route-local limiter at 567d0414 (clock injected). */
function legacyLimiter() {
  const RATE_WINDOW_MS = 60 * 60 * 1000
  const RATE_MAX = 5
  const ipHits = new Map<string, number[]>()
  return (ip: string, now: number): boolean => {
    if (ipHits.size > 2000) {
      ipHits.forEach((v, k) => {
        const fresh = v.filter((t) => now - t < RATE_WINDOW_MS)
        if (fresh.length === 0) ipHits.delete(k)
        else ipHits.set(k, fresh)
      })
    }
    const hits = (ipHits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
    if (hits.length >= RATE_MAX) { ipHits.set(ip, hits); return true }
    hits.push(now)
    ipHits.set(ip, hits)
    return false
  }
}

/** A plausible regression: bounded, but the expiry sweep walks every key each hit. */
function fullScanLimiter(opts: { max: number; windowMs: number; maxKeys: number }) {
  const map = new Map<string, number[]>()
  return (key: string, now: number): boolean => {
    map.forEach((v, k) => { if (now - v[v.length - 1] >= opts.windowMs) map.delete(k) })
    const hits = (map.get(key) ?? []).filter((t) => now - t < opts.windowMs)
    if (hits.length >= opts.max) { map.set(key, hits); return true }
    hits.push(now)
    map.delete(key)
    map.set(key, hits)
    while (map.size > opts.maxKeys) map.delete(map.keys().next().value as string)
    return false
  }
}

// ── Unit: key normalisation (trust strategy NOT changed — resolver untouched) ─
describe('normalizeIpKey', () => {
  it.each([
    ['198.18.32.1', '198.18.32.1'],
    ['  198.18.32.1  ', '198.18.32.1'],
    ['198.18.32.1:51234', '198.18.32.1'],
    ['::ffff:198.18.32.1', '198.18.32.1'],
    ['::FFFF:C612:2001', '198.18.32.1'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', 'v6/64:2001:db8:1:2'],
    ['2001:DB8:1:2::1', 'v6/64:2001:db8:1:2'],
    ['[2001:db8:1:2::ffff]:443', 'v6/64:2001:db8:1:2'],
    ['fe80::1%eth0', 'v6/64:fe80:0:0:0'],
    ['2001:db8::', 'v6/64:2001:db8:0:0'],
    ['', 'unknown'],
    ['unknown', 'unknown'],
  ])('%s → %s', (raw, key) => expect(normalizeIpKey(raw)).toBe(key))

  it('a non-IP value is kept distinct but truncated (bounded memory)', () => {
    const k = normalizeIpKey('x'.repeat(8000))
    expect(k.startsWith('raw:')).toBe(true)
    expect(k.length).toBeLessThanOrEqual(68)
    expect(normalizeIpKey('not-an-ip')).toBe('raw:not-an-ip')
  })
})

// ── Route: proxy topologies and forged headers ───────────────────────────────
describe('route quota under proxy topologies (resolver = last XFF hop, unchanged)', () => {
  it('APPEND proxy: forged leading hops rotate, real last hop stable → 6th is 429', async () => {
    const s = await statuses(6, (i) => ({ 'x-forwarded-for': `203.0.113.${i}, 198.18.50.1` }))
    expect(s).toEqual([400, 400, 400, 400, 400, 429])
  })

  it('OVERWRITE proxy: single proxy-set value → same quota', async () => {
    const s = await statuses(6, () => ({ 'x-forwarded-for': '198.18.50.2' }))
    expect(s.at(-1)).toBe(429)
  })

  it('forged X-Real-IP is ignored while X-Forwarded-For is present', async () => {
    const s = await statuses(6, (i) => ({ 'x-forwarded-for': '198.18.50.3', 'x-real-ip': `203.0.113.${i}` }))
    expect(s.at(-1)).toBe(429)
  })

  it('IPv6 rotation inside one /64 no longer mints fresh quotas', async () => {
    const s = await statuses(6, (i) => ({ 'x-forwarded-for': `2001:db8:50:1::${(i + 1).toString(16)}` }))
    expect(s).toEqual([400, 400, 400, 400, 400, 429])
  })

  it('port and IPv4-mapped spellings of one address share a bucket', async () => {
    const forms = ['198.18.50.4', '198.18.50.4:1111', '::ffff:198.18.50.4', '198.18.50.4:2222', '::ffff:c612:3204', '198.18.50.4']
    const s = await statuses(6, (i) => ({ 'x-forwarded-for': forms[i] }))
    expect(s.at(-1)).toBe(429)
  })

  it('DOCUMENTED RESIDUAL (V-5): a client that controls the LAST hop still gets a fresh bucket', async () => {
    // The front end does not rewrite XFF (measured). Nothing in this change
    // claims otherwise; the conditional hook below is the path to close it.
    const s = await statuses(7, (i) => ({ 'x-forwarded-for': `198.18.51.${i}` }))
    expect(s.every((x) => x === 400)).toBe(true)
    expect(db.operator.create).not.toHaveBeenCalled()
  })

  it('a quota refusal is decided before any account / mail work', async () => {
    await statuses(5, () => ({ 'x-forwarded-for': '198.18.50.5' }))
    const res = await request({ 'x-forwarded-for': '198.18.50.5' }, GOOD)
    expect(res.status).toBe(429)
    expect(db.operator.findUnique).not.toHaveBeenCalled()
    expect(mail.sendMail).not.toHaveBeenCalled()
  })

  it('legitimate signup from a fresh client still completes (account + consent + one mail)', async () => {
    const res = await request({ 'x-forwarded-for': '198.18.50.6' }, GOOD)
    expect(res.status).toBe(200)
    expect(db.operator.create).toHaveBeenCalledTimes(1)
    expect(db.operator.create.mock.calls[0][0].data.consentAt).toBeInstanceOf(Date)
    expect(mail.sendMail).toHaveBeenCalledTimes(1)
  })
})

describe('route memory bound', () => {
  it('a flood of distinct forged values cannot grow the tracked set past the cap', async () => {
    for (let i = 0; i < PARTNER_REGISTER_MAX_KEYS + 500; i++) partnerRegisterLimiter.hit('raw:flood-' + i)
    expect((await request({ 'x-forwarded-for': '198.18.52.1' })).status).toBe(400)
    expect(partnerRegisterLimiter.size()).toBe(PARTNER_REGISTER_MAX_KEYS)
  })

  it('oversized forged header values are stored truncated, never verbatim', async () => {
    await request({ 'x-forwarded-for': 'z'.repeat(6000) })
    expect(partnerRegisterLimiter.__keys().every((k) => k.length <= 68)).toBe(true)
  })
})

describe('restart (module reload) — documented per-process limitation', () => {
  it('a fresh process starts with an empty quota; the policy is unchanged after reload', async () => {
    await statuses(5, () => ({ 'x-forwarded-for': '198.18.53.1' }))
    expect((await request({ 'x-forwarded-for': '198.18.53.1' })).status).toBe(429)

    vi.resetModules() // simulates a Passenger restart / another worker process
    const fresh = await import('@/app/api/partners/register/route')
    const call = () => fresh.POST(new Request('https://business.grubano.com/api/partners/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-host': 'business.grubano.com', 'x-forwarded-for': '198.18.53.1' },
      body: JSON.stringify(BAD),
    }) as unknown as NextRequest)
    const after: number[] = []
    for (let i = 0; i < 6; i++) after.push((await call()).status)
    expect(after).toEqual([400, 400, 400, 400, 400, 429])
  })
})

// ── Conditional trusted header — DEFAULT OFF ─────────────────────────────────
describe('RATE_LIMIT_TRUSTED_IP_HEADER (conditional, not activated anywhere)', () => {
  const req = (h: Record<string, string>) => new Request('http://t/x', { method: 'POST', headers: h })

  it('unset: a forged custom header is ignored — historical resolution byte-identical', () => {
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '192.0.2.9', 'x-forwarded-for': '203.0.113.1, 198.18.60.1' })))
      .toBe('198.18.60.1')
    expect(resolveClientIp(req({ 'x-real-ip': '198.18.60.2' }))).toBe('198.18.60.2')
    expect(resolveClientIp(req({}))).toBe('unknown')
  })

  it('set: a valid single IP in the named header wins over forwarding headers', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'X-Grubano-Client-IP'
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '198.18.60.3', 'x-forwarded-for': '203.0.113.7' }))).toBe('198.18.60.3')
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '2001:db8::5' }))).toBe('2001:db8::5')
  })

  it('set but header missing / malformed / a list: falls back to the historical resolution', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
    expect(resolveClientIp(req({ 'x-forwarded-for': '198.18.60.4' }))).toBe('198.18.60.4')
    expect(resolveClientIp(req({ 'x-grubano-client-ip': 'evil', 'x-forwarded-for': '198.18.60.5' }))).toBe('198.18.60.5')
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '1.2.3.4, 5.6.7.8', 'x-forwarded-for': '198.18.60.6' }))).toBe('198.18.60.6')
    expect(resolveClientIp(req({ 'x-grubano-client-ip': '999.1.1.1', 'x-forwarded-for': '198.18.60.7' }))).toBe('198.18.60.7')
  })

  it('an invalid header NAME in the env is ignored (no surprise lookups)', () => {
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'bad name!'
    expect(resolveClientIp(req({ 'x-forwarded-for': '198.18.60.8' }))).toBe('198.18.60.8')
  })

  it('NextAuth plain-record path honours the same rule', () => {
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.RATE_LIMIT_TRUSTED_IP_HEADER = 'x-grubano-client-ip'
    const h = (xff: string) => ({ 'x-grubano-client-ip': '198.18.60.9', 'x-forwarded-for': xff })
    for (let i = 0; i < 3; i++) expect(rateLimitExceeded(h('203.0.113.' + i), 'r33_probe', { limitDefault: 3 })).toBe(false)
    expect(rateLimitExceeded(h('203.0.113.99'), 'r33_probe', { limitDefault: 3 })).toBe(true)
  })
})
