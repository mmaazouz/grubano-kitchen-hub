import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

// ── RECETTE V1 · R-S9 — THE SERVICE WORKER NEVER CACHES OR REPLAYS ACCOUNT DATA ─────────────────────
//
// The manual protocol asks the tester to open DevTools > Application > Cache Storage and check that no
// /api/ response is cached. That observes ONE browser at ONE moment. This suite EXECUTES the shipped
// public/sw.js (the exact bytes the browser registers) in a VM with a fake ServiceWorkerGlobalScope,
// and drives its real `install` / `activate` / `fetch` listeners:
//   • an account response (/api/orders/<id>, /api/auth/session, /api/eat/*, /api/claims, /_next/data)
//     is never intercepted — so it can be neither stored nor replayed, even when a poisoned entry for
//     that exact URL already sits in the cache;
//   • a page navigation (checkout, track, pickup) always goes to the network and is never written to
//     the cache; offline, only /offline.html can come back — never another page;
//   • POST (order creation, /pay, sign-in) is never intercepted.
// POSITIVE CONTROL: a hashed build asset IS cached and IS served from cache on the second request. Without
// it, "nothing was cached" could just mean the harness never saw the worker run.

// RECETTE_SW_PATH lets a mutation run point the suite at a deliberately broken copy (RED proof).
const SW_PATH = process.env.RECETTE_SW_PATH || path.resolve(__dirname, '../../public/sw.js')
const ORIGIN = 'https://app.grubano.test'

type FakeResponse = { url: string; ok: boolean; type: string; body: string; clone: () => FakeResponse }
type FetchEvent = { request: { method: string; url: string; mode: string }; responded: Promise<unknown> | null; respondWith: (p: Promise<unknown>) => void }
type Listener = (ev: unknown) => void

function makeResponse(url: string, body: string, ok = true, type = 'basic'): FakeResponse {
  const r: FakeResponse = { url, ok, type, body, clone: () => makeResponse(url, body, ok, type) }
  return r
}

function loadWorker() {
  const listeners = new Map<string, Listener[]>()
  const store = new Map<string, Map<string, FakeResponse>>()
  const network: string[] = []
  const puts: string[] = []
  let offline = false
  const keyOf = (req: unknown) => (typeof req === 'string' ? new URL(req, ORIGIN).href : (req as { url: string }).url)

  const caches = {
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map())
      const c = store.get(name)!
      return {
        match: async (req: unknown) => c.get(keyOf(req)),
        put: async (req: unknown, res: FakeResponse) => { puts.push(keyOf(req)); c.set(keyOf(req), res) },
        addAll: async (urls: string[]) => { for (const u of urls) c.set(keyOf(u), makeResponse(keyOf(u), `precache:${u}`)) },
      }
    },
    keys: async () => Array.from(store.keys()),
    delete: async (name: string) => store.delete(name),
  }
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: Listener) => { listeners.set(type, [...(listeners.get(type) ?? []), fn]) },
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  }
  const fetchImpl = async (req: { url: string }) => {
    network.push(req.url)
    if (offline) throw new TypeError('Failed to fetch')
    return makeResponse(req.url, `network:${req.url}`)
  }
  const context = vm.createContext({
    self, caches, fetch: fetchImpl, URL,
    Response: { error: () => ({ error: true }) },
    console,
  })
  vm.runInContext(readFileSync(SW_PATH, 'utf8'), context, { filename: 'public/sw.js' })

  const emitLifecycle = async (type: 'install' | 'activate') => {
    const waits: Promise<unknown>[] = []
    for (const fn of listeners.get(type) ?? []) fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) })
    await Promise.all(waits)
  }
  const fetchEvent = async (pathname: string, opts: { method?: string; mode?: string; origin?: string } = {}) => {
    const ev: FetchEvent = {
      request: { method: opts.method ?? 'GET', url: new URL(pathname, opts.origin ?? ORIGIN).href, mode: opts.mode ?? 'cors' },
      responded: null,
      respondWith(p) { this.responded = p },
    }
    for (const fn of listeners.get('fetch') ?? []) fn(ev)
    return { intercepted: ev.responded !== null, response: ev.responded ? await ev.responded : undefined }
  }
  const seed = async (cacheName: string, pathname: string, body: string) => {
    const c = await caches.open(cacheName)
    const url = new URL(pathname, ORIGIN).href
    await c.put(url, makeResponse(url, body))
    puts.length = 0
  }
  return {
    listeners, store, network, puts, emitLifecycle, fetchEvent, seed,
    goOffline: () => { offline = true },
    cacheNames: () => Array.from(store.keys()),
    cachedUrls: () => Array.from(store.values()).flatMap((m) => Array.from(m.keys())),
  }
}

let sw: ReturnType<typeof loadWorker>
beforeEach(async () => {
  sw = loadWorker()
  await sw.emitLifecycle('install')
  await sw.emitLifecycle('activate')
})

const STATIC_CACHE = 'grubano-static-v1'
const ACCOUNT_API = [
  '/api/orders/ord_A_100001',
  '/api/orders/ord_A_100001/courier-position',
  '/api/auth/session',
  '/api/eat/orders',
  '/api/eat/addresses',
  '/api/claims?orderId=ord_A_100001',
  '/api/loyalty/wallet',
  '/api/account/profile',
  '/_next/data/build-id/fr/eat/account.json',
]
const ACCOUNT_PAGES = [
  '/fr/eat/checkout/ord_A_100001',
  '/fr/eat/track/ord_A_100001',
  '/fr/eat/order/ord_A_100001/pickup',
  '/fr/eat/order/ord_A_100001/help',
  '/fr/eat/account',
  '/fr/eat/cart',
]

