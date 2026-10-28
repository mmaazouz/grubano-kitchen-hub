// ── RECETTE V1 — READ-ONLY HTTP PROBES OF A RUNNING GRUBANO BUILD ─────────────────────────────────────
//
// Runs the automatable part of the live recette (R-V1, R-S1, R-S6, R-S9, R-C1, R-D1, R-D2, R-D5, R-F3)
// against ONE origin, without any account:
//   • GET only, no cookie, no credentials, redirects not followed, one request at a time;
//   • never calls an endpoint that writes, pays or signs in;
//   • the report keeps STATUS CODES, cache headers, JSON KEY NAMES and booleans — never a value that
//     could be personal (no address, no coordinates, no e-mail, no body).
//
// Target guard: local hosts (localhost, 127.0.0.1, ::1, *.localhost, *.test) are allowed; the staging
// hosts (app.grubano.com, business.grubano.com) need the explicit --staging flag; production and any
// other host are refused. On a shared host, any public GET may wake a stopped app (cold start): say
// which probe run you made.
//
// Usage:
//   node qa/recette-v1/probe-live.mjs --base http://localhost:3000
//   node qa/recette-v1/probe-live.mjs --base https://app.grubano.com --staging --expect-commit 18da5100
//        [--restaurant <id of the recette establishment>] [--out qa/recette-v1/out]
// Exit code: 0 no FAIL · 1 at least one FAIL · 2 usage error or refused target.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

export const USER_AGENT = 'grubano-recette-probe/1 (lecture seule)'
export const STAGING_HOSTS = ['app.grubano.com', 'business.grubano.com']
export const PRODUCTION_HOSTS = ['grubano.com', 'www.grubano.com']
/** Keys that must never appear in a PUBLIC catalogue/promos payload (deep scan). */
export const FORBIDDEN_PUBLIC_KEYS = [
  'address', 'street', 'lat', 'lng', 'latitude', 'longitude', 'pickupAddress', 'pickupInstructions',
  'operatorId', 'stripeAccountId', 'isActive', 'archivedAt', 'email', 'phone', 'password',
]
const PROBE_ID = 'recette-probe-0000'
const PUBLIC_POINT = { lat: '48.8566', lng: '2.3522' } // a public city-centre point

/** Decide whether `base` may be probed. Returns { ok, kind, origin } or { ok:false, reason }. */
export function checkTarget(base, { staging = false } = {}) {
  let u
  try { u = new URL(base) } catch { return { ok: false, reason: `URL invalide : ${base}` } }
  if (u.username || u.password) return { ok: false, reason: 'identifiants dans l’URL refusés' }
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    return { ok: false, reason: 'donner l’origine seulement (ex. https://app.grubano.com)' }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: `protocole refusé : ${u.protocol}` }
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const local = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost') || h.endsWith('.test')
  if (local) return { ok: true, kind: 'local', origin: u.origin }
  if (PRODUCTION_HOSTS.includes(h)) return { ok: false, reason: 'production refusée : hors périmètre de la recette V1' }
  if (STAGING_HOSTS.includes(h)) {
    if (u.protocol !== 'https:') return { ok: false, reason: 'staging : https obligatoire' }
    if (!staging) return { ok: false, reason: 'staging : ajouter --staging (décision explicite)' }
    return { ok: true, kind: 'staging', origin: u.origin }
  }
  return { ok: false, reason: `hôte hors liste : ${h}` }
}

/** Every key name appearing anywhere in a JSON value. */
export function deepKeys(v, acc = new Set()) {
  if (Array.isArray(v)) { for (const x of v) deepKeys(x, acc) }
  else if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { acc.add(k); deepKeys(x, acc) } }
  return acc
}

