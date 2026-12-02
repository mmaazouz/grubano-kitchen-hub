/**
 * R122 — hardening of the cPanel cron launcher (scripts/cron/cpanel-run.js).
 * Pins: per-call timeout (a hung server => exit 1 within the timeout), race-free stale-lock reclaim,
 * operator allowlist (tmp/cron-state/enabled-tasks, exit 3, no network), state files + heartbeat
 * (missing-task detection, no network), `mark` for the legacy scripts, log-file permission warning,
 * early clear errors (no network) and logs free of secrets AND personal data.
 * Only a local http server on 127.0.0.1 is ever contacted (a test-only fetch function rewrites the
 * staging origin to it); nothing here reaches grubano.com.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import {
  readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, readdirSync, statSync,
  utimesSync, copyFileSync, chmodSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const req = createRequire(import.meta.url)
const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const POSIX = process.platform !== 'win32'

type Env = Record<string, string | undefined>
type Lock = { ok: true; release: () => void } | { ok: false }
const launcher = req('../scripts/cron/cpanel-run.js') as {
  TASKS: Record<string, { method: string; path: string; auth: string; spec: string }>
  acquireLock: (dir: string, task: string, staleMs?: number, hooks?: { afterStaleSeen?: () => void }) => Lock
  runTask: (p: {
    task: string; appRoot: string; processEnv?: Env; fetchImpl?: (u: string, i: RequestInit) => Promise<Response>
    out?: (s: string) => void; err?: (s: string) => void; staleMs?: number; timeoutMs?: number; nowMs?: number
  }) => Promise<number>
  heartbeat: (p: { appRoot: string; nowMs?: number; out: (s: string) => void; err: (s: string) => void }) => number
  markLegacy: (p: { task: string; exitArg: string; appRoot: string; nowMs?: number; out: (s: string) => void; err: (s: string) => void }) => number
  logPermWarnings: (p: { fds?: number[]; fstat?: (fd: number) => unknown; platform?: string }) => string[]
  readEnabledTasks: (root: string) => Map<string, { since: number | null; founderAuthorised: boolean }>
}
const httpCall = req('../scripts/cron/cron-http-call.js') as { TIMEOUT_MS: number }

const STAGING = 'https://app.grubano.com'
const INTERNAL = 'INT-tok-9f3a7c1d2b'
const BEARER = 'CRN-sec-4e8b6a0c5d'
const dirs: string[] = []
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'r122-')); dirs.push(d); return d }
const goodEnv = (extra = '') => `NEXTAUTH_URL=${STAGING}\nINTERNAL_CRON_TOKEN=${INTERNAL}\nCRON_SECRET=${BEARER}\n${extra}`
const ALL = Object.keys(launcher.TASKS)
/** App tree with .env.local and the enable file (tasks: list of lines; default = everything, founder-authorised). */
function appRoot(envText: string | null = goodEnv(), enable: string[] | null = ALL.map((t) => `${t} founder-authorised`)): string {
  const d = mk()
  if (envText !== null) writeFileSync(join(d, '.env.local'), envText, { mode: 0o600 })
  if (enable) {
    mkdirSync(join(d, 'tmp', 'cron-state'), { recursive: true })
    writeFileSync(join(d, 'tmp', 'cron-state', 'enabled-tasks'), enable.join('\n') + '\n')
  }
  return d
}
const setEnable = (root: string, lines: string[]) => {
  mkdirSync(join(root, 'tmp', 'cron-state'), { recursive: true })
  writeFileSync(join(root, 'tmp', 'cron-state', 'enabled-tasks'), lines.join('\n') + '\n')
}
const stateOf = (root: string, task: string) => {
  const f = join(root, 'tmp', 'cron-state', `${task}.json`)
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as { lastRunAt: string; lastKind: string }) : null
}

afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

// ── local server on 127.0.0.1 (can hang on purpose) ─────────────────────────
type Hit = { method: string; url: string }
let server: http.Server
let port = 0
let hits: Hit[] = []
const sockets = new Set<net.Socket>()
let reply: { status: number; body: string; hang?: 'never' | 'body' } = { status: 200, body: '{"ok":true}' }
beforeAll(async () => {
  server = http.createServer((rq, rs) => {
    hits.push({ method: rq.method ?? '', url: rq.url ?? '' })
    if (reply.hang === 'never') return // accept, never answer
    rs.writeHead(reply.status, { 'content-type': 'application/json' })
    if (reply.hang === 'body') { rs.write('{"ok":'); return } // headers sent, body never ends
    rs.end(reply.body)
  })
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as { port: number }).port
})
afterAll(() => { for (const s of sockets) s.destroy(); server.close() })

