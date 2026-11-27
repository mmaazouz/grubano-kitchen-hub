import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── R38 — `?to=` of /api/ref/[code] and /api/chef-visit/[slug] must stay SAME-ORIGIN ─────────────────
//
// Both routes answer a 307 with a RELATIVE Location taken from `?to=`. The original guard only refused
// `//…`, `…://…` and `/api/…`. A browser resolves a Location the WHATWG way: `\` counts as `/` and TAB /
// LF / CR are stripped, so `/\evil.example` and `/<TAB>/evil.example` both become `//evil.example`, a
// protocol-relative URL to a third-party host. `/fr/../api/x` also lands on /api/ once dot-segments are
// removed. These cases are resolved here exactly as a browser does (`new URL(location, origin)`), so the
// test does not depend on the guard's own wording. Everything is mocked: no DB, no network, no cookie.

const { db } = vi.hoisted(() => ({
  db: {
    creator:        { findFirst: vi.fn() },
    affiliate:      { findFirst: vi.fn() },
    referralConfig: { findFirst: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))

const { rolesMock } = vi.hoisted(() => ({ rolesMock: vi.fn() }))
vi.mock('@/lib/creator-roles', () => ({ readCreatorRoles: rolesMock }))

const { enabledMock } = vi.hoisted(() => ({ enabledMock: vi.fn() }))
vi.mock('@/lib/affiliate-account', () => ({ isAffiliateEnabled: enabledMock }))

const { recordMock } = vi.hoisted(() => ({ recordMock: vi.fn() }))
vi.mock('@/lib/affiliate-clicks', () => ({ recordAffiliateClick: recordMock }))

import { NextRequest } from 'next/server'
import { GET as refGet } from '@/app/api/ref/[code]/route'
import { GET as chefGet } from '@/app/api/chef-visit/[slug]/route'

const ORIGIN = 'https://grubano.com'

const callRef = (code: string, to: string) =>
  refGet(new NextRequest(`${ORIGIN}/api/ref/${code}?to=${encodeURIComponent(to)}`), { params: { code } })
const callChef = (slug: string, to: string) =>
  chefGet(new NextRequest(`${ORIGIN}/api/chef-visit/${slug}?to=${encodeURIComponent(to)}`), { params: { slug } })

/** What the browser actually navigates to. */
function landing(res: Response): URL {
  const loc = res.headers.get('location')
  expect(loc, 'Location header').toBeTruthy()
  return new URL(loc as string, ORIGIN)
}

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.ATTRIBUTION_COOKIES_ENABLED
  enabledMock.mockReturnValue(false)
  recordMock.mockResolvedValue(true)
  db.creator.findFirst.mockResolvedValue({ id: 'cr1', referralCode: 'DEMO20', referralLinkSlug: 'demo20' })
  db.affiliate.findFirst.mockResolvedValue(null)
  db.referralConfig.findFirst.mockResolvedValue({ durationDays: 90 })
  rolesMock.mockResolvedValue({ isInfluencer: true })
})

const HOSTILE = [
  '/\\evil.example',            // backslash = slash for the browser → //evil.example
  '/\\/evil.example',
  '/\t/evil.example',           // TAB stripped by the URL parser → //evil.example
  '/\n/evil.example',           // LF stripped by the URL parser
  '/\r/evil.example',
  '/\\\\evil.example/fr/eat',
]
const API_BY_DOT_SEGMENT = ['/fr/../api/onboarding/unsubscribe', '/./api/auth/session', '/%2e%2e/api/x']
const LEGIT = ['/fr/eat/r/abc123', '/en/eat?cuisine=pizza', '/fr/eat/r/r1#menu']

const routes = [
  ['/api/ref/[code]', (to: string) => callRef('DEMO20', to)],
  ['/api/ref/[code] (unknown code)', (to: string) => callRef('NOPE', to)],
  ['/api/chef-visit/[slug]', (to: string) => callChef('demo20', to)],
] as const

describe.each(routes)('%s — ?to= stays on the Grubano origin', (_name, call) => {
  beforeEach(() => {
    if (_name.includes('unknown')) db.creator.findFirst.mockResolvedValue(null)
  })

  it.each(HOSTILE)('hostile to=%j never lands on another host', async (to) => {
    const res = await call(to)
    expect(res.status).toBe(307)
    const url = landing(res)
    expect(url.origin).toBe(ORIGIN)
    expect(url.pathname).toMatch(/^\/fr\/eat$/) // fallback
  })

  it.each(API_BY_DOT_SEGMENT)('dot-segment to=%j never lands on /api/', async (to) => {
    const url = landing(await call(to))
    expect(url.origin).toBe(ORIGIN)
    expect(url.pathname.startsWith('/api/')).toBe(false)
  })

  it.each(LEGIT)('legitimate to=%j is kept as is', async (to) => {
    const res = await call(to)
    expect(res.headers.get('location')).toBe(to)
    expect(landing(res).origin).toBe(ORIGIN)
  })
})
