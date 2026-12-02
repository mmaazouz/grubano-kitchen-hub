import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// R123 — regression lock: GET /api/admin/claims/census is the only /api/admin/** route that does not go
// through checkAdmin/resolveAdmin; it is gated by INTERNAL_CRON_TOKEN alone (lib/safe-compare
// .isInternalCronRequest). Locked: unset/empty token never authorises (even an empty header), a wrong or
// padded token is refused, and an ADMIN SESSION is not a substitute (no session path at all). No DB query
// runs before the gate.

const { countMock } = vi.hoisted(() => ({ countMock: vi.fn() }))
vi.mock('@/lib/prisma', () => ({ prisma: { claim: { count: countMock, groupBy: vi.fn() } } }))

import { GET } from '@/app/api/admin/claims/census/route'

const TOKEN = 'r123-fictional-internal-token-abcdef'
const call = (token?: string) =>
  GET(new NextRequest('http://localhost/api/admin/claims/census', {
    headers: token === undefined ? {} : { 'x-internal-token': token },
  }))

const saved = process.env.INTERNAL_CRON_TOKEN
beforeEach(() => { vi.clearAllMocks(); countMock.mockRejectedValue(new Error('should not be reached in refusals')) })
afterEach(() => {
  if (saved === undefined) delete process.env.INTERNAL_CRON_TOKEN
  else process.env.INTERNAL_CRON_TOKEN = saved
})

describe('GET /api/admin/claims/census — internal token only', () => {
  it('token unset or blank → 401 for every header, no query', async () => {
    delete process.env.INTERNAL_CRON_TOKEN
    for (const h of [undefined, '', 'undefined']) expect((await call(h)).status).toBe(401)
    process.env.INTERNAL_CRON_TOKEN = '   '
    for (const h of [undefined, '', '   ']) expect((await call(h)).status).toBe(401)
    expect(countMock).not.toHaveBeenCalled()
  })

  it('wrong, truncated or padded token → 401, no query', async () => {
    process.env.INTERNAL_CRON_TOKEN = TOKEN
    for (const h of [undefined, 'nope', TOKEN.slice(0, -1), `${TOKEN}x`, `Bearer ${TOKEN}`]) {
      expect((await call(h)).status).toBe(401)
    }
    expect(countMock).not.toHaveBeenCalled()
  })
})