/** Is `key` present with a non-null, non-empty value somewhere in `v`? (value never returned) */
export function hasValue(v, key) {
  if (Array.isArray(v)) return v.some((x) => hasValue(x, key))
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (k === key && x !== null && x !== undefined && x !== '') return true
      if (hasValue(x, key)) return true
    }
  }
  return false
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
// A Windows checkout (core.autocrlf) holds public/sw.js with CRLF while a Linux build serves LF: hash
// the text with LF line endings so an EOL-only difference is not reported as a different worker.
const sha256Lf = (buf) => sha256(Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8'))
const cacheHeaders = (res) => ({
  'cache-control': res.headers.get('cache-control'),
  age: res.headers.get('age'),
  'x-cache': res.headers.get('x-cache'),
})
const locationPath = (res, origin) => {
  const loc = res.headers.get('location')
  if (!loc) return null
  try { const u = new URL(loc, origin); return u.origin === origin ? u.pathname : `${u.origin}${u.pathname}` } catch { return '(illisible)' }
}
const isNoStore = (cc) => !!cc && /\bno-store\b/i.test(cc)
const isShared = (cc) => !!cc && (/\bpublic\b/i.test(cc) || /\bs-maxage\b/i.test(cc))

/**
 * Run every probe against `origin`. `fetchImpl` defaults to global fetch; tests inject a local server.
 * Returns { origin, kind, startedAt, finishedAt, results: [{ id, cases, status, title, evidence, note }] }.
 * @param {{ origin: string, kind?: string, fetchImpl?: typeof fetch, expectCommit?: string | null,
 *   restaurantId?: string | null, localSwPath?: string, timeoutMs?: number, now?: () => Date }} opts
 */
export async function runProbes({
  origin, kind = 'local', fetchImpl = globalThis.fetch, expectCommit = null, restaurantId = null,
  localSwPath = path.join(ROOT, 'public/sw.js'), timeoutMs = 30_000, now = () => new Date(),
}) {
  const results = []
  const startedAt = now().toISOString()
  const get = async (p, accept = 'application/json') => {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    const t0 = Date.now()
    try {
      const res = await fetchImpl(new URL(p, origin).href, {
        method: 'GET', redirect: 'manual', signal: ctl.signal, cache: 'no-store',
        headers: { 'user-agent': USER_AGENT, accept },
      })
      const body = Buffer.from(await res.arrayBuffer())
      return { res, body, ms: Date.now() - t0 }
    } finally { clearTimeout(timer) }
  }
  const json = (body) => { try { return JSON.parse(body.toString('utf8')) } catch { return undefined } }
  const add = (r) => results.push(r)
  const guard = async (id, cases, title, fn) => {
    try { await fn() } catch (e) {
      add({ id, cases, title, status: 'FAIL', evidence: { error: e?.name === 'AbortError' ? `délai dépassé (${timeoutMs} ms)` : String(e?.message ?? e) } })
    }
  }

  await guard('P-H1', ['R-V1'], 'Accueil /fr/eat répond', async () => {
    const { res, ms } = await get('/fr/eat', 'text/html')
    add({ id: 'P-H1', cases: ['R-V1'], title: 'Accueil /fr/eat répond',
      status: res.status === 200 ? 'PASS' : (res.status >= 300 && res.status < 400 ? 'WARN' : 'FAIL'),
      evidence: { status: res.status, ms, location: locationPath(res, origin) } })
  })

  await guard('P-V1', ['R-V1'], 'version.json = livraison attendue', async () => {
    const { res, body } = await get('/version.json')
    const v = json(body)
    const commit = typeof v?.commit === 'string' ? v.commit : null
    let status = 'INFO', note = 'aucun --expect-commit : comparer à la main'
    if (res.status !== 200 || !commit) { status = 'FAIL'; note = 'version.json absent ou sans commit' }
    else if (expectCommit) {
      status = commit.toLowerCase().startsWith(String(expectCommit).toLowerCase()) ? 'PASS' : 'FAIL'
      note = status === 'PASS' ? null : `attendu ${expectCommit}…`
    }
    add({ id: 'P-V1', cases: ['R-V1'], title: 'version.json = livraison attendue', status, note,
      evidence: { status: res.status, commit, shortCommit: v?.shortCommit ?? null, builder: v?.builder ?? null } })
  })

  await guard('P-S1a', ['R-S1'], 'GET /api/orders/<inconnu> hors session : 401 privé, sans cache frontal', async () => {
    const { res } = await get(`/api/orders/${PROBE_ID}`)
    const h = cacheHeaders(res)
    const ok = res.status === 401 && isNoStore(h['cache-control']) && /\bprivate\b/i.test(h['cache-control'] ?? '') && !h.age && !h['x-cache']
    add({ id: 'P-S1a', cases: ['R-S1'], title: 'GET /api/orders/<inconnu> hors session : 401 privé, sans cache frontal',
      status: res.status === 429 ? 'WARN' : ok ? 'PASS' : 'FAIL', evidence: { status: res.status, ...h } })
  })

  await guard('P-P0', ['R-S1'], 'GET /api/eat/orders hors session : 401', async () => {
    const { res } = await get('/api/eat/orders')
    add({ id: 'P-P0', cases: ['R-S1'], title: 'GET /api/eat/orders hors session : 401',
      status: res.status === 401 ? 'PASS' : res.status === 429 ? 'WARN' : 'FAIL', evidence: { status: res.status, ...cacheHeaders(res) } })
  })

  for (const p of [`/fr/eat/checkout/${PROBE_ID}`, `/fr/eat/track/${PROBE_ID}`, `/fr/eat/order/${PROBE_ID}/pickup`]) {
    await guard('P-S1b', ['R-S1', 'R-S6'], `Document dynamique ${p} : no-store`, async () => {
      const { res } = await get(p, 'text/html')
      const h = cacheHeaders(res)
      const ok = (res.status === 200 || (res.status >= 300 && res.status < 400)) && isNoStore(h['cache-control']) && !isShared(h['cache-control']) && !h.age
      add({ id: 'P-S1b', cases: ['R-S1', 'R-S6'], title: `Document dynamique ${p.replace(PROBE_ID, '<id>')} : no-store`,
        status: ok ? 'PASS' : 'FAIL', evidence: { status: res.status, ...h } })
    })
  }

  for (const p of ['/fr/eat/account', '/fr/eat/orders', '/fr/eat/cart', '/fr/eat/account/addresses']) {
    await guard('P-S6', ['R-S6'], `Page de compte ${p} : politique de cache`, async () => {
      const { res } = await get(p, 'text/html')
      const h = cacheHeaders(res)
      const front = !!h.age || !!h['x-cache']
      const status = front ? 'WARN' : isNoStore(h['cache-control']) ? 'PASS' : 'WARN'
      add({ id: 'P-S6', cases: ['R-S6'], title: `Page de compte ${p} : politique de cache`, status,
        note: status === 'PASS' ? null
          : front ? 'cache frontal détecté (Age / X-Cache) : vérifier qu’aucun contenu de compte n’y passe'
            : 'document sans no-store (pré-rendu statique) : restaurable par le bfcache, exécuter R-S6 sur cette page',
        evidence: { status: res.status, ...h } })
    })
  }

  await guard('P-S9', ['R-S9'], 'sw.js servi = public/sw.js exécuté par les tests', async () => {
    const { res, body } = await get('/sw.js', 'application/javascript')
    let local = null
    try { local = sha256Lf(readFileSync(localSwPath)) } catch { /* reported below */ }
    const served = res.status === 200 ? sha256Lf(body) : null
    add({ id: 'P-S9', cases: ['R-S9'], title: 'sw.js servi = public/sw.js exécuté par les tests',
      status: served && local && served === local ? 'PASS' : 'FAIL',
      note: local ? null : `public/sw.js local illisible (${localSwPath})`,
      evidence: { status: res.status, servedSha256: served, localSha256: local, 'cache-control': res.headers.get('cache-control') } })
  })

  for (const [label, q] of [['legacy', ''], ['geo', `?lat=${PUBLIC_POINT.lat}&lng=${PUBLIC_POINT.lng}`]]) {
    await guard('P-D1', ['R-D1'], `Listing public (${label}) sans localisation`, async () => {
      const { res, body } = await get(`/api/restaurants${q}`)
      const v = json(body)
      const cards = Array.isArray(v?.restaurants) ? v.restaurants : null
      const keys = cards ? [...deepKeys(cards)].sort() : []
      const leaked = keys.filter((k) => FORBIDDEN_PUBLIC_KEYS.includes(k))
      let status = 'PASS', note = null
      if (res.status !== 200 || !cards) { status = 'FAIL'; note = 'réponse inattendue' }
      else if (leaked.length) { status = 'FAIL'; note = `clés interdites : ${leaked.join(', ')}` }
      else if (cards.length === 0) { status = 'WARN'; note = 'aucune carte : contrôle vide, il faut au moins un établissement publié' }
      add({ id: 'P-D1', cases: ['R-D1'], title: `Listing public (${label}) sans localisation`, status, note,
        evidence: { status: res.status, cards: cards ? cards.length : null, keys } })
    })
  }

  if (restaurantId) {
    await guard('P-D2', ['R-D2', 'R-D3'], 'Fiche de l’établissement de recette : présence de la localisation', async () => {
      const { res, body } = await get(`/api/restaurants/${encodeURIComponent(restaurantId)}`)
      const v = json(body)
      add({ id: 'P-D2', cases: ['R-D2', 'R-D3'], title: 'Fiche de l’établissement de recette : présence de la localisation',
        status: res.status === 200 ? 'INFO' : 'FAIL',
        note: 'publié ⇒ présents (D-2 : lieu public) ; en pause ⇒ absents. Valeurs jamais affichées.',
        evidence: { status: res.status, addressPresent: hasValue(v, 'address'), latPresent: hasValue(v, 'lat'), lngPresent: hasValue(v, 'lng') } })
    })
  }

  await guard('P-D5', ['R-D5'], 'Promotions publiques sans localisation', async () => {
    const { res, body } = await get('/api/eat/promos')
    const v = json(body)
    const keys = v === undefined ? [] : [...deepKeys(v)].sort()
    const leaked = keys.filter((k) => FORBIDDEN_PUBLIC_KEYS.includes(k))
    add({ id: 'P-D5', cases: ['R-D5'], title: 'Promotions publiques sans localisation',
      status: res.status !== 200 || v === undefined ? 'FAIL' : leaked.length ? 'FAIL' : 'PASS',
      note: leaked.length ? `clés interdites : ${leaked.join(', ')}` : null,
      evidence: { status: res.status, keys } })
  })

  await guard('P-F3', ['R-F3'], 'Réclamations fermées : GET /api/claims → enabled:false', async () => {
    const { res, body } = await get('/api/claims')
    const v = json(body)
    const closed = res.status === 200 && v?.enabled === false
    add({ id: 'P-F3', cases: ['R-F3'], title: 'Réclamations fermées : GET /api/claims → enabled:false',
      status: closed ? 'PASS' : 'FAIL',
      note: closed ? null : res.status === 401 ? 'surface ouverte (401 = authentification demandée) : contraire au périmètre V1' : null,
      evidence: { status: res.status, enabled: v?.enabled ?? null } })
  })

  for (const p of ['/fr/admin', '/fr/dashboard', '/fr/orders']) {
    await guard('P-C1', ['R-C1'], `${p} hors session : refusé`, async () => {
      const { res } = await get(p, 'text/html')
      const loc = locationPath(res, origin)
      const redirectedAway = res.status >= 300 && res.status < 400 && loc !== p
      const refused = redirectedAway || [401, 403, 404].includes(res.status)
      add({ id: 'P-C1', cases: ['R-C1'], title: `${p} hors session : refusé`,
        status: refused ? 'PASS' : 'FAIL', evidence: { status: res.status, location: loc } })
    })
  }

  return { origin, kind, startedAt, finishedAt: now().toISOString(), userAgent: USER_AGENT, results }
}

export function summarize(report) {
  const count = (s) => report.results.filter((r) => r.status === s).length
  return { PASS: count('PASS'), FAIL: count('FAIL'), WARN: count('WARN'), INFO: count('INFO') }
}

export function renderMarkdown(report) {
  const s = summarize(report)
  const esc = (x) => String(x ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const ev = (e) => Object.entries(e ?? {}).map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : v}`).join(' · ')
  const lines = [
    `# Sonde recette V1 — ${report.origin}`,
    '',
    `- Cible : ${report.origin} (${report.kind}) · ${report.startedAt} → ${report.finishedAt}`,
    `- Requêtes : GET seulement, sans cookie, redirections non suivies (User-Agent « ${report.userAgent} »)`,
    `- Bilan : ${s.PASS} PASS · ${s.FAIL} FAIL · ${s.WARN} WARN · ${s.INFO} INFO`,
    '',
    '| Sonde | Cas | Statut | Contrôle | Preuve | Note |',
    '|---|---|---|---|---|---|',
    ...report.results.map((r) => `| ${r.id} | ${r.cases.join(', ')} | ${r.status} | ${esc(r.title)} | ${esc(ev(r.evidence))} | ${esc(r.note)} |`),
    '',
  ]
  return lines.join('\n')
}