const localFetch = (u: string, i: RequestInit) => {
  expect(u.startsWith(STAGING + '/'), `guarded url ${u}`).toBe(true)
  return fetch(u.replace(STAGING, `http://127.0.0.1:${port}`), i)
}
const refuseFetch = () => { throw new Error('network must NOT be reached') }

async function go(task: string, root: string, over: Partial<{ processEnv: Env; fetchImpl: typeof localFetch; staleMs: number; timeoutMs: number; nowMs: number }> = {}) {
  const lines: string[] = []
  const code = await launcher.runTask({
    task, appRoot: root, processEnv: over.processEnv ?? { PATH: '/usr/bin' }, fetchImpl: over.fetchImpl ?? localFetch,
    staleMs: over.staleMs, timeoutMs: over.timeoutMs, nowMs: over.nowMs,
    out: (s) => lines.push('OUT ' + s), err: (s) => lines.push('ERR ' + s),
  })
  return { code, lines, text: lines.join('\n') }
}

// ═══ 1. timeouts ═══════════════════════════════════════════════════════════════
describe('R122 — timeouts: a hung server yields exit 1 within the timeout', () => {
  it('cron-http-call keeps a 60 s default timeout', () => { expect(httpCall.TIMEOUT_MS).toBe(60_000) })

  it('a server that accepts and NEVER answers => exit 1 in well under 5 s, a clear line, lock released', async () => {
    const root = appRoot()
    hits = []; reply = { status: 200, body: '', hang: 'never' }
    const t0 = Date.now()
    const r = await go('orders-confirm-sweep', root, { timeoutMs: 400 })
    reply = { status: 200, body: '{"ok":true}' }
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(r.code).toBe(1)
    expect(hits).toHaveLength(1)
    expect(r.text).toMatch(/no response \(error: (TimeoutError|AbortError)\)/)
    expect(existsSync(join(root, 'tmp', 'cron-locks', 'orders-confirm-sweep.lock'))).toBe(false)
    expect(stateOf(root, 'orders-confirm-sweep')).toBeNull() // a timeout is not a successful run
  }, 5000)

  it('a server that sends headers then never finishes the body => exit 1 within the timeout', async () => {
    const root = appRoot()
    reply = { status: 200, body: '', hang: 'body' }
    const t0 = Date.now()
    const r = await go('positions-sweep', root, { timeoutMs: 400 })
    reply = { status: 200, body: '{"ok":true}' }
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(r.code).toBe(1)
    expect(stateOf(root, 'positions-sweep')).toBeNull()
  }, 5000)
})

// ═══ 2. lock ═══════════════════════════════════════════════════════════════════
describe('R122 — stale lock reclaim is race-free', () => {
  const stale = (dir: string, task: string) => {
    mkdirSync(dir, { recursive: true })
    const f = join(dir, `${task}.lock`); writeFileSync(f, 'old\n')
    const old = new Date(Date.now() - 20 * 60 * 1000); utimesSync(f, old, old)
    return f
  }

  it('interleaving: B saw the lock stale, A reclaims and holds it before B reclaims => B must NOT also acquire', () => {
    const dir = join(mk(), 'locks'); stale(dir, 't')
    let a: Lock | undefined
    const b = launcher.acquireLock(dir, 't', undefined, { afterStaleSeen: () => { a = launcher.acquireLock(dir, 't') } })
    expect(a && a.ok, 'A reclaimed the stale lock').toBe(true)
    expect(b.ok, 'B must not delete A\'s fresh lock and run as well').toBe(false)
    expect(existsSync(join(dir, 't.lock'))).toBe(true)
  })

  it('release only removes the lock it created (a lock reclaimed by someone else survives)', () => {
    const dir = join(mk(), 'locks')
    const a = launcher.acquireLock(dir, 't'); expect(a.ok).toBe(true)
    writeFileSync(join(dir, 't.lock'), 'someone-else\n')
    if (a.ok) a.release()
    expect(existsSync(join(dir, 't.lock'))).toBe(true)
  })

  it('the reclaim guard is not left behind and a normal acquire/release still works', () => {
    const dir = join(mk(), 'locks'); stale(dir, 't')
    const a = launcher.acquireLock(dir, 't'); expect(a.ok).toBe(true)
    expect(readdirSync(dir).sort()).toEqual(['t.lock'])
    if (a.ok) a.release()
    expect(readdirSync(dir)).toEqual([])
  })

  it('6 real processes racing on one stale lock: exactly one holds it', async () => {
    const holder = join(mk(), 'holder.js')
    writeFileSync(holder, `
      const { acquireLock } = require(${JSON.stringify(join(process.cwd(), 'scripts', 'cron', 'cpanel-run.js'))})
      const fs = require('fs')
      const [dir, log] = process.argv.slice(2)
      const l = acquireLock(dir, 't')
      if (l.ok) { fs.appendFileSync(log, process.pid + '\\n'); setTimeout(() => { l.release(); process.exit(0) }, 1500) } else process.exit(0)
    `)
    for (let round = 0; round < 3; round++) {
      const dir = join(mk(), 'locks'); stale(dir, 't')
      const log = join(mk(), 'who.txt'); writeFileSync(log, '')
      await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((res) => {
        const c = spawn(process.execPath, [holder, dir, log], { stdio: 'ignore' }); c.on('exit', () => res())
      })))
      expect(readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), `round ${round}`).toHaveLength(1)
    }
  }, 30000)
})

