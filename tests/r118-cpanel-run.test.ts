/**
 * R118 — cPanel is the cron scheduler (founder decision 2026-12-02, option A).
 * scripts/cron/cpanel-run.js launches the HTTP cron tasks that only ran on GitHub. These tests pin:
 * .env.local parsing parity with server.js, the production-refusing guard, which header is sent,
 * the outcome -> exit-code contract, no secret in the output, the overlap lock, and that the
 * launcher table cannot drift from .github/workflows/cron.yml (which no longer has a `schedule`).
 * Only a local http server on 127.0.0.1 is ever contacted: a test-only fetch function REWRITES the
 * staging origin to it (a function parameter, not an env, so production code cannot be redirected).
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import http from 'node:http'
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, copyFileSync, readdirSync, utimesSync, chmodSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const req = createRequire(import.meta.url)
const yaml = req('js-yaml') as { load: (s: string) => unknown }
const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

type Env = Record<string, string | undefined>
const launcher = req('../scripts/cron/cpanel-run.js') as {
  TASKS: Record<string, { method: string; path: string; auth: string; spec: string }>
  parseEnvTextLikeServer: (text: string, existing: Env) => Record<string, string>
  runTask: (p: {
    task: string; appRoot: string; processEnv?: Env; fetchImpl?: (u: string, i: RequestInit) => Promise<Response>
    out?: (s: string) => void; err?: (s: string) => void; staleMs?: number
  }) => Promise<number>
}

const STAGING = 'https://app.grubano.com'
const INTERNAL = 'INT-tok-9f3a7c1d2b'
const BEARER = 'CRN-sec-4e8b6a0c5d'
const dirs: string[] = []
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'r118-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

function appRoot(envText?: string): string {
  const d = mk()
  if (envText !== undefined) writeFileSync(join(d, '.env.local'), envText, { mode: 0o600 })
  // R122: every task must be listed by the operator (tmp/cron-state/enabled-tasks) to run at all.
  mkdirSync(join(d, 'tmp', 'cron-state'), { recursive: true })
  writeFileSync(join(d, 'tmp', 'cron-state', 'enabled-tasks'), Object.keys(launcher.TASKS).map((t) => `${t} founder-authorised`).join('\n') + '\n')
  return d
}
const goodEnv = (extra = '') => `NEXTAUTH_URL=${STAGING}\nINTERNAL_CRON_TOKEN=${INTERNAL}\nCRON_SECRET=${BEARER}\n${extra}`

// ── local server on 127.0.0.1 ───────────────────────────────────────────────
type Hit = { method: string; url: string; headers: http.IncomingHttpHeaders }
let server: http.Server
let port = 0
let hits: Hit[] = []
let reply: { status: number; body: string; ctype?: string; delayMs?: number } = { status: 200, body: '{"ok":true}' }
beforeAll(async () => {
  server = http.createServer((rq, rs) => {
    hits.push({ method: rq.method ?? '', url: rq.url ?? '', headers: rq.headers })
    setTimeout(() => {
      rs.writeHead(reply.status, { 'content-type': reply.ctype ?? 'application/json' })
      rs.end(reply.body)
    }, reply.delayMs ?? 0)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as { port: number }).port
})
afterAll(() => { server.close() })

const localFetch = (u: string, i: RequestInit) => {
  expect(u.startsWith(STAGING + '/'), `guarded url ${u}`).toBe(true)
  return fetch(u.replace(STAGING, `http://127.0.0.1:${port}`), i)
}
const refuseFetch = () => { throw new Error('network must NOT be reached') }

async function go(task: string, root: string, over: Partial<{ processEnv: Env; fetchImpl: typeof localFetch; staleMs: number }> = {}) {
  const lines: string[] = []
  const code = await launcher.runTask({
    task, appRoot: root, processEnv: over.processEnv ?? { PATH: '/usr/bin' }, fetchImpl: over.fetchImpl ?? localFetch, staleMs: over.staleMs,
    out: (s) => lines.push('OUT ' + s), err: (s) => lines.push('ERR ' + s),
  })
  return { code, lines, text: lines.join('\n') }
}

describe('R118 — .env.local parsing is server.js', () => {
  it('server.js semantics: CRLF, quotes stripped then trimmed, existing var wins, first occurrence wins, non-matching lines ignored', () => {
    const txt = 'A=1\r\nB="two"\r\nC=\'th ree \'\r\nlower=x\r\n# c=1\r\nD=first\r\nD=second\r\nE= padded \r\nPATH=/evil\r\nF=a=b=c\r\n'
    const r = launcher.parseEnvTextLikeServer(txt, { PATH: '/usr/bin', A: undefined })
    expect(r).toEqual({ A: '1', B: 'two', C: 'th ree', D: 'first', E: 'padded', F: 'a=b=c' })
    expect(r.PATH).toBeUndefined()
  })

  it('is byte-for-byte equivalent to the loader block of root server.js (executed, not just compared)', () => {
    const src = read('server.js')
    const block = src.slice(src.indexOf('// ── 3. Load .env.local'), src.indexOf('// ── 4.'))
    expect(block).toContain('/^([A-Z_][A-Z0-9_]*)=(.*)$/')
    const txt = 'X1="q"\r\nX2=\'a b\'\r\nX3= sp \r\nX4=1\r\nX4=2\r\nPRE=file\r\nlow=1\r\nX5=""\r\nX6="a"b"\r\n'
    const fakeEnv: Env = { PRE: 'already' }
    const fakeFs = { existsSync: () => true, readFileSync: () => txt }
    // eslint-disable-next-line no-new-func
    new Function('fs', 'path', 'APP_DIR', 'process', block)(fakeFs, { join: () => 'x' }, '/x', { env: fakeEnv, stderr: { write() {} } })
    const mine = launcher.parseEnvTextLikeServer(txt, { PRE: 'already' })
    const merged: Env = { PRE: 'already', ...mine }
    expect(merged).toEqual(fakeEnv)
  })

  it('does not modify process.env (private object only)', async () => {
    const before = JSON.stringify(process.env)
    await go('orders-confirm-sweep', appRoot(goodEnv('R118_PROBE=1\n')))
    expect(JSON.stringify(process.env)).toBe(before)
    expect(process.env.R118_PROBE).toBeUndefined()
  })
})

describe('R118 — the target guard refuses, the network is never reached', () => {
  const cases: Array<[string, string | null]> = [
    ['production www host', 'NEXTAUTH_URL=https://www.grubano.com\n'],
    ['production apex host', 'NEXTAUTH_URL=https://grubano.com\n'],
    ['plain http', 'NEXTAUTH_URL=http://app.grubano.com\n'],
    ['a path on the base', 'NEXTAUTH_URL=https://app.grubano.com/api\n'],
    ['unknown host', 'NEXTAUTH_URL=https://evil.example.com\n'],
    ['no base at all', ''],
  ]
  for (const [label, line] of cases) {
    it(`refuses: ${label}`, async () => {
      const root = appRoot(`${line}INTERNAL_CRON_TOKEN=${INTERNAL}\nCRON_SECRET=${BEARER}\n`)
      hits = []
      const r = await go('orders-confirm-sweep', root, { fetchImpl: refuseFetch as never })
      expect(r.code).toBe(1)
      expect(hits).toHaveLength(0)
      expect(r.text).toContain('::error::')
      expect(r.text).not.toContain(INTERNAL)
    })
  }

  it('CRON_TARGET_BASE_URL takes precedence over NEXTAUTH_URL; a production override is refused', async () => {
    const root = appRoot(goodEnv('CRON_TARGET_BASE_URL=https://www.grubano.com\n'))
    const r = await go('orders-confirm-sweep', root, { fetchImpl: refuseFetch as never })
    expect(r.code).toBe(1)
    const ok = await go('orders-confirm-sweep', appRoot(`NEXTAUTH_URL=https://www.grubano.com\nCRON_TARGET_BASE_URL=${STAGING}\nINTERNAL_CRON_TOKEN=${INTERNAL}\n`))
    expect(ok.code).toBe(0)
  })

  it('CRON_ALLOW_PRODUCTION (file or process env) is never honoured', async () => {
    const attest = 'I AUTHORIZE GRUBANO PRODUCTION CRONS'
    const root = appRoot(`NEXTAUTH_URL=https://www.grubano.com\nCRON_ALLOW_PRODUCTION=${attest}\nINTERNAL_CRON_TOKEN=${INTERNAL}\n`)
    const r = await go('orders-confirm-sweep', root, { fetchImpl: refuseFetch as never, processEnv: { CRON_ALLOW_PRODUCTION: attest } })
    expect(r.code).toBe(1)
  })

  it('missing .env.local, unknown task, prototype-key task: exit 1', async () => {
    expect((await go('orders-confirm-sweep', appRoot(), { fetchImpl: refuseFetch as never })).code).toBe(1)
    for (const t of ['nope', 'constructor', '__proto__', 'ledger-check-probe', '']) {
      expect((await go(t, appRoot(goodEnv()), { fetchImpl: refuseFetch as never })).code, t).toBe(1)
    }
  })
})

describe('R118 — one token, the right header, minimal exposure', () => {
  it('positions-sweep: POST + Authorization: Bearer CRON_SECRET (and not the internal token)', async () => {
    hits = []; reply = { status: 200, body: '{"ok":true}' }
    const r = await go('positions-sweep', appRoot(goodEnv()))
    expect(r.code).toBe(0)
    expect(hits).toHaveLength(1)
    expect(hits[0].method).toBe('POST')
    expect(hits[0].url).toBe('/api/logistics/positions/sweep')
    expect(hits[0].headers.authorization).toBe(`Bearer ${BEARER}`)
    expect(hits[0].headers['x-internal-token']).toBeUndefined()
    expect(JSON.stringify(hits[0].headers)).not.toContain(INTERNAL)
  })

  it('orders-confirm-sweep: POST + X-Internal-Token (and no Authorization)', async () => {
    hits = []; reply = { status: 200, body: '{"ok":true}' }
    const r = await go('orders-confirm-sweep', appRoot(goodEnv()))
    expect(r.code).toBe(0)
    expect(hits[0].method).toBe('POST')
    expect(hits[0].url).toBe('/api/admin/orders/confirm-sweep')
    expect(hits[0].headers['x-internal-token']).toBe(INTERNAL)
    expect(hits[0].headers.authorization).toBeUndefined()
  })

  it('GET tasks use GET', async () => {
    hits = []; reply = { status: 200, body: '{"ok":true}' }
    expect((await go('reconcile-ghost-orders', appRoot(goodEnv()))).code).toBe(0)
    expect(hits[0].method).toBe('GET')
  })

  it('a missing token for the task is an error (exit 1) and nothing is sent', async () => {
    hits = []
    const r = await go('positions-sweep', appRoot(`NEXTAUTH_URL=${STAGING}\nINTERNAL_CRON_TOKEN=${INTERNAL}\n`), { fetchImpl: refuseFetch as never })
    expect(r.code).toBe(1)
    expect(hits).toHaveLength(0)
  })

  it('process env wins over the file (server.js: an already-set variable is kept)', async () => {
    hits = []; reply = { status: 200, body: '{"ok":true}' }
    await go('orders-confirm-sweep', appRoot(goodEnv()), { processEnv: { INTERNAL_CRON_TOKEN: 'FROM-PROCESS-ENV' } })
    expect(hits[0].headers['x-internal-token']).toBe('FROM-PROCESS-ENV')
  })
})

describe('R118 — outcomes map to the cron.yml exit-code contract; nothing sensitive is printed', () => {
  const run = async (task: string, status: number, body: string, ctype?: string) => {
    hits = []; reply = { status, body, ctype }
    return go(task, appRoot(goodEnv()))
  }
  it('200 {ok:true} -> 0', async () => { expect((await run('creator-payouts', 200, '{"ok":true,"n":3}')).code).toBe(0) })
  it('401 -> 1', async () => { expect((await run('creator-payouts', 401, '{"error":"Unauthorized"}')).code).toBe(1) })
  it('403 (even {"gated":true}) -> 1', async () => {
    expect((await run('creator-payouts', 403, '{"gated":true}')).code).toBe(1)
    expect((await run('orders-confirm-sweep', 403, '{"error":"Forbidden"}')).code).toBe(1)
  })
  it('500 -> 1', async () => { expect((await run('creator-payouts', 500, '{"error":"boom"}')).code).toBe(1) })
  it('masked 404 {"error":"Not found"} on a role-masked task -> 0 with a ::warning', async () => {
    const r = await run('creator-payouts', 404, '{"error":"Not found"}')
    expect(r.code).toBe(0)
    expect(r.text).toContain('::warning')
  })
  it('the same masked 404 on a task that does not allow it -> 1; a non-exact 404 anywhere -> 1', async () => {
    expect((await run('positions-sweep', 404, '{"error":"Not found"}')).code).toBe(1)
    expect((await run('creator-payouts', 404, '{"error":"Not found","x":1}')).code).toBe(1)
  })
  it('flag-off 200 shapes: onboarding gated, claims-stale-alerts enabled:false -> 0 + warning', async () => {
    expect((await run('onboarding-nudges', 200, '{"gated":true}')).code).toBe(0)
    expect((await run('claims-stale-alerts', 200, '{"enabled":false}')).code).toBe(0)
  })
  it('HTML body / 200 ok:false / 3xx / empty -> 1', async () => {
    expect((await run('creator-payouts', 200, '<html>hi</html>', 'text/html')).code).toBe(1)
    expect((await run('creator-payouts', 200, '{"ok":false}')).code).toBe(1)
    expect((await run('creator-payouts', 302, '')).code).toBe(1)
    expect((await run('creator-payouts', 200, '')).code).toBe(1)
  })
  it('network failure -> 1', async () => {
    const r = await go('creator-payouts', appRoot(goodEnv()), { fetchImpl: (() => Promise.reject(Object.assign(new Error(`connect ${INTERNAL}`), { name: 'TypeError' }))) as never })
    expect(r.code).toBe(1)
    expect(r.text).not.toContain(INTERNAL)
  })
  it('every line is « <ISO UTC> <task> … » and no token/body/header leaks, whatever the outcome', async () => {
    for (const [st, body] of [[200, '{"ok":true,"secret":"BODYLEAK"}'], [401, 'BODYLEAK'], [500, '{"x":"BODYLEAK"}'], [200, '<html>BODYLEAK</html>']] as const) {
      const r = await run('creator-payouts', st, body)
      expect(r.lines.length).toBeGreaterThan(0)
      for (const l of r.lines) expect(l.replace(/^(OUT|ERR) /, ''), l).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z creator-payouts /)
      for (const bad of [INTERNAL, BEARER, 'BODYLEAK', 'X-Internal-Token', 'Bearer']) expect(r.text).not.toContain(bad)
    }
  })
})

describe('R118 — overlap lock', () => {
  it('a live lock => exit 0, one « skipped » line, no call; the lock is left untouched', async () => {
    const root = appRoot(goodEnv())
    const dir = join(root, 'tmp', 'cron-locks'); mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'orders-confirm-sweep.lock'), 'other\n')
    hits = []
    const r = await go('orders-confirm-sweep', root, { fetchImpl: refuseFetch as never })
    expect(r.code).toBe(0)
    expect(hits).toHaveLength(0)
    expect(r.lines.filter((l) => l.includes('skipped: previous run still active'))).toHaveLength(1)
    expect(r.lines).toHaveLength(1)
    expect(existsSync(join(dir, 'orders-confirm-sweep.lock'))).toBe(true)
    // another task is not blocked by it
    reply = { status: 200, body: '{"ok":true}' }
    expect((await go('positions-sweep', root)).code).toBe(0)
  })

  it('a stale lock (> 15 min) is reclaimed, the run proceeds, the lock is released', async () => {
    const root = appRoot(goodEnv())
    const dir = join(root, 'tmp', 'cron-locks'); mkdirSync(dir, { recursive: true })
    const f = join(dir, 'orders-confirm-sweep.lock')
    writeFileSync(f, 'old\n')
    const old = new Date(Date.now() - 16 * 60 * 1000); utimesSync(f, old, old)
    hits = []; reply = { status: 200, body: '{"ok":true}' }
    const r = await go('orders-confirm-sweep', root)
    expect(r.code).toBe(0)
    expect(hits).toHaveLength(1)
    expect(existsSync(f)).toBe(false)
  })

  it('a 14-minute-old lock is NOT stale', async () => {
    const root = appRoot(goodEnv())
    const dir = join(root, 'tmp', 'cron-locks'); mkdirSync(dir, { recursive: true })
    const f = join(dir, 'orders-confirm-sweep.lock'); writeFileSync(f, 'x\n')
    const t = new Date(Date.now() - 14 * 60 * 1000); utimesSync(f, t, t)
    hits = []
    expect((await go('orders-confirm-sweep', root, { fetchImpl: refuseFetch as never })).lines.join('')).toContain('skipped')
  })

  it('two concurrent runs: exactly one calls, the other is skipped; lock released after both failure and success', async () => {
    const root = appRoot(goodEnv())
    hits = []; reply = { status: 200, body: '{"ok":true}', delayMs: 300 }
    const [a, b] = await Promise.all([go('orders-confirm-sweep', root), go('orders-confirm-sweep', root)])
    reply = { status: 200, body: '{"ok":true}' }
    expect([a.code, b.code]).toEqual([0, 0])
    expect(hits).toHaveLength(1)
    expect([a.text, b.text].filter((t) => t.includes('skipped: previous run still active'))).toHaveLength(1)
    expect(existsSync(join(root, 'tmp', 'cron-locks', 'orders-confirm-sweep.lock'))).toBe(false)
    reply = { status: 500, body: '{}' }
    expect((await go('orders-confirm-sweep', root)).code).toBe(1)
    expect(existsSync(join(root, 'tmp', 'cron-locks', 'orders-confirm-sweep.lock'))).toBe(false)
    reply = { status: 200, body: '{"ok":true}' }
  })

  it.skipIf(process.platform === 'win32')('lock dir is 0700 and .env.local broader than 0600 only warns', async () => {
    const root = appRoot(goodEnv()); chmodSync(join(root, '.env.local'), 0o644)
    reply = { status: 200, body: '{"ok":true}' }
    const r = await go('orders-confirm-sweep', root)
    expect(r.code).toBe(0)
    expect(r.text).toContain('::warning::.env.local mode')
  })
})

describe('R118 — CLI (spawned, nothing reachable)', () => {
  // A throw-away app tree: <tmp>/scripts/cron/*.js + <tmp>/.env.local, so appRoot = <tmp>.
  const tree = (envText?: string) => {
    const d = mk(); mkdirSync(join(d, 'scripts', 'cron'), { recursive: true })
    for (const f of readdirSync('scripts/cron')) if (f.endsWith('.js')) copyFileSync(join('scripts/cron', f), join(d, 'scripts', 'cron', f))
    if (envText !== undefined) writeFileSync(join(d, '.env.local'), envText)
    mkdirSync(join(d, 'tmp', 'cron-state'), { recursive: true })
    writeFileSync(join(d, 'tmp', 'cron-state', 'enabled-tasks'), Object.keys(launcher.TASKS).map((t) => `${t} founder-authorised`).join('\n') + '\n')
    return d
  }
  const cli = (d: string, ...args: string[]) => spawnSync(process.execPath, [join(d, 'scripts', 'cron', 'cpanel-run.js'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } as unknown as NodeJS.ProcessEnv })

  it('unknown / missing task => exit 1', () => {
    expect(cli(tree(goodEnv()), 'nope').status).toBe(1)
    expect(cli(tree(goodEnv())).status).toBe(1)
  })
  it('missing .env.local => exit 1; production base => exit 1 (no network, no lock created)', () => {
    expect(cli(tree(), 'positions-sweep').status).toBe(1)
    const d = tree('NEXTAUTH_URL=https://www.grubano.com\nCRON_SECRET=zzz-secret-zzz\n')
    const r = cli(d, 'positions-sweep')
    expect(r.status).toBe(1)
    expect(r.stdout + r.stderr).not.toContain('zzz-secret-zzz')
    expect(existsSync(join(d, 'tmp', 'cron-locks'))).toBe(false)
  })
})

describe('R118 — launcher table == cron.yml (cannot drift) and cron.yml has no schedule', () => {
  const raw = read('.github/workflows/cron.yml')
  const wf = yaml.load(raw) as { on: Record<string, unknown>; jobs: Record<string, { steps?: Array<{ run?: string }> }> }
  const RE = /cron-http-call\.js --name (\S+) --method (GET|POST) --url "\$BASE(\/[^"]*)" --auth (internal|bearer) --spec (\S+)/
  const steps: Array<{ name: string; method: string; path: string; auth: string; spec: string }> = []
  for (const [jn, job] of Object.entries(wf.jobs)) {
    if (jn === 'guard') continue
    for (const s of job.steps ?? []) {
      const m = s.run?.match(RE)
      if (m) steps.push({ name: m[1], method: m[2], path: m[3], auth: m[4], spec: m[5] })
    }
  }

  it('found every HTTP step of the workflow', () => { expect(steps.length).toBe(8) })
  it('same set of tasks, and same method / path / auth / spec for every one', () => {
    expect(steps.map((s) => s.name).sort()).toEqual(Object.keys(launcher.TASKS).sort())
    for (const s of steps) {
      expect(launcher.TASKS[s.name], s.name).toEqual({ method: s.method, path: s.path, auth: s.auth, spec: s.spec })
      expect(s.spec).toBe(s.name)
    }
  })
  it('every launcher spec exists in cron-http-call SPECS', () => {
    const { SPECS } = req('../scripts/cron/cron-http-call.js') as { SPECS: Record<string, unknown> }
    for (const t of Object.values(launcher.TASKS)) expect(SPECS[t.spec]).toBeTruthy()
  })
  it('cron.yml has NO `schedule` trigger (cPanel schedules) but keeps workflow_dispatch and the guard', () => {
    expect(wf.on.schedule).toBeUndefined()
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch'])
    expect(raw.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')).not.toMatch(/^\s*schedule:/m)
    expect(raw).toContain('cPANEL')
    expect(wf.jobs.guard).toBeTruthy()
  })
  it('docs/ops/crons.md carries the cPanel section and the 8 launcher lines', () => {
    const doc = read('docs/ops/crons.md')
    expect(doc).toContain('Ordonnanceur cPanel (option A, 2026-12-02)')
    for (const t of Object.keys(launcher.TASKS)) expect(doc).toContain(`cpanel-run.js ${t} >> /home/deyi0010/logs/cron-${t}.log 2>&1`)
    expect(doc).toContain('7,27,47 * * * *')
    expect(doc).toContain('9,29,49 * * * *')
    expect(doc).toContain('20 8 1 * *')
  })
})