function parseArgs(argv) {
  const a = { base: null, staging: false, expectCommit: null, restaurant: null, out: path.join(HERE, 'out') }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--base') a.base = argv[++i]
    else if (k === '--staging') a.staging = true
    else if (k === '--expect-commit') a.expectCommit = argv[++i]
    else if (k === '--restaurant') a.restaurant = argv[++i]
    else if (k === '--out') a.out = path.resolve(argv[++i])
    else if (k === '--help' || k === '-h') a.help = true
    else throw new Error(`option inconnue : ${k}`)
  }
  return a
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) { console.error(String(e.message)); process.exit(2) }
  if (args.help || !args.base) {
    console.log('Usage : node qa/recette-v1/probe-live.mjs --base <origine> [--staging] [--expect-commit <sha>] [--restaurant <id>] [--out <dossier>]')
    process.exit(args.help ? 0 : 2)
  }
  const target = checkTarget(args.base, { staging: args.staging })
  if (!target.ok) { console.error(`Cible refusée : ${target.reason}`); process.exit(2) }
  if (target.kind === 'staging') console.log('⚠ Staging : chaque GET public peut réveiller une app arrêtée (démarrage à froid). Noter l’heure de ce passage.')
  const report = await runProbes({ origin: target.origin, kind: target.kind, expectCommit: args.expectCommit, restaurantId: args.restaurant })
  mkdirSync(args.out, { recursive: true })
  const stamp = report.startedAt.replace(/[:.]/g, '').slice(0, 15)
  const host = new URL(target.origin).host.replace(/[^a-z0-9.-]/gi, '_')
  const base = path.join(args.out, `probe-${host}-${stamp}`)
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + '\n')
  writeFileSync(`${base}.md`, renderMarkdown(report))
  const s = summarize(report)
  console.log(renderMarkdown(report))
  console.log(`Rapport : ${base}.json`)
  process.exit(s.FAIL > 0 ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
