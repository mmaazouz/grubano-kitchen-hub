import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { checkTarget, runProbes, summarize, renderMarkdown, deepKeys, hasValue } from '../../qa/recette-v1/probe-live.mjs'

// ── RECETTE V1 — THE LIVE PROBE IS ITSELF PROVEN BEFORE ANYONE RUNS IT ON THE STAGING ──────────────────
//
// qa/recette-v1/probe-live.mjs is meant to be run once against the deployed staging. A probe that was
// never executed can only be trusted on faith, and a probe that can only say PASS proves nothing. Here
// it runs against a LOCAL HTTP server that imitates a correct build (every probe green, the statically
// pre-rendered account pages reported as they really are), then against one broken variant per check:
// each variant must turn exactly its probe to FAIL (or WARN for an empty control). We also prove the
// probe only sends GETs without cookies, never prints a value it reads, and refuses production.

const SW = readFileSync(path.resolve(__dirname, '../../public/sw.js'))
const STREET = 'SENTINEL-STREET-42'
const LAT = 12.3456789
const DYNAMIC_CC = 'private, no-cache, no-store, max-age=0, must-revalidate'
const STATIC_CC = 's-maxage=31536000, stale-while-revalidate'

type Reply = { status: number; headers?: Record<string, string>; body?: string | Buffer }
type World = Record<string, Reply>
const json = (status: number, v: unknown, headers: Record<string, string> = {}): Reply =>
  ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(v) })
const html = (status: number, cc: string): Reply => ({ status, headers: { 'content-type': 'text/html', 'cache-control': cc }, body: '<html></html>' })
const redirect = (to: string): Reply => ({ status: 307, headers: { location: to } })

function goodWorld(): World {
  const card = { id: 'r-QA', name: 'Bistrot Fictif', city: 'Villefictive', cuisine: ['test'], distanceKm: null, rating: null, reviewCount: 0 }
  return {
    '/fr/eat': html(200, STATIC_CC),
    '/version.json': json(200, { commit: '18da51000000aaaa', shortCommit: '18da510', builder: 'local' }),
    '/api/orders/recette-probe-0000': json(401, { error: 'x' }, { 'cache-control': 'private, no-store, max-age=0' }),
    '/api/eat/orders': json(401, { error: 'x' }),
    '/fr/eat/checkout/recette-probe-0000': html(200, DYNAMIC_CC),
    '/fr/eat/track/recette-probe-0000': html(200, DYNAMIC_CC),
    '/fr/eat/order/recette-probe-0000/pickup': html(200, DYNAMIC_CC),
    '/fr/eat/account': html(200, STATIC_CC),
    '/fr/eat/orders': html(200, STATIC_CC),
    '/fr/eat/cart': html(200, STATIC_CC),
    '/fr/eat/account/addresses': html(200, STATIC_CC),
    '/sw.js': { status: 200, headers: { 'content-type': 'application/javascript' }, body: SW },
    '/api/restaurants': json(200, { restaurants: [card], total: 1 }),
    '/api/restaurants?lat=48.8566&lng=2.3522': json(200, { restaurants: [{ ...card, distanceKm: 1.2 }] }),
    '/api/restaurants/r-QA': json(200, { restaurant: { id: 'r-QA', name: 'Bistrot Fictif', address: STREET, lat: LAT, lng: LAT } }),
    '/api/eat/promos': json(200, { promos: [{ id: 'p1', name: 'Promo', brand: { name: 'Marque' } }] }),
    '/api/claims': json(200, { enabled: false }),
    '/fr/admin': redirect('/fr/eat/auth?callbackUrl=%2Ffr%2Fadmin'),
    '/fr/dashboard': redirect('/fr/eat/auth?callbackUrl=%2Ffr%2Fdashboard'),
    '/fr/orders': redirect('/fr/eat/auth?callbackUrl=%2Ffr%2Forders'),
  }
}

let world: World = goodWorld()
const seen: Array<{ method: string; url: string; cookie: boolean; ua: string }> = []
let server: http.Server
let origin = ''

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', cookie: 'cookie' in req.headers || 'authorization' in req.headers, ua: String(req.headers['user-agent']) })
    const r = world[req.url ?? ''] ?? json(404, { error: 'not found' })
    res.writeHead(r.status, r.headers ?? {})
    res.end(r.body ?? '')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((ok) => server.close(() => ok())))
beforeEach(() => { world = goodWorld(); seen.length = 0 })