describe('[R-S9] the shipped service worker registers its three listeners', () => {
  it('install / activate / fetch are wired (the harness really ran public/sw.js)', () => {
    expect(sw.listeners.get('install')?.length).toBe(1)
    expect(sw.listeners.get('activate')?.length).toBe(1)
    expect(sw.listeners.get('fetch')?.length).toBe(1)
    // install precached exactly the offline fallback + one icon — no page, no API
    expect(sw.cachedUrls().sort()).toEqual([`${ORIGIN}/icons/icon-192.png`, `${ORIGIN}/offline.html`])
  })
})

describe('[R-S9] account API responses are never intercepted, stored or replayed', () => {
  it.each(ACCOUNT_API)('GET %s → not intercepted (network, uncached)', async (p) => {
    const r = await sw.fetchEvent(p)
    expect(r.intercepted).toBe(false)
    expect(sw.puts).toEqual([])
  })

  it.each(ACCOUNT_API)('a POISONED cache entry for %s is still never served', async (p) => {
    await sw.seed(STATIC_CACHE, p, 'ACCOUNT-A-PAYLOAD')
    const r = await sw.fetchEvent(p)
    expect(r.intercepted).toBe(false)
  })

  it.each(['/api/orders', '/api/orders/ord_A_100001/pay', '/api/auth/callback/credentials', '/fr/eat/checkout/ord_A_100001'])(
    'POST %s → never intercepted (orders, payment, sign-in)', async (p) => {
      const r = await sw.fetchEvent(p, { method: 'POST' })
      expect(r.intercepted).toBe(false)
      expect(sw.network).toEqual([])
    },
  )
})

describe('[R-S9 / R-S6] page navigations are network-only; offline yields /offline.html only', () => {
  it.each(ACCOUNT_PAGES)('navigate %s → network response, nothing written to the cache', async (p) => {
    const r = await sw.fetchEvent(p, { mode: 'navigate' })
    expect(r.intercepted).toBe(true)
    expect((r.response as FakeResponse).body).toBe(`network:${ORIGIN}${p}`)
    expect(sw.puts).toEqual([])
  })

  it.each(ACCOUNT_PAGES)('navigate %s with a poisoned cache entry → still the network copy', async (p) => {
    await sw.seed(STATIC_CACHE, p, 'PAGE-OF-ACCOUNT-A')
    const r = await sw.fetchEvent(p, { mode: 'navigate' })
    expect((r.response as FakeResponse).body).toBe(`network:${ORIGIN}${p}`)
  })

  it.each(ACCOUNT_PAGES)('offline navigate %s → /offline.html, never a cached page of another account', async (p) => {
    await sw.seed(STATIC_CACHE, p, 'PAGE-OF-ACCOUNT-A')
    sw.goOffline()
    const r = await sw.fetchEvent(p, { mode: 'navigate' })
    expect((r.response as FakeResponse).url).toBe(`${ORIGIN}/offline.html`)
    expect((r.response as FakeResponse).body).not.toContain('ACCOUNT-A')
  })
})

describe('[R-S9] POSITIVE CONTROL — the harness does see caching when the worker caches', () => {
  it('a hashed build asset is stored on first fetch and served from cache on the second', async () => {
    const asset = '/_next/static/chunks/app-abc123.js'
    const first = await sw.fetchEvent(asset)
    expect(first.intercepted).toBe(true)
    expect(sw.puts).toEqual([`${ORIGIN}${asset}`])
    const before = sw.network.length
    const second = await sw.fetchEvent(asset)
    expect((second.response as FakeResponse).body).toBe(`network:${ORIGIN}${asset}`)
    expect(sw.network.length).toBe(before) // served from cache: no new network call
  })

  it('a cross-origin "static" path is not cached (same-origin only)', async () => {
    const r = await sw.fetchEvent('/_next/static/chunks/x.js', { origin: 'https://cdn.example.test' })
    expect(r.intercepted).toBe(false)
    expect(sw.puts).toEqual([])
  })

  it('only /_next/static/ and /icons/ can ever enter the cache', async () => {
    for (const p of [...ACCOUNT_API, '/images/food/x.jpg', '/favicon.ico', '/sw.js', '/version.json']) await sw.fetchEvent(p)
    for (const p of ACCOUNT_PAGES) await sw.fetchEvent(p, { mode: 'navigate' })
    await sw.fetchEvent('/_next/static/css/a.css')
    await sw.fetchEvent('/icons/icon-512.png')
    expect(sw.puts.sort()).toEqual([`${ORIGIN}/_next/static/css/a.css`, `${ORIGIN}/icons/icon-512.png`])
  })
})

describe('[R-S9] a new worker version drops the previous versioned caches', () => {
  it('activate deletes grubano-static-* caches other than the current one', async () => {
    await sw.seed('grubano-static-v0', '/_next/static/old.js', 'old')
    await sw.seed('unrelated-cache', '/x', 'x')
    await sw.emitLifecycle('activate')
    expect(sw.cacheNames().sort()).toEqual([STATIC_CACHE, 'unrelated-cache'])
  })
})
