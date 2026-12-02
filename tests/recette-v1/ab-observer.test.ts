import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

// ── RECETTE V1 — THE DEVTOOLS A→B OBSERVER, EXECUTED BEFORE A TESTER PASTES IT ──────────────────────────
//
// qa/recette-v1/console/ab-observer.js is pasted by a human into the console of the observed tab. It turns
// the manual R-S2 / R-S3 / R-S7 / R-K5 / R-F2 / R-T4 observations into one verdict. This suite runs the
// exact file in a VM with a fake window (fetch, DOM text, MutationObserver, storage, NextAuth broadcast)
// and proves: a clean switch is PASS with the measured delay; each forbidden behaviour after the switch
// is a FAIL; the observer never issues a request, never reads a response body, and never returns a
// storage value or a Stripe key.

const SRC = readFileSync(path.resolve(__dirname, '../../qa/recette-v1/console/ab-observer.js'), 'utf8')
const SENT = 'QA-A-SENT-2810'

type Res = { status: number; json: () => never; text: () => never }
type Report = {
  verdict: string; issues: string[]; switchAtMs: number | null; sentinelSeen: boolean; sentinelGoneAfterSwitchMs: number | null
  postsTotal: number; requests: Array<{ method: string; path: string; status: unknown; afterSwitch: boolean }>
  events: Array<{ kind: string }>; stripeMode: string; qaMarkPresent: boolean; bfcacheRestores: number
}
type Recette = {
  version: number; sentinels: (l: string[]) => number; switchNow: (l?: string) => void; mark: () => number
  wasRestored: () => boolean; storageKeys: () => Array<Record<string, unknown>>; stripeMode: () => string
  report: () => Report; json: () => string; uninstall: () => void
}