const run = (opts: { expectCommit?: string; restaurantId?: string } = {}) =>
  runProbes({ origin, kind: 'local', expectCommit: opts.expectCommit ?? '18da5100', restaurantId: opts.restaurantId ?? 'r-QA', timeoutMs: 5000 })
const statusOf = (rep: Awaited<ReturnType<typeof run>>, id: string) => rep.results.filter((r) => r.id === id).map((r) => r.status)

describe('probe on a correct build', () => {
  it('no FAIL; the four statically pre-rendered account pages are flagged WARN (bfcache to test)', async () => {
    const rep = await run()
    expect(rep.results.filter((r) => r.status === 'FAIL')).toEqual([])
    expect(statusOf(rep, 'P-S6')).toEqual(['WARN', 'WARN', 'WARN', 'WARN'])
    expect(statusOf(rep, 'P-V1')).toEqual(['PASS'])
    expect(statusOf(rep, 'P-S9')).toEqual(['PASS'])
    expect(statusOf(rep, 'P-D1')).toEqual(['PASS', 'PASS'])
    expect(statusOf(rep, 'P-D2')).toEqual(['INFO'])
    expect(summarize(rep).FAIL).toBe(0)
  })

  it('sends GET only, never a cookie or authorization header, never touches /pay or a write route', async () => {
    await run()
    expect(seen.length).toBeGreaterThan(15)
    expect(new Set(seen.map((s) => s.method))).toEqual(new Set(['GET']))
    expect(seen.some((s) => s.cookie)).toBe(false)
    expect(seen.every((s) => s.ua.startsWith('grubano-recette-probe/1'))).toBe(true)
    expect(seen.some((s) => /\/pay\b|\/confirm\b|\/status\b|\/auth\/(callback|signin)/.test(s.url))).toBe(false)
  })

  it('reports presence, never the value: the recette establishment address and coordinates stay out of the report', async () => {
    const rep = await run()
    const d2 = rep.results.find((r) => r.id === 'P-D2')!
    expect(d2.evidence).toMatchObject({ addressPresent: true, latPresent: true, lngPresent: true })
    const raw = JSON.stringify(rep) + renderMarkdown(rep)
    expect(raw).not.toContain(STREET)
    expect(raw).not.toContain(String(LAT))
  })
})

