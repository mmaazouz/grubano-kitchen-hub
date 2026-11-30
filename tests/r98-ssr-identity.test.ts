// R98 — server components must key DB lookups on the account's CURRENT identity
// (Operator re-read by session.user.id), never on the JWT e-mail frozen at sign-in.
// Session: operator opA signed in as old@x.fr; opA's CURRENT DB e-mail is new-a@x.fr and
// old@x.fr now belongs to ANOTHER account (opB).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => {
  const calls: Array<{ model: string; method: string; args: unknown[] }> = []
  const opA = { id: 'opA', email: 'new-a@x.fr', role: 'restaurant', status: 'active', operatorRoles: [] as Array<{ role: string }> }
  const opB = { id: 'opB', email: 'old@x.fr', role: 'restaurant', status: 'active', operatorRoles: [] as Array<{ role: string }> }
  const state = { role: 'restaurant' }
  const reply = (model: string, method: string, args: unknown[]) => {
    const a = (args[0] ?? {}) as { where?: { id?: string; email?: string } }
    if (model === 'operator' && (method === 'findUnique' || method === 'findFirst')) {
      if (a.where?.id === 'opA') return { ...opA, role: state.role, operatorRoles: [{ role: state.role }] }
      if (a.where?.email === 'old@x.fr') return { ...opB, restaurants: [], brands: [] }
      return null
    }
    if (method === 'findMany') return []
    if (method === 'count') return 0
    if (method === 'aggregate' || method === 'groupBy') return method === 'groupBy' ? [] : { _sum: {}, _count: 0 }
    return null
  }
  const prisma = new Proxy({}, {
    get: (_t, model: string) => new Proxy({}, {
      get: (_t2, method: string) => (...args: unknown[]) => {
        calls.push({ model, method, args })
        return Promise.resolve(reply(model, method, args))
      },
    }),
  })
  return { calls, prisma, state }
})

vi.mock('@/lib/prisma', () => ({ prisma: h.prisma }))
vi.mock('next-auth', () => ({
  getServerSession: vi.fn(async () => ({ user: { id: 'opA', email: 'old@x.fr', role: 'restaurant' } })),
}))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error('REDIRECT:' + u) },
  notFound: () => { throw new Error('NOT_FOUND') },
}))
vi.mock('next/headers', () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers() }))
vi.mock('next-intl/server', () => ({
  getTranslations: async () => Object.assign((k: string) => k, { raw: (k: string) => k }),
  setRequestLocale: () => undefined,
  unstable_setRequestLocale: () => undefined,
  getLocale: async () => 'fr',
  getRequestConfig: (f: unknown) => f,
}))
vi.mock('@/navigation', () => ({ Link: () => null, redirect: () => undefined, usePathname: () => '/', useRouter: () => ({}) }))

const params = { locale: 'fr' }
const seen = () => JSON.stringify(h.calls.map((c) => [c.model, c.method, c.args]))
const profileLookup = (model: string) => h.calls.filter((c) => c.model === model && c.method === 'findUnique')

async function run(fn: () => Promise<unknown>) {
  try { await fn() } catch { /* redirects / render errors are irrelevant: we inspect DB calls */ }
}

beforeEach(() => { h.calls.length = 0; h.state.role = 'restaurant' })

vi.setConfig({ testTimeout: 30000 })
describe('R98 SSR identity — no DB lookup keyed on the stale JWT e-mail', () => {
  it('supplier/dashboard', async () => {
    const mod = await import('@/app/[locale]/supplier/dashboard/page')
    await run(() => mod.default({ params }))
    expect(seen()).not.toContain('old@x.fr')
    expect(profileLookup('supplierProfile')[0]?.args[0]).toMatchObject({ where: { email: 'new-a@x.fr' } })
  })
  it('supplier/facturation', async () => {
    const mod = await import('@/app/[locale]/supplier/facturation/page')
    await run(() => mod.default({ params }))
    expect(seen()).not.toContain('old@x.fr')
    expect(profileLookup('supplierProfile')[0]?.args[0]).toMatchObject({ where: { email: 'new-a@x.fr' } })
  })
  it('logistics/dashboard/page', async () => {
    const mod = await import('@/app/[locale]/logistics/dashboard/page')
    await run(() => mod.default({ params }))
    expect(seen()).not.toContain('old@x.fr')
    expect(profileLookup('logisticsProfile')[0]?.args[0]).toMatchObject({ where: { email: 'new-a@x.fr' } })
  })
  it('prestataire/dashboard', async () => {
    process.env.PRESTATAIRE_ENABLED = 'true'
    const mod = await import('@/app/[locale]/prestataire/dashboard/page')
    await run(() => mod.default({ params }))
    expect(seen()).not.toContain('old@x.fr')
    expect(profileLookup('prestataireProfile')[0]?.args[0]).toMatchObject({ where: { email: 'new-a@x.fr' } })
  })
  it('dashboard/layout', async () => {
    const mod = await import('@/app/[locale]/dashboard/layout')
    await run(() => mod.default({ children: null, params } as never))
    expect(seen()).not.toContain('old@x.fr')
  })
  it('orders/page', async () => {
    const mod = await import('@/app/[locale]/orders/page')
    await run(() => mod.default({ params, searchParams: {} }))
    expect(seen()).not.toContain('old@x.fr')
  })
  it('more/page', async () => {
    const mod = await import('@/app/[locale]/more/page')
    await run(() => mod.default())
    expect(seen()).not.toContain('old@x.fr')
  })
  it('creators/dashboard/layout', async () => {
    const mod = await import('@/app/[locale]/creators/dashboard/layout')
    const out = await mod.default({ children: null }).catch(() => null)
    expect(seen()).not.toContain('old@x.fr')
    expect(JSON.stringify(out)).not.toContain('old@x.fr')
  })
  it('franchise/dashboard/layout', async () => {
    const mod = await import('@/app/[locale]/franchise/dashboard/layout')
    await run(() => (mod.default as (p: unknown) => Promise<unknown>)({ children: null, params }))
    expect(seen()).not.toContain('old@x.fr')
  })
})