function makeWindow() {
  let clock = 1_000_000
  const handlers: Record<string, Array<(e: unknown) => void>> = {}
  const bodyReads = { count: 0 }
  const network: string[] = []
  const routes: Record<string, number> = {}
  let moCallback: (() => void) | null = null
  const mkStore = (entries: Record<string, string>) => ({
    get length() { return Object.keys(entries).length },
    key: (i: number) => Object.keys(entries)[i] ?? null,
    getItem: (k: string) => (k in entries ? entries[k] : null),
  })
  const frames: Array<{ getAttribute: (n: string) => string | null }> = []
  class FakeDate extends Date { static now() { return clock } }
  const fetchImpl = async (input: string, init?: { method?: string }) => {
    const p = new URL(input, 'https://app.grubano.test').pathname
    network.push(`${(init?.method ?? 'GET').toUpperCase()} ${p}`)
    const res: Res = {
      status: routes[p] ?? 200,
      json: (() => { bodyReads.count++; throw new Error('body read') }) as () => never,
      text: (() => { bodyReads.count++; throw new Error('body read') }) as () => never,
    }
    return res
  }
  const win: Record<string, unknown> = {
    location: { href: 'https://app.grubano.test/fr/eat/checkout/ordA', origin: 'https://app.grubano.test' },
    fetch: fetchImpl,
    document: {
      body: { innerText: '' },
      documentElement: {},
      querySelectorAll: (sel: string) => (sel === 'iframe' ? frames : []),
    },
    MutationObserver: class { constructor(cb: () => void) { moCallback = cb } observe() {} disconnect() { moCallback = null } },
    setInterval: () => 1,
    clearInterval: () => undefined,
    addEventListener: (t: string, fn: (e: unknown) => void) => { (handlers[t] ??= []).push(fn) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { handlers[t] = (handlers[t] ?? []).filter((f) => f !== fn) },
    localStorage: mkStore({ 'grubano_cart.owner.op-A': `{"note":"${SENT}"}`, grubano_theme: 'dark' }),
    sessionStorage: mkStore({ 'gb_magic_email': 'qa-alpha@example.test' }),
  }
  const ctx = vm.createContext({ window: win, Date: FakeDate, URL, console: { info: () => {}, table: () => {} } })
  const run = () => vm.runInContext(SRC, ctx, { filename: 'ab-observer.js' })
  return {
    win, run, network, routes, bodyReads, frames,
    get recette() { return win.__recette as Recette },
    advance: (ms: number) => { clock += ms },
    setText: (t: string) => { (win.document as { body: { innerText: string } }).body.innerText = t; moCallback?.() },
    broadcast: () => (handlers.storage ?? []).forEach((f) => f({ key: 'nextauth.message' })),
    pageshow: (persisted: boolean) => (handlers.pageshow ?? []).forEach((f) => f({ persisted })),
    pageFetch: (p: string, method = 'GET') => (win.fetch as (u: string, i: { method: string }) => Promise<Res>)(p, { method }),
  }
}

let W: ReturnType<typeof makeWindow>
beforeEach(() => {
  W = makeWindow()
  W.run()
  W.setText(`Bistrot Fictif · 23,45 € · ${SENT}`)
  W.recette.sentinels([SENT])
})

describe('[R-S2] a clean switch', () => {
  it('PASS with the measured delay; requests after the switch are flagged and their status kept', async () => {
    W.routes['/api/orders/ordA'] = 200
    await W.pageFetch('/api/orders/ordA')
    W.advance(1000)
    W.broadcast()                          // B signed in in another tab
    W.routes['/api/orders/ordA'] = 403
    W.advance(300)
    await W.pageFetch('/api/orders/ordA')  // the page re-reads under B
    W.advance(400)
    W.setText('Une erreur est survenue · Réessayer')
    const r = W.recette.report()
    expect(r.verdict).toBe('PASS')
    expect(r.sentinelSeen).toBe(true)
    expect(r.sentinelGoneAfterSwitchMs).toBe(700)
    expect(r.requests.map((x) => [x.path, x.status, x.afterSwitch])).toEqual([
      ['/api/orders/ordA', 200, false],
      ['/api/orders/ordA', 403, true],
    ])
  })

  it('no switch observed → an explicit non-verdict, never PASS', () => {
    expect(W.recette.report().verdict).toBe('PAS DE BASCULE OBSERVÉE')
  })

  it('a manual switch marker works for flows without a cross-tab broadcast', () => {
    W.recette.switchNow('déconnexion pleine page')
    W.advance(100)
    W.setText('Connectez-vous')
    expect(W.recette.report()).toMatchObject({ verdict: 'PASS', sentinelGoneAfterSwitchMs: 100 })
  })
})

describe('[R-S2 / R-S3 / R-S7] every forbidden behaviour after the switch is a FAIL', () => {
  it('sentinel of A still painted 3 s after the switch', () => {
    W.broadcast()
    W.advance(3000)
    const r = W.recette.report()
    expect(r.verdict).toBe('FAIL')
    expect(r.issues[0]).toMatch(/encore visible 3000 ms/)
  })

  it('sentinel gone, but only after 2.5 s (P3-L window too long)', () => {
    W.broadcast()
    W.advance(2500)
    W.setText('Réessayer')
    expect(W.recette.report()).toMatchObject({ verdict: 'FAIL', sentinelGoneAfterSwitchMs: 2500 })
  })

  it('GET /api/orders/<A> answered 200 under B', async () => {
    W.broadcast(); W.setText('neutre')
    await W.pageFetch('/api/orders/ordA')
    expect(W.recette.report().issues).toEqual(['GET /api/orders/ordA → 200 après la bascule'])
  })

  it('POST /pay emitted under B (even if refused)', async () => {
    W.broadcast(); W.setText('neutre')
    W.routes['/api/orders/ordA/pay'] = 403
    await W.pageFetch('/api/orders/ordA/pay', 'POST')
    expect(W.recette.report().issues).toEqual(['POST /api/orders/ordA/pay émis après la bascule'])
  })

  it('GET /api/claims emitted under B', async () => {
    W.broadcast(); W.setText('neutre')
    await W.pageFetch('/api/claims')
    expect(W.recette.report().verdict).toBe('FAIL')
  })

  it('[R-F2] POSTs are counted (the rate page must emit none)', async () => {
    await W.pageFetch('/api/anything', 'POST')
    expect(W.recette.report().postsTotal).toBe(1)
  })
})

describe('the observer only observes', () => {
  it('issues no request of its own and never reads a response body', async () => {
    W.recette.report(); W.recette.json(); W.recette.storageKeys(); W.recette.stripeMode()
    expect(W.network).toEqual([])
    await W.pageFetch('/api/orders/ordA')
    expect(W.network).toEqual(['GET /api/orders/ordA'])
    expect(W.bodyReads.count).toBe(0)
  })

  it('[R-K5] storageKeys returns key, length and a sentinel flag — never a value', () => {
    const keys = W.recette.storageKeys()
    expect(keys).toEqual([
      { store: 'localStorage', key: 'grubano_cart.owner.op-A', length: 25, containsSentinel: true },
      { store: 'localStorage', key: 'grubano_theme', length: 4, containsSentinel: false },
      { store: 'sessionStorage', key: 'gb_magic_email', length: 21, containsSentinel: false },
    ])
    const raw = JSON.stringify(keys) + W.recette.json()
    expect(raw).not.toContain('qa-alpha@example.test')
    expect(raw).not.toContain('"note"')
  })

  it('[R-T4] stripeMode reads the mode, never returns the key', () => {
    expect(W.recette.stripeMode()).toBe('INCONNU')
    W.frames.push({ getAttribute: () => 'https://js.stripe.com/v3/elements-inner.html#key=pk_test_51FAKEKEY000&locale=fr' })
    expect(W.recette.stripeMode()).toBe('TEST')
    expect(W.recette.json()).not.toContain('pk_test_51FAKEKEY000')
    W.frames.push({ getAttribute: () => 'https://js.stripe.com/v3/x.html#key=pk_live_51FAKEKEY000' })
    expect(W.recette.stripeMode()).toBe('LIVE')
  })

  it('paths are kept without their query string', async () => {
    await W.pageFetch('/api/claims?orderId=ordA&email=qa-alpha@example.test')
    expect(W.recette.json()).not.toContain('example.test')
  })
})

describe('[R-S6] bfcache markers, install and uninstall', () => {
  it('mark() then a persisted pageshow is recorded as a bfcache restore', () => {
    W.recette.mark()
    expect(W.recette.wasRestored()).toBe(true)
    W.pageshow(false)
    W.pageshow(true)
    expect(W.recette.report()).toMatchObject({ qaMarkPresent: true, bfcacheRestores: 1 })
  })

  it('a second paste does not double-wrap fetch; uninstall restores the page fetch', async () => {
    const wrapped = W.win.fetch
    W.run()
    expect(W.win.fetch).toBe(wrapped)
    W.recette.uninstall()
    expect(W.win.__recette).toBeUndefined()
    expect(W.win.fetch).not.toBe(wrapped)
  })
})