describe('each broken variant turns its own probe red (positive controls)', () => {
  const cases: Array<[string, () => void, string, string]> = [
    ['/api/orders answer cacheable by a shared cache', () => { world['/api/orders/recette-probe-0000'] = json(401, {}, { 'cache-control': 'public, max-age=60' }) }, 'P-S1a', 'FAIL'],
    ['/api/orders answer served by a front cache (Age)', () => { world['/api/orders/recette-probe-0000'] = json(401, {}, { 'cache-control': 'private, no-store', age: '12' }) }, 'P-S1a', 'FAIL'],
    ['/api/orders open without a session', () => { world['/api/orders/recette-probe-0000'] = json(200, {}, { 'cache-control': 'private, no-store' }) }, 'P-S1a', 'FAIL'],
    ['/api/eat/orders open without a session', () => { world['/api/eat/orders'] = json(200, { orders: [] }) }, 'P-P0', 'FAIL'],
    ['dynamic checkout document shared-cacheable', () => { world['/fr/eat/checkout/recette-probe-0000'] = html(200, STATIC_CC) }, 'P-S1b', 'FAIL'],
    ['sw.js differs from the tested file', () => { world['/sw.js'] = { status: 200, body: Buffer.concat([SW, Buffer.from('\n// drift')]) } }, 'P-S9', 'FAIL'],
    ['listing leaks the street', () => { world['/api/restaurants'] = json(200, { restaurants: [{ id: 'r', name: 'n', address: STREET }] }) }, 'P-D1', 'FAIL'],
    ['geo listing leaks coordinates', () => { world['/api/restaurants?lat=48.8566&lng=2.3522'] = json(200, { restaurants: [{ id: 'r', lat: LAT, lng: LAT }] }) }, 'P-D1', 'FAIL'],
    ['listing empty (blind control)', () => { world['/api/restaurants'] = json(200, { restaurants: [] }) }, 'P-D1', 'WARN'],
    ['promos leak a nested location', () => { world['/api/eat/promos'] = json(200, { promos: [{ brand: { restaurant: { lat: LAT } } }] }) }, 'P-D5', 'FAIL'],
    ['claims surface open', () => { world['/api/claims'] = json(401, { error: 'Authentification requise' }) }, 'P-F3', 'FAIL'],
    ['/fr/admin served without a session', () => { world['/fr/admin'] = html(200, DYNAMIC_CC) }, 'P-C1', 'FAIL'],
    ['/fr/dashboard redirects to itself', () => { world['/fr/dashboard'] = redirect('/fr/dashboard') }, 'P-C1', 'FAIL'],
    ['another build is served', () => { world['/version.json'] = json(200, { commit: 'f4b53b1f0000' }) }, 'P-V1', 'FAIL'],
    ['account page behind a front cache', () => { world['/fr/eat/account'] = { ...html(200, DYNAMIC_CC), headers: { 'cache-control': DYNAMIC_CC, age: '30' } } }, 'P-S6', 'WARN'],
  ]

  it.each(cases)('%s → %s %s', async (_label, breakIt, probe, expected) => {
    breakIt()
    const rep = await run()
    expect(statusOf(rep, probe)).toContain(expected)
    // and nothing else turned red: the variant is isolated
    const others = rep.results.filter((r) => r.id !== probe && r.status === 'FAIL')
    expect(others).toEqual([])
  })

  it('an unreachable target is a FAIL per probe, not a crash', async () => {
    const rep = await runProbes({ origin: 'http://127.0.0.1:9', kind: 'local', timeoutMs: 2000 })
    expect(rep.results.length).toBeGreaterThan(10)
    expect(rep.results.every((r) => r.status === 'FAIL')).toBe(true)
  })

  it('sw.js differing from the local file by line endings only (Windows checkout vs Linux build) is PASS', async () => {
    const lf = Buffer.from(SW.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
    const crlf = Buffer.from(lf.toString('utf8').replace(/\n/g, '\r\n'), 'utf8')
    for (const served of [lf, crlf]) {
      world['/sw.js'] = { status: 200, body: served }
      expect(statusOf(await run(), 'P-S9')).toEqual(['PASS'])
    }
  })

  it('a dynamic account page with no-store is PASS (the WARN really depends on the header)', async () => {
    world['/fr/eat/cart'] = html(200, DYNAMIC_CC)
    const rep = await run()
    expect(statusOf(rep, 'P-S6')).toEqual(['WARN', 'WARN', 'PASS', 'WARN'])
  })
})

describe('target guard', () => {
  it.each([
    ['http://localhost:3000', false, 'local'],
    ['http://127.0.0.1:3000', false, 'local'],
    ['http://[::1]:3000', false, 'local'],
    ['http://grubano.localhost:3000', false, 'local'],
    ['https://recette.grubano.test', false, 'local'],
    ['https://app.grubano.com', true, 'staging'],
    ['https://business.grubano.com', true, 'staging'],
  ])('%s (staging flag %s) → allowed as %s', (base, staging, kind) => {
    expect(checkTarget(base, { staging })).toMatchObject({ ok: true, kind })
  })

  it.each([
    ['https://grubano.com', true],
    ['https://www.grubano.com', true],
    ['https://app.grubano.com', false],
    ['http://app.grubano.com', true],
    ['https://example.com', true],
    ['https://other.grubano.com', true],
    ['https://app.grubano.com/fr/eat', true],
    ['https://app.grubano.com/?x=1', true],
    ['https://user:pw@app.grubano.com', true],
    ['ftp://localhost', true],
    ['not a url', true],
  ])('%s (staging flag %s) → refused', (base, staging) => {
    expect(checkTarget(base, { staging }).ok).toBe(false)
  })

  it('the CLI refuses production and an unflagged staging before any request (exit 2)', () => {
    const script = path.resolve(__dirname, '../../qa/recette-v1/probe-live.mjs')
    for (const args of [['--base', 'https://grubano.com', '--staging'], ['--base', 'https://app.grubano.com']]) {
      const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 20_000 })
      expect(r.status).toBe(2)
      expect(r.stderr).toMatch(/Cible refusée/)
    }
  })
})

describe('helpers', () => {
  it('deepKeys / hasValue walk nested arrays and objects', () => {
    const v = { a: [{ b: { address: null } }, { c: { lat: 1 } }] }
    expect(Array.from(deepKeys(v)).sort()).toEqual(['a', 'address', 'b', 'c', 'lat'])
    expect(hasValue(v, 'address')).toBe(false)
    expect(hasValue(v, 'lat')).toBe(true)
  })
})