// ═══ 3. operator allowlist ═════════════════════════════════════════════════════
describe('R122 — operator allowlist (tmp/cron-state/enabled-tasks): exit 3, no network', () => {
  it('no enable file at all => every task exits 3 « disabled by operator », nothing read, nothing created', async () => {
    for (const task of ALL) {
      hits = []
      const root = appRoot(null, null) // not even a .env.local
      const r = await go(task, root, { fetchImpl: refuseFetch as never })
      expect(r.code, task).toBe(3)
      expect(r.text).toContain('disabled by operator')
      expect(hits).toHaveLength(0)
      expect(existsSync(join(root, 'tmp', 'cron-locks')), 'no lock').toBe(false)
      expect(stateOf(root, task)).toBeNull()
    }
  })

  it('only the listed task runs; the others stay at 3', async () => {
    const root = appRoot(goodEnv(), ['positions-sweep'])
    hits = []; reply = { status: 200, body: '{"ok":true}' }
    expect((await go('positions-sweep', root)).code).toBe(0)
    expect(hits).toHaveLength(1)
    for (const t of ALL.filter((x) => x !== 'positions-sweep')) expect((await go(t, root, { fetchImpl: refuseFetch as never })).code, t).toBe(3)
    expect(hits).toHaveLength(1)
  })

  it('orders-confirm-sweep (can send e-mails) needs the founder-authorised marker on its line', async () => {
    const root = appRoot(goodEnv(), ['orders-confirm-sweep'])
    hits = []
    const r = await go('orders-confirm-sweep', root, { fetchImpl: refuseFetch as never })
    expect(r.code).toBe(3)
    expect(r.text).toContain('founder-authorised')
    expect(hits).toHaveLength(0)
    setEnable(root, ['orders-confirm-sweep since=2026-12-05T08:00:00Z founder-authorised'])
    reply = { status: 200, body: '{"ok":true}' }
    expect((await go('orders-confirm-sweep', root)).code).toBe(0)
    expect(hits).toHaveLength(1)
  })

  it('rollback: removing the enable line stops the task at the next tick (no network)', async () => {
    const root = appRoot(goodEnv(), ['positions-sweep', 'reconcile-ghost-orders'])
    reply = { status: 200, body: '{"ok":true}' }; hits = []
    expect((await go('reconcile-ghost-orders', root)).code).toBe(0)
    expect(hits).toHaveLength(1)
    setEnable(root, ['positions-sweep'])
    expect((await go('reconcile-ghost-orders', root, { fetchImpl: refuseFetch as never })).code).toBe(3)
    expect(hits).toHaveLength(1)
    // commenting the line out works too, and so does an emptied file
    setEnable(root, ['# positions-sweep'])
    expect((await go('positions-sweep', root, { fetchImpl: refuseFetch as never })).code).toBe(3)
    setEnable(root, [])
    expect((await go('positions-sweep', root, { fetchImpl: refuseFetch as never })).code).toBe(3)
  })

  it('parser: comments, CRLF, blanks, junk and unknown names are ignored; prototype keys enable nothing', () => {
    const root = appRoot(goodEnv(), null)
    mkdirSync(join(root, 'tmp', 'cron-state'), { recursive: true })
    writeFileSync(join(root, 'tmp', 'cron-state', 'enabled-tasks'),
      '# header\r\n\r\npositions-sweep since=2026-12-05T08:00:00Z # trailing\r\nconstructor\r\n__proto__\r\nnope\r\n  claims-stale-alerts  \r\n@@@@\r\nonboarding-nudges since=notadate\r\n')
    const m = launcher.readEnabledTasks(root)
    expect([...m.keys()].sort()).toEqual(['claims-stale-alerts', 'onboarding-nudges', 'positions-sweep'])
    expect(m.get('positions-sweep')?.since).toBe(Date.parse('2026-12-05T08:00:00Z'))
    expect(m.get('onboarding-nudges')?.since).toBeNull()
    expect(m.get('positions-sweep')?.founderAuthorised).toBe(false)
  })

  it('an unreadable enable file (a directory) disables everything instead of throwing', async () => {
    const root = appRoot(goodEnv(), null)
    mkdirSync(join(root, 'tmp', 'cron-state', 'enabled-tasks'), { recursive: true })
    expect((await go('positions-sweep', root, { fetchImpl: refuseFetch as never })).code).toBe(3)
  })
})

