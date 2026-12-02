import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// R123 — regression lock: POST /api/loyalty/holds/sweep (R102, new route) is a CRON_SECRET bearer route.
// Until now it was only exercised by the opt-in MariaDB suite (skipped without R102_MARIADB_URL), so no
// test in the default run proved the gate. Locked here with mocks only (no DB):
//   • secret unset / empty      → 401, nothing swept (fail-closed, an empty secret never authorises)
//   • no header / wrong bearer  → 401, nothing swept
//   • the bare secret, a truncated secret, a lower-case scheme or a double space → 401 (exact, constant-time compare)
//     (a TRAILING space is not tested: the Fetch Headers class strips it before the route sees the value)
//   • the exact « Bearer <secret> » → the sweep runs

const { sweepMock, reportMock } = vi.hoisted(() => ({
  sweepMock:  vi.fn(),
  reportMock: vi.fn(),
}))

vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/loyalty-hold', () => ({ SWEEP_MAX_SCAN: 200, sweepStaleHolds: sweepMock }))
vi.mock('@/lib/loyalty-reconcile-report', () => ({ buildLoyaltyReconcileReport: reportMock }))

import { POST } from '@/app/api/loyalty/holds/sweep/route'

const SECRET = 'r123-fictional-cron-secret-0123456789'
const call = (authorization?: string) =>
  POST(new Request('http://localhost/api/loyalty/holds/sweep', {
    method: 'POST',
    headers: authorization === undefined ? {} : { authorization },
  }))

const saved = process.env.CRON_SECRET

beforeEach(() => {
  vi.clearAllMocks()
  sweepMock.mockResolvedValue({ released: 0, expired: 0, scanned: 0, nextCursor: null })
  reportMock.mockResolvedValue({ paidWithLiveHold: { count: 0 }, uncoveredDiscounts: { count: 0 } })
  process.env.CRON_SECRET = SECRET
})
afterEach(() => {
  if (saved === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = saved
})

describe('POST /api/loyalty/holds/sweep — CRON_SECRET gate', () => {
  it('secret unset or empty → 401 even for « Bearer » / « Bearer undefined », nothing swept', async () => {
    delete process.env.CRON_SECRET
    for (const h of [undefined, 'Bearer ', 'Bearer', 'Bearer undefined']) {
      expect((await call(h)).status).toBe(401)
    }
    process.env.CRON_SECRET = ''
    expect((await call('Bearer ')).status).toBe(401)
    expect(sweepMock).not.toHaveBeenCalled()
  })

  it('missing header, wrong secret, bare secret, prefix and padded variants → 401, nothing swept', async () => {
    for (const h of [undefined, 'Bearer wrong', SECRET, `Bearer ${SECRET.slice(0, -1)}`, `bearer ${SECRET}`, `Bearer  ${SECRET}`]) {
      const res = await call(h)
      expect(res.status).toBe(401)
    }
    expect(sweepMock).not.toHaveBeenCalled()
    expect(reportMock).not.toHaveBeenCalled()
  })

  it('the exact « Bearer <secret> » runs the global sweep and returns counts only', async () => {
    const res = await call(`Bearer ${SECRET}`)
    expect(res.status).toBe(200)
    expect(sweepMock).toHaveBeenCalledTimes(1)
    expect(sweepMock.mock.calls[0][1]).toEqual({ all: true })
    const body = await res.json()
    expect(body).toMatchObject({ ok: true, released: 0, expired: 0, scanned: 0, done: true })
  })
})