// ═══ 4. state files ════════════════════════════════════════════════════════════
describe('R122 — state files', () => {
  it('ok run writes {lastRunAt, lastKind} only (no secret, no data), atomically, no temp file left', async () => {
    const root = appRoot()
    reply = { status: 200, body: '{"ok":true,"email":"someone@example.com"}' }
    const when = Date.parse('2026-12-05T10:00:00Z')
    const r = await go('positions-sweep', root, { nowMs: when })
    reply = { status: 200, body: '{"ok":true}' }
    expect(r.code).toBe(0)
    const st = stateOf(root, 'positions-sweep')
    expect(Object.keys(st ?? {}).sort()).toEqual(['lastKind', 'lastRunAt'])
    expect(st?.lastKind).toBe('ok')
    expect(Math.abs(Date.parse(st?.lastRunAt ?? '') - when)).toBeLessThan(1000 * 3600 * 24 * 400) // a real ISO date
    const raw = readFileSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json'), 'utf8')
    for (const bad of [BEARER, INTERNAL, 'someone@example.com', 'ok":true,"email']) expect(raw).not.toContain(bad)
    expect(readdirSync(join(root, 'tmp', 'cron-state')).filter((f) => f.includes('.tmp'))).toEqual([])
  })

  it.skipIf(!POSIX)('state dir is 0700 and the file 0600', async () => {
    const root = appRoot(); rmSync(join(root, 'tmp', 'cron-state'), { recursive: true }); setEnable(root, ALL.map((t) => `${t} founder-authorised`))
    chmodSync(join(root, 'tmp', 'cron-state'), 0o755)
    reply = { status: 200, body: '{"ok":true}' }
    await go('positions-sweep', root)
    expect(statSync(join(root, 'tmp', 'cron-state')).mode & 0o777).toBe(0o700)
    expect(statSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json')).mode & 0o777).toBe(0o600)
  })

  it('a masked-404 (disabled by design) run is recorded as « disabled »', async () => {
    const root = appRoot()
    reply = { status: 404, body: '{"error":"Not found"}' }
    expect((await go('creator-payouts', root)).code).toBe(0)
    reply = { status: 200, body: '{"ok":true}' }
    expect(stateOf(root, 'creator-payouts')?.lastKind).toBe('disabled')
  })

  it('an error, a skip (live lock) or an operator-disable NEVER touch the state', async () => {
    const root = appRoot()
    reply = { status: 200, body: '{"ok":true}' }
    await go('positions-sweep', root, { nowMs: Date.parse('2026-12-01T00:00:00Z') })
    const before = readFileSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json'), 'utf8')
    reply = { status: 500, body: '{}' }
    expect((await go('positions-sweep', root)).code).toBe(1)
    reply = { status: 200, body: '{"ok":true}' }
    mkdirSync(join(root, 'tmp', 'cron-locks'), { recursive: true }); writeFileSync(join(root, 'tmp', 'cron-locks', 'positions-sweep.lock'), 'x\n')
    expect((await go('positions-sweep', root, { fetchImpl: refuseFetch as never })).code).toBe(0)
    rmSync(join(root, 'tmp', 'cron-locks'), { recursive: true })
    setEnable(root, [])
    expect((await go('positions-sweep', root, { fetchImpl: refuseFetch as never })).code).toBe(3)
    expect(readFileSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json'), 'utf8')).toBe(before)
  })

  it('a state file that cannot be written never fails the task (warning only)', async () => {
    const root = appRoot()
    // make the state file location unwritable: a DIRECTORY named like the file
    mkdirSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json'), { recursive: true })
    reply = { status: 200, body: '{"ok":true}' }
    const r = await go('positions-sweep', root)
    expect(r.code).toBe(0)
    expect(r.text).toContain('::warning::state file not written')
  })
})

// ═══ 5. heartbeat + mark ═══════════════════════════════════════════════════════
describe('R122 — heartbeat (missing-task detection, no network)', () => {
  const H = 3600 * 1000
  const NOW = Date.parse('2026-12-10T12:00:00Z')
  const seed = (root: string, task: string, ageMs: number, kind = 'ok') => {
    mkdirSync(join(root, 'tmp', 'cron-state'), { recursive: true })
    writeFileSync(join(root, 'tmp', 'cron-state', `${task}.json`), JSON.stringify({ lastRunAt: new Date(NOW - ageMs).toISOString(), lastKind: kind }))
  }
  const beat = (root: string, nowMs = NOW) => {
    const out: string[] = []; const err: string[] = []
    const code = launcher.heartbeat({ appRoot: root, nowMs, out: (s) => out.push(s), err: (s) => err.push(s) })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }

  it('limits: sweeps 2 h, dailies 26 h, monthly 32 days', () => {
    const root = appRoot(goodEnv(), ALL.map((t) => t))
    seed(root, 'positions-sweep', 2 * H - 1000); seed(root, 'orders-confirm-sweep', 2 * H + 1000)
    seed(root, 'creator-payouts', 26 * H - 1000); seed(root, 'onboarding-nudges', 26 * H + 1000)
    seed(root, 'reconcile-ghost-orders', 1 * H); seed(root, 'claims-stale-alerts', 1 * H); seed(root, 'claims-reconcile-refunds', 1 * H)
    seed(root, 'franchise-settlements', 32 * 24 * H + 1000)
    const r = beat(root)
    expect(r.code).toBe(1)
    expect(r.err).toContain('orders-confirm-sweep')
    expect(r.err).toContain('onboarding-nudges')
    expect(r.err).toContain('franchise-settlements')
    for (const ok of ['positions-sweep', 'creator-payouts', 'reconcile-ghost-orders', 'claims-stale-alerts', 'claims-reconcile-refunds']) expect(r.err, ok).not.toContain(ok)
    seed(root, 'franchise-settlements', 31 * 24 * H)
    seed(root, 'orders-confirm-sweep', 5 * 60 * 1000); seed(root, 'onboarding-nudges', 3 * H)
    const ok = beat(root)
    expect(ok.code).toBe(0)
    expect(ok.err).toBe('')
  })

  it('healthy => exit 0 with a single stdout line and nothing on stderr', () => {
    const root = appRoot(goodEnv(), ['positions-sweep']); seed(root, 'positions-sweep', 10 * 60 * 1000)
    const r = beat(root)
    expect(r.code).toBe(0); expect(r.out).toContain('ok'); expect(r.err).toBe('')
  })

  it('a task that never ran: no alarm without `since=`; alarm only once `since=` is older than its limit; not before', () => {
    const root = appRoot(goodEnv(), ['positions-sweep', 'creator-payouts since=2026-12-10T00:00:00Z', 'onboarding-nudges since=2026-12-08T00:00:00Z'])
    const r = beat(root)
    expect(r.code).toBe(1) // onboarding-nudges: since 60 h ago > 26 h
    expect(r.err).toContain('onboarding-nudges')
    expect(r.err).toContain('never ran')
    expect(r.err).not.toContain('creator-payouts') // since 12 h ago < 26 h: not yet due
    expect(r.err).not.toContain('positions-sweep') // no date declared: cannot be late
    setEnable(root, ['positions-sweep', 'creator-payouts since=2026-12-10T00:00:00Z'])
    expect(beat(root).code).toBe(0)
  })

  it('NOT-YET-ACTIVATED tasks never alarm (not listed, even with an old state file); no enable file at all => silent', () => {
    const root = appRoot(goodEnv(), ['positions-sweep']); seed(root, 'positions-sweep', 1 * H); seed(root, 'franchise-settlements', 90 * 24 * H)
    expect(beat(root).code).toBe(0)
    const empty = appRoot(goodEnv(), null)
    expect(beat(empty).code).toBe(0)
  })

  it('a corrupt state file of a watched task is reported; a lastRunAt in the future (clock skew) is not', () => {
    const root = appRoot(goodEnv(), ['positions-sweep', 'creator-payouts'])
    writeFileSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json'), '{not json')
    seed(root, 'creator-payouts', -5 * H)
    const r = beat(root)
    expect(r.code).toBe(1)
    expect(r.err).toContain('positions-sweep')
    expect(r.err).not.toContain('creator-payouts')
  })

  it('output carries task names and ages only (no token, no URL, no host)', () => {
    const root = appRoot(goodEnv(), ['positions-sweep']); seed(root, 'positions-sweep', 30 * H)
    const r = beat(root)
    for (const bad of [BEARER, INTERNAL, 'grubano.com', 'http']) expect(r.err + r.out).not.toContain(bad)
  })

  it('CLI: `heartbeat` makes no network call and needs no .env.local; exit 1 lists the stale task on stderr', () => {
    const d = mk(); mkdirSync(join(d, 'scripts', 'cron'), { recursive: true })
    for (const f of readdirSync('scripts/cron')) if (f.endsWith('.js')) copyFileSync(join('scripts/cron', f), join(d, 'scripts', 'cron', f))
    setEnable(d, ['positions-sweep since=2020-01-01T00:00:00Z'])
    const run = () => spawnSync(process.execPath, [join(d, 'scripts', 'cron', 'cpanel-run.js'), 'heartbeat'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } as unknown as NodeJS.ProcessEnv })
    const r = run()
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('positions-sweep')
    expect(r.stdout).toBe('')
    expect(existsSync(join(d, '.env.local'))).toBe(false)
    writeFileSync(join(d, 'tmp', 'cron-state', 'positions-sweep.json'), JSON.stringify({ lastRunAt: new Date().toISOString(), lastKind: 'ok' }))
    const ok = run()
    expect(ok.status).toBe(0)
    expect(ok.stderr).toBe('')
  })

  it('end to end: a launcher run makes the next heartbeat green, silence makes it red', async () => {
    const root = appRoot(goodEnv(), ['positions-sweep since=2026-12-10T00:00:00Z'])
    expect(beat(root, Date.parse('2026-12-10T09:00:00Z')).code).toBe(1) // enabled 9 h ago, never ran
    reply = { status: 200, body: '{"ok":true}' }
    const t = Date.parse('2026-12-10T09:00:00Z')
    await go('positions-sweep', root, { nowMs: t })
    expect(beat(root, t + 10 * 60 * 1000).code).toBe(0)
    expect(beat(root, t + 3 * H).code).toBe(1) // 3 h without a run
  })
})

describe('R122 — mark: the 3 legacy cPanel scripts become visible to the heartbeat (no network)', () => {
  const run = (root: string, task: string, exitArg: string) => {
    const out: string[] = []; const err: string[] = []
    const code = launcher.markLegacy({ task, exitArg, appRoot: root, out: (s) => out.push(s), err: (s) => err.push(s) })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  it('exit 0 / 3 / 4 of the script record ok / disabled / blocked; any other exit records nothing', () => {
    const root = appRoot(goodEnv(), null)
    expect(run(root, 'ledger-check-probe', '0').code).toBe(0)
    expect(stateOf(root, 'ledger-check-probe')?.lastKind).toBe('ok')
    expect(run(root, 'creator-earnings-mature', '3').code).toBe(0)
    expect(stateOf(root, 'creator-earnings-mature')?.lastKind).toBe('disabled')
    expect(run(root, 'monthly-invoices', '4').code).toBe(0)
    expect(stateOf(root, 'monthly-invoices')?.lastKind).toBe('blocked')
    const bad = appRoot(goodEnv(), null)
    expect(run(bad, 'ledger-check-probe', '1').code).toBe(1)
    expect(run(bad, 'ledger-check-probe', 'x').code).toBe(1)
    expect(run(bad, 'ledger-check-probe', '').code).toBe(1)
    expect(stateOf(bad, 'ledger-check-probe')).toBeNull()
  })
  it('only the 3 legacy tasks can be marked (an HTTP task cannot fake its own success)', () => {
    const root = appRoot(goodEnv(), null)
    for (const t of ['positions-sweep', 'nope', 'constructor', '']) expect(run(root, t, '0').code, t).toBe(1)
    expect(existsSync(join(root, 'tmp', 'cron-state', 'positions-sweep.json'))).toBe(false)
  })
  it('once marked, a legacy task is watched: stale => heartbeat red; never marked => invisible', () => {
    const root = appRoot(goodEnv(), null)
    const beat = (nowMs: number) => launcher.heartbeat({ appRoot: root, nowMs, out: () => {}, err: () => {} })
    expect(beat(Date.now())).toBe(0)
    run(root, 'monthly-invoices', '0')
    expect(beat(Date.now() + 30 * 24 * 3600 * 1000)).toBe(0)
    expect(beat(Date.now() + 40 * 24 * 3600 * 1000)).toBe(1)
  })
})

// ═══ 6. log hygiene ════════════════════════════════════════════════════════════
describe('R122 — log file permissions (POSIX): one warning when broader than 0600, never a chmod', () => {
  const file = (mode: number, ino = 1) => ({ isFile: () => true, mode: 0o100000 | mode, dev: 1, ino })
  it('0644 => exactly one warning line (stdout and stderr on the same file are not double counted)', () => {
    const w = launcher.logPermWarnings({ fds: [1, 2], fstat: () => file(0o644), platform: 'linux' })
    expect(w).toHaveLength(1)
    expect(w[0]).toContain('::warning::')
    expect(w[0]).toContain('644')
  })
  it('0600 / 0400 => silent; a pipe, a tty or a closed fd => silent; Windows => silent', () => {
    expect(launcher.logPermWarnings({ fds: [1, 2], fstat: () => file(0o600), platform: 'linux' })).toEqual([])
    expect(launcher.logPermWarnings({ fds: [1, 2], fstat: () => file(0o400), platform: 'linux' })).toEqual([])
    expect(launcher.logPermWarnings({ fds: [1], fstat: () => ({ isFile: () => false, mode: 0o10666, dev: 1, ino: 2 }), platform: 'linux' })).toEqual([])
    expect(launcher.logPermWarnings({ fds: [1], fstat: () => { throw new Error('EBADF') }, platform: 'linux' })).toEqual([])
    expect(launcher.logPermWarnings({ fds: [1], fstat: () => file(0o666), platform: 'win32' })).toEqual([])
  })
  it('the warning is derived from the mode only (no path)', () => {
    const w = launcher.logPermWarnings({ fds: [1], fstat: () => file(0o664), platform: 'linux' })[0]
    expect(w).not.toMatch(/[\\/]/)
  })
  it.skipIf(!POSIX)('real process: stdout redirected to a 0644 file => the warning is in the log and the file mode is left alone', () => {
    const d = mk(); mkdirSync(join(d, 'scripts', 'cron'), { recursive: true })
    for (const f of readdirSync('scripts/cron')) if (f.endsWith('.js')) copyFileSync(join('scripts/cron', f), join(d, 'scripts', 'cron', f))
    const log = join(d, 'cron.log'); writeFileSync(log, ''); chmodSync(log, 0o644)
    const sh = spawnSync('sh', ['-c', `"${process.execPath}" "${join(d, 'scripts', 'cron', 'cpanel-run.js')}" heartbeat >> "${log}" 2>&1`], { encoding: 'utf8' })
    expect(sh.status).toBe(0)
    expect(readFileSync(log, 'utf8')).toContain('::warning::log file mode is 644')
    expect(statSync(log).mode & 0o777).toBe(0o644)
    chmodSync(log, 0o600); writeFileSync(log, '')
    spawnSync('sh', ['-c', `"${process.execPath}" "${join(d, 'scripts', 'cron', 'cpanel-run.js')}" heartbeat >> "${log}" 2>&1`])
    expect(readFileSync(log, 'utf8')).not.toContain('::warning::')
  })
})

// ═══ 7. early, clear errors with NO network ═════════════════════════════════════
describe('R122 — clear failures before any network call', () => {
  const noNet = async (task: string, root: string) => { hits = []; const r = await go(task, root, { fetchImpl: refuseFetch as never }); expect(hits).toHaveLength(0); return r }
  it('unknown task => 1 and the list of known tasks', async () => {
    const r = await noNet('nope', appRoot())
    expect(r.code).toBe(1); expect(r.text).toContain('unknown task'); expect(r.text).toContain('positions-sweep')
  })
  it('missing .env.local => 1 with a clear reason, no lock created', async () => {
    const root = appRoot(null)
    const r = await noNet('positions-sweep', root)
    expect(r.code).toBe(1); expect(r.text).toContain('.env.local is missing')
    expect(existsSync(join(root, 'tmp', 'cron-locks'))).toBe(false)
  })
  it('malformed .env.local (binary / no KEY=VALUE line / empty / BOM-prefixed) => 1 saying so, content never echoed', async () => {
    for (const txt of ['\u0000\u0001\u0002 garbage ��', 'just some words\nand more words', '', '﻿NEXTAUTH_URL=https://app.grubano.com\nCRON_SECRET=zzz-secret-zzz\n']) {
      const root = appRoot(txt)
      const r = await noNet('positions-sweep', root)
      expect(r.code, JSON.stringify(txt)).toBe(1)
      expect(r.text).toMatch(/malformed|no valid KEY=VALUE|BOM/)
      expect(r.text).not.toContain('garbage'); expect(r.text).not.toContain('zzz-secret-zzz')
      expect(existsSync(join(root, 'tmp', 'cron-locks'))).toBe(false)
    }
  })
  it('missing / blank / header-invalid token => 1 naming the VARIABLE (never a value), no lock, no call', async () => {
    const bearerMissing = await noNet('positions-sweep', appRoot(`NEXTAUTH_URL=${STAGING}\nINTERNAL_CRON_TOKEN=${INTERNAL}\n`))
    expect(bearerMissing.code).toBe(1); expect(bearerMissing.text).toContain('CRON_SECRET'); expect(bearerMissing.text).not.toContain(INTERNAL)
    const internalMissing = await noNet('orders-confirm-sweep', appRoot(`NEXTAUTH_URL=${STAGING}\nCRON_SECRET=${BEARER}\n`))
    expect(internalMissing.code).toBe(1); expect(internalMissing.text).toContain('INTERNAL_CRON_TOKEN'); expect(internalMissing.text).not.toContain(BEARER)
    const blank = await noNet('orders-confirm-sweep', appRoot(`NEXTAUTH_URL=${STAGING}\nINTERNAL_CRON_TOKEN=   \n`))
    expect(blank.code).toBe(1); expect(blank.text).toContain('INTERNAL_CRON_TOKEN')
    const root = appRoot(`NEXTAUTH_URL=${STAGING}\nINTERNAL_CRON_TOKEN=abc defé\n`)
    const bad = await noNet('orders-confirm-sweep', root)
    expect(bad.code).toBe(1); expect(bad.text).toContain('INTERNAL_CRON_TOKEN'); expect(bad.text).not.toContain('abc def')
    expect(existsSync(join(root, 'tmp', 'cron-locks'))).toBe(false)
  })
})

// ═══ 8. logs: no secret, no personal data (regression guard) ═════════════════════
describe('R122 — logs hold reasons only: no token, e-mail, id or body', () => {
  const PII = ['jane.doe@example.com', '9f1c2d3e-aaaa-bbbb-cccc-1234567890ab', 'cus_ABC123', '+33612345678']
  it('whatever the server answers, whatever the failure, nothing personal reaches the log or the state file', async () => {
    const body = JSON.stringify({ ok: true, error: PII[0], id: PII[1], customer: PII[2], phone: PII[3], orders: [{ email: PII[0] }] })
    for (const [st, b] of [[200, body], [401, body], [403, body], [404, body], [500, body], [200, '<html>' + body + '</html>']] as const) {
      const root = appRoot(); reply = { status: st, body: b }
      const r = await go('creator-payouts', root)
      const state = existsSync(join(root, 'tmp', 'cron-state', 'creator-payouts.json')) ? readFileSync(join(root, 'tmp', 'cron-state', 'creator-payouts.json'), 'utf8') : ''
      for (const bad of [...PII, INTERNAL, BEARER]) { expect(r.text, `${st} ${bad}`).not.toContain(bad); expect(state).not.toContain(bad) }
    }
    reply = { status: 200, body: '{"ok":true}' }
    const rej = await go('creator-payouts', appRoot(), { fetchImpl: (() => Promise.reject(Object.assign(new Error(`connect ECONNREFUSED ${PII[0]} ${INTERNAL}`), { name: 'TypeError' }))) as never })
    expect(rej.code).toBe(1)
    for (const bad of [...PII, INTERNAL]) expect(rej.text).not.toContain(bad)
  })
})

// ═══ 9. docs ═══════════════════════════════════════════════════════════════════
describe('R122 — docs/ops/crons.md §6 describes the hardened procedure', () => {
  const doc = read('docs/ops/crons.md')
  const sec = doc.slice(doc.indexOf('## 6. Ordonnanceur cPanel'))
  it('has the enable-file procedure, the heartbeat line, mark wrapping, log creation and rollback', () => {
    for (const k of ['enabled-tasks', 'founder-authorised', 'since=', 'heartbeat', 'cpanel-run.js mark', 'umask 077; touch', 'Retour arrière', 'workflow_dispatch', 'sendOnce', 'onboarding-nudges']) expect(sec, k).toContain(k)
  })
  it('every crontab line runs a known task (or heartbeat/mark), with a log redirection except the heartbeat line', () => {
    const lines = sec.split('\n').filter((l) => /^\S.*cpanel-run\.js (\S+)/.test(l) && /^[\d*,/]+ /.test(l))
    const names = lines.map((l) => (l.match(/cpanel-run\.js (\S+)/) as RegExpMatchArray)[1])
    for (const t of ALL) expect(names, t).toContain(t)
    expect(names).toContain('heartbeat')
    for (const l of lines) {
      const n = (l.match(/cpanel-run\.js (\S+)/) as RegExpMatchArray)[1]
      expect([...ALL, 'heartbeat', 'mark'], n).toContain(n)
      if (n !== 'heartbeat') expect(l, n).toMatch(/>> \/home\/deyi0010\/logs\/cron-[a-z-]+\.log 2>&1/)
    }
    const hb = lines.find((l) => l.includes('cpanel-run.js heartbeat')) as string
    expect(hb).toContain('> /dev/null')
    expect(hb).not.toContain('2>&1')
  })
})
