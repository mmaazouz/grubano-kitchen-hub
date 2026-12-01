/**
 * R107 — cron.yml used to be GREEN whatever the server answered (`curl` without --fail, `node X.js || echo`).
 * Observed 2026-12-01: creator-earnings 404, invoices 409, creator-payouts 404, franchise-settlements 404, all green.
 * These tests pin the new contract: cron-outcome.js classifies, cron-http-call.js calls (and re-validates the target),
 * cron-step.js turns exit codes 0/3/4 green and everything else red, and cron.yml has no way left to swallow a failure.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const req = createRequire(import.meta.url)
const yaml = req('js-yaml') as { load: (s: string) => unknown }
const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

type Kind = 'ok' | 'disabled' | 'blocked' | 'error'
const outcome = req('../scripts/cron/cron-outcome.js') as {
  EXIT_OK: number; EXIT_ERROR: number; EXIT_DISABLED: number; EXIT_BLOCKED: number
  classifyOutcome: (r: { status: unknown; body?: unknown }, spec: unknown) => { kind: Kind; reason: string }
  exitCodeFor: (k: string) => number
}
const caller = req('../scripts/cron/cron-http-call.js') as {
  SPECS: Record<string, unknown>
  run: (p: { argv: string[]; env: Record<string, string | undefined>; fetchImpl?: unknown; out?: (s: string) => void; err?: (s: string) => void }) => Promise<number>
}
const step = req('../scripts/cron/cron-step.js') as {
  decide: (label: string, status: number | null, signal?: string) => { code: number; message: string | null }
  main: (argv: string[]) => number
}

const kindOf = (spec: string, status: number, body?: unknown) =>
  outcome.classifyOutcome({ status, body }, caller.SPECS[spec]).kind

describe('R107 — exit codes are documented and distinct', () => {
  it('0 / 1 / 3 / 4', () => {
    expect([outcome.EXIT_OK, outcome.EXIT_ERROR, outcome.EXIT_DISABLED, outcome.EXIT_BLOCKED]).toEqual([0, 1, 3, 4])
    expect(['ok', 'error', 'disabled', 'blocked'].map(outcome.exitCodeFor)).toEqual([0, 1, 3, 4])
    expect(outcome.exitCodeFor('anything-else')).toBe(1)
  })
})

describe('R107 — classifyOutcome, every endpoint', () => {
  const plainOk = ['positions-sweep', 'orders-confirm-sweep', 'reconcile-ghost-orders', 'claims-reconcile-refunds']
  for (const s of plainOk) {
    it(`${s}: 200 is ok; 404/409/401/403/429/500 are ERRORS (no disabled/blocked shape exists)`, () => {
      expect(kindOf(s, 200, '{"ok":true}')).toBe('ok')
      for (const st of [400, 401, 403, 404, 409, 429, 500, 502]) expect(kindOf(s, st, '{"gated":true}'), `${s} ${st}`).toBe('error')
    })
  }

  for (const s of ['creator-payouts', 'franchise-settlements']) {
    it(`${s}: 200 ok · 404 EXACT {"error":"Not found"} disabled · EVERY 403 (gated included) = ERROR (founder rules 2026-12-01)`, () => {
      expect(kindOf(s, 200, '{"ok":true}')).toBe('ok')
      expect(kindOf(s, 404, '{"error":"Not found"}')).toBe('disabled')
      expect(kindOf(s, 403, '{"error":"x","gated":true}')).toBe('error')
      expect(kindOf(s, 403, '{"gated":true}')).toBe('error')
      expect(kindOf(s, 403, '{"error":"Forbidden"}')).toBe('error')
      expect(kindOf(s, 403, '{"gated":false}')).toBe('error')
      expect(kindOf(s, 403, '')).toBe('error')
      expect(kindOf(s, 404, '<html>404</html>')).toBe('error')   // route not deployed ≠ flag off
      for (const st of [401, 429, 500, 400]) expect(kindOf(s, st, '{"gated":true}'), `${s} ${st}`).toBe('error')
    })
  }

  it('onboarding-nudges: 200 ok, 200 {gated:true} disabled, everything else error', () => {
    expect(kindOf('onboarding-nudges', 200, '{"ok":true,"sent":0}')).toBe('ok')
    expect(kindOf('onboarding-nudges', 200, '{"gated":true}')).toBe('disabled')
    for (const st of [401, 403, 404, 429, 500]) expect(kindOf('onboarding-nudges', st, '{"gated":true}')).toBe('error')
  })

  it('claims-stale-alerts: 200 ok, 200 {enabled:false} disabled', () => {
    expect(kindOf('claims-stale-alerts', 200, '{"ok":true,"overdue":0}')).toBe('ok')
    expect(kindOf('claims-stale-alerts', 200, '{"enabled":false}')).toBe('disabled')
    expect(kindOf('claims-stale-alerts', 401, '{"enabled":false}')).toBe('error')
  })

  it('creator-earnings-mature: 404 {"error":"Not found"} is disabled (3), a bare 404 is an error', () => {
    expect(kindOf('creator-earnings-mature', 200, '{"ok":true}')).toBe('ok')
    expect(kindOf('creator-earnings-mature', 404, '{"error":"Not found"}')).toBe('disabled')
    expect(kindOf('creator-earnings-mature', 404, 'Not Found')).toBe('error')
    expect(kindOf('creator-earnings-mature', 403, '{"gated":true}')).toBe('error')
  })

  it('invoices-generate: 409 legal_identity_incomplete is blocked (4); any other 409 is an error', () => {
    expect(kindOf('invoices-generate', 200, '{"invoices":[]}')).toBe('ok')
    expect(kindOf('invoices-generate', 409, '{"code":"legal_identity_incomplete"}')).toBe('blocked')
    expect(kindOf('invoices-generate', 409, '{"code":"something_else"}')).toBe('error')
    expect(kindOf('invoices-generate', 409, '')).toBe('error')
    expect(kindOf('invoices-generate', 404, '{"error":"Not found"}')).toBe('error')
  })

  it('no status (network error) and a parsed-object body both behave', () => {
    expect(outcome.classifyOutcome({ status: null }, caller.SPECS['positions-sweep']).kind).toBe('error')
    expect(outcome.classifyOutcome({ status: undefined, body: '' }, caller.SPECS['positions-sweep']).kind).toBe('error')
    expect(outcome.classifyOutcome({ status: 404, body: { error: 'Not found' } }, caller.SPECS['creator-payouts']).kind).toBe('disabled')
  })

  it('the reason never contains the body', () => {
    const r = outcome.classifyOutcome({ status: 500, body: 'SECRET-BODY-xyz' }, caller.SPECS['positions-sweep'])
    expect(r.reason).not.toContain('SECRET')
  })
})

describe('R107 review (P2) — a 200 is ok only with a JSON OBJECT body carrying the route marker', () => {
  const markerSpecs = ['positions-sweep', 'orders-confirm-sweep', 'creator-payouts', 'onboarding-nudges', 'reconcile-ghost-orders', 'claims-stale-alerts', 'claims-reconcile-refunds', 'franchise-settlements', 'creator-earnings-mature']
  const crafted = ['<html>OK</html>', 'not json', '', '[]', '[{"ok":true}]', '"ok"', 'null', '{}', '{"ok":"true"}', '{"ok":1}', '{"ok":false}']
  for (const s of markerSpecs) {
    it(`${s}: HTML / non-JSON / empty / array / missing or non-boolean marker on a 200 → error`, () => {
      expect(kindOf(s, 200, '{"ok":true}')).toBe('ok')
      for (const b of crafted) expect(kindOf(s, 200, b), `${s} ${JSON.stringify(b)}`).toBe('error')
    })
  }
  it('gated must be STRICTLY boolean true: 200 {gated:"true"} is not disabled (and, lacking ok:true, not ok)', () => {
    expect(kindOf('onboarding-nudges', 200, '{"gated":"true"}')).toBe('error')
    expect(kindOf('onboarding-nudges', 200, '{"ok":true,"gated":true}')).toBe('disabled')
    expect(kindOf('creator-payouts', 403, '{"gated":"true"}')).toBe('error')
    expect(kindOf('claims-stale-alerts', 200, '{"enabled":"false"}')).toBe('error')
  })
  it('invoices-generate needs the invoices array; ledger-check needs a JSON object', () => {
    for (const b of ['<html/>', '[]', '{}', '{"invoices":"x"}', 'x']) expect(kindOf('invoices-generate', 200, b), b).toBe('error')
    expect(kindOf('invoices-generate', 200, '{"invoices":[{"number":"F1"}]}')).toBe('ok')
    for (const b of ['<html/>', '[]', 'x', '']) expect(kindOf('ledger-check', 200, b), b).toBe('error')
    expect(kindOf('ledger-check', 200, '{"ok":false}')).toBe('ok')
  })
  it('the error reason says the body was wrong, without echoing it', () => {
    const r = outcome.classifyOutcome({ status: 200, body: '<html>LEAK</html>' }, caller.SPECS['positions-sweep'])
    expect(r.kind).toBe('error')
    expect(r.reason).toContain('without the expected JSON success body')
    expect(r.reason).not.toContain('LEAK')
  })
})

describe('R107 — cron-http-call.js (injectable fetch/env)', () => {
  const STAGING = 'https://app.grubano.com'
  const call = async (over: { argv?: string[]; env?: Record<string, string>; fetchImpl?: unknown }) => {
    const out: string[] = []
    const err: string[] = []
    const code = await caller.run({
      argv: over.argv ?? ['--name', 'x', '--method', 'POST', '--url', `${STAGING}/api/admin/claims/reconcile-refunds`, '--auth', 'internal', '--spec', 'claims-reconcile-refunds'],
      env: { BASE: STAGING, TOK: 'tok-SECRET-123', CRON_SECRET: 'cs-SECRET-456', ...(over.env ?? {}) },
      fetchImpl: over.fetchImpl,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const respond = (status: number, body: string) => async () => ({ status, text: async () => body })

  it('success → 0, one line, no body, no token', async () => {
    const r = await call({ fetchImpl: respond(200, '{"ok":true,"leak":"BODY-LEAK"}') })
    expect(r.code).toBe(0)
    expect(r.out).toBe('x → HTTP 200 (ok: status 200 with ok=true)')
    expect(r.out + r.err).not.toMatch(/BODY-LEAK|SECRET/)
  })

  it('sends the internal header / the bearer header, and never follows redirects', async () => {
    let seen: { url: string; init: { headers: Record<string, string>; redirect: string; method: string } } | null = null
    const f = async (url: string, init: { headers: Record<string, string>; redirect: string; method: string }) => { seen = { url, init }; return { status: 200, text: async () => '{"ok":true}' } }
    await call({ fetchImpl: f })
    expect(seen!.init.headers['X-Internal-Token']).toBe('tok-SECRET-123')
    expect(seen!.init.redirect).toBe('manual')
    await call({ argv: ['--name', 'p', '--method', 'POST', '--url', `${STAGING}/api/logistics/positions/sweep`, '--auth', 'bearer', '--spec', 'positions-sweep'], fetchImpl: f })
    expect(seen!.init.headers.Authorization).toBe('Bearer cs-SECRET-456')
    expect(seen!.init.headers['X-Internal-Token']).toBeUndefined()
  })

  it('disabled → 3, blocked → 4, 401 / 403 / 429 / 500 / redirect → 1', async () => {
    const dis = await call({ argv: ['--name', 'c', '--method', 'POST', '--url', `${STAGING}/api/admin/creator-payouts/run`, '--auth', 'internal', '--spec', 'creator-payouts'], fetchImpl: respond(404, '{"error":"Not found"}') })
    expect(dis.code).toBe(3)
    expect(dis.out).toMatch(/^::warning title=cron c::c → HTTP 404 \(disabled: .*\)$/)
    const blk = await call({ argv: ['--name', 'i', '--method', 'POST', '--url', `${STAGING}/api/admin/invoices/generate`, '--auth', 'internal', '--spec', 'invoices-generate'], fetchImpl: respond(409, '{"code":"legal_identity_incomplete"}') })
    expect(blk.code).toBe(4)
    expect(blk.out).toMatch(/^::warning title=cron i::i → HTTP 409 \(blocked: .*\)$/)
    for (const [st, body] of [[401, '{}'], [403, '{"error":"no"}'], [403, '{"gated":true}'], [429, '{}'], [500, 'boom'], [302, '']] as const) {
      const r = await call({ fetchImpl: respond(st, body) })
      expect(r.code, String(st)).toBe(1)
      expect(r.out).toContain('error')
    }
  })

  it('network error / timeout → 1, prints neither the message nor the token', async () => {
    const f = async () => { throw Object.assign(new Error('connect ECONNREFUSED with tok-SECRET-123'), { name: 'TypeError' }) }
    const r = await call({ fetchImpl: f })
    expect(r.code).toBe(1)
    expect(r.out + r.err).not.toMatch(/SECRET|ECONNREFUSED/)
  })

  it('REFUSES a production BASE (and an unknown host, an http base) before any fetch', async () => {
    for (const base of ['https://grubano.com', 'https://www.grubano.com', 'https://evil.example.com', 'http://app.grubano.com', '']) {
      let called = false
      const r = await call({
        env: { BASE: base },
        argv: ['--name', 'x', '--method', 'POST', '--url', `${base || STAGING}/api/admin/claims/reconcile-refunds`, '--auth', 'internal', '--spec', 'claims-reconcile-refunds'],
        fetchImpl: async () => { called = true; return { status: 200, text: async () => '{}' } },
      })
      expect(r.code, base).toBe(1)
      expect(called, base).toBe(false)
    }
  })

  it('REFUSES a --url that does not start with the guarded BASE (lookalike host, other host)', async () => {
    for (const url of ['https://evil.example.com/api/x', `${STAGING}.evil.test/api/x`, 'https://business.grubano.com/api/x', `${STAGING}`]) {
      let called = false
      const r = await call({
        argv: ['--name', 'x', '--method', 'POST', '--url', url, '--auth', 'internal', '--spec', 'claims-reconcile-refunds'],
        fetchImpl: async () => { called = true; return { status: 200, text: async () => '{}' } },
      })
      expect(r.code, url).toBe(1)
      expect(called, url).toBe(false)
      expect(r.err).not.toContain('SECRET')
    }
  })

  it('refuses unknown spec, bad method, missing token, missing args', async () => {
    const base = ['--name', 'x', '--method', 'POST', '--url', `${STAGING}/api/a`, '--auth', 'internal']
    expect((await call({ argv: [...base, '--spec', 'nope'], fetchImpl: respond(200, '{}') })).code).toBe(1)
    expect((await call({ argv: ['--name', 'x', '--method', 'DELETE', '--url', `${STAGING}/api/a`, '--auth', 'internal', '--spec', 'positions-sweep'], fetchImpl: respond(200, '{}') })).code).toBe(1)
    expect((await call({ argv: [...base, '--spec', 'positions-sweep'], env: { TOK: '' }, fetchImpl: respond(200, '{}') })).code).toBe(1)
    expect((await call({ argv: ['--name', 'x'], fetchImpl: respond(200, '{}') })).code).toBe(1)
  })

  it('every spec name used in cron.yml exists in SPECS', () => {
    const y = read('.github/workflows/cron.yml')
    const used = Array.from(y.matchAll(/--spec ([a-z-]+)/g)).map((m) => m[1])
    expect(used.length).toBe(8)
    for (const s of used) expect(Object.keys(caller.SPECS), s).toContain(s)
  })
})

describe('R107 — cron-step.js', () => {
  it('decide: 0/3/4 are green, anything else is red', () => {
    expect(step.decide('x', 0).code).toBe(0)
    expect(step.decide('x', 3)).toEqual({ code: 0, message: '::warning title=cron x::x: disabled (feature flag off, exact predefined response) — expected' })
    expect(step.decide('x', 4).message).toBe('::warning title=cron x::x: blocked (documented business code) — expected')
    expect(step.decide('x', 4).code).toBe(0)
    for (const st of [1, 2, 5, 127, 255]) {
      const d = step.decide('x', st)
      expect(d.code, String(st)).toBe(1)
      expect(d.message).toContain('::error title=cron x::')
    }
    expect(step.decide('x', null, 'SIGKILL').code).toBe(1)
  })

  it('main really spawns: a child exiting 3 / 4 passes, 1 / 2 / a missing binary fail', () => {
    const quiet = <T,>(f: () => T): T => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; try { return f() } finally { console.log = l; console.error = e } }
    const n = process.execPath
    expect(quiet(() => step.main(['x', '--', n, '-e', 'process.exit(0)']))).toBe(0)
    expect(quiet(() => step.main(['x', '--', n, '-e', 'process.exit(3)']))).toBe(0)
    expect(quiet(() => step.main(['x', '--', n, '-e', 'process.exit(4)']))).toBe(0)
    expect(quiet(() => step.main(['x', '--', n, '-e', 'process.exit(1)']))).toBe(1)
    expect(quiet(() => step.main(['x', '--', n, '-e', 'process.exit(2)']))).toBe(1)
    expect(quiet(() => step.main(['x', '--', 'definitely-not-a-binary-r107']))).toBe(1)
    expect(quiet(() => step.main(['x']))).toBe(1)
  })

  it('CLI end-to-end: exit code 1 propagates as the process status', () => {
    const r = spawnSync(process.execPath, ['scripts/cron/cron-step.js', 'x', '--', process.execPath, '-e', 'process.exit(1)'], { encoding: 'utf8' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('::error title=cron x::x failed')
    const g = spawnSync(process.execPath, ['scripts/cron/cron-step.js', 'x', '--', process.execPath, '-e', 'process.exit(3)'], { encoding: 'utf8' })
    expect(g.status).toBe(0)
  })
})

describe('R107 — the three scripts exit 3 / 4 for their documented status, 1 otherwise', () => {
  const earn = stripComments(read('scripts/cron/creator-earnings-mature.js'))
  const inv = stripComments(read('scripts/cron/monthly-invoices.js'))
  const probe = stripComments(read('scripts/cron/ledger-check-probe.js'))

  it('creator-earnings-mature: disabled verdict → exitCodeFor("disabled") via cron-outcome, before the generic non-200 → 1', () => {
    expect(earn).toContain('cron-outcome.js')
    expect(earn).toMatch(/verdict\.kind === 'disabled'[\s\S]*process\.exit\(exitCodeFor\('disabled'\)\)/)
    expect(earn.indexOf("exitCodeFor('disabled')")).toBeLessThan(earn.indexOf('res.status !== 200'))
    expect(earn).toContain("SPECS['creator-earnings-mature']")
    // window 300: the error line now escapes the body on one line (JSON.stringify), a few chars longer
    expect(earn).toMatch(/res\.status !== 200[\s\S]{0,300}process\.exit\(1\)/)
  })

  it('monthly-invoices: blocked verdict → exitCodeFor("blocked"), before the generic non-200 → 1', () => {
    expect(inv).toContain('cron-outcome.js')
    expect(inv).toMatch(/verdict\.kind === 'blocked'[\s\S]*process\.exit\(exitCodeFor\('blocked'\)\)/)
    expect(inv.indexOf("exitCodeFor('blocked')")).toBeLessThan(inv.indexOf('res.status !== 200'))
    expect(inv).toContain("SPECS['invoices-generate']")
  })

  it('the spec those scripts use classifies exactly the documented statuses', () => {
    expect(kindOf('creator-earnings-mature', 404, '{"error":"Not found"}')).toBe('disabled')
    expect(kindOf('invoices-generate', 409, '{"code":"legal_identity_incomplete"}')).toBe('blocked')
  })

  it('both scripts load the classifier right after the guard, BEFORE any request, and require verdict ok for success', () => {
    for (const src of [earn, inv]) {
      expect(src.indexOf('cron-outcome.js')).toBeGreaterThan(src.indexOf('assertCronTargetAllowed'))
      expect(src.indexOf('cron-outcome.js')).toBeLessThan(src.indexOf('postJson('))
      expect(src).toContain("verdict.kind !== 'ok'")
    }
  })

  it('ledger-check-probe stays strict: only 200 passes (non-200 → exit 1, no disabled/blocked)', () => {
    expect(probe).toMatch(/res\.status !== 200[\s\S]{0,200}process\.exit\(1\)/)
    expect(probe).not.toContain('cron-outcome')
  })
})

describe('R107 — cron.yml structure: no swallowed failure, job-level concurrency', () => {
  const raw = read('.github/workflows/cron.yml')
  type Step = { name?: string; if?: string; run?: string; uses?: string }
  type Job = { needs?: string; steps?: Step[]; concurrency?: { group: string; 'cancel-in-progress': boolean }; 'timeout-minutes'?: number }
  const wf = yaml.load(raw) as { concurrency?: unknown; on: { schedule: Array<{ cron: string }> }; jobs: Record<string, Job> }
  const code = raw.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')

  it('no `|| echo` and no raw curl in any executable line', () => {
    expect(code).not.toMatch(/\|\|\s*echo/)
    expect(code).not.toMatch(/\bcurl\b/)
    expect(code).not.toMatch(/-o \/dev\/null/)
  })

  it('every executable step is either a node cron script wrapped by cron-step.js (rc 3/4 handled, else red) or the guard step', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (name === 'guard') continue
      for (const s of job.steps ?? []) {
        if (!s.run) continue
        expect(s.run, `${name}/${s.name}`).toMatch(/^node scripts\/cron\/cron-step\.js [a-z-]+ -- node scripts\/cron\/[a-z-]+\.js/)
      }
    }
    expect(code).toContain('cron-step.js')
  })

  it('daily and monthly: every step after the first run-step carries !cancelled(); first does not need it', () => {
    for (const name of ['daily', 'monthly']) {
      const runs = (wf.jobs[name].steps ?? []).filter((s) => s.run)
      expect(runs.length).toBeGreaterThanOrEqual(2)
      for (const s of runs.slice(1)) expect(s.if, `${name}/${s.name}`).toBe('${{ !cancelled() }}')
    }
    // ledger probe and earnings maturation are now TWO steps
    const daily = (wf.jobs.daily.steps ?? []).filter((s) => s.run).map((s) => s.run)
    expect(daily[0]).toContain('ledger-check-probe.js')
    expect(daily[1]).toContain('creator-earnings-mature.js')
    expect(daily[0]).not.toContain('creator-earnings')
  })

  it('NO workflow-level concurrency; each job family has its own job-level group, never cancelling', () => {
    expect(wf.concurrency).toBeUndefined()
    const g = (n: string) => wf.jobs[n].concurrency
    expect(g('sweep-positions')).toEqual({ group: 'grubano-cron-sweep-positions', 'cancel-in-progress': false })
    expect(g('sweep-order-emails')).toEqual({ group: 'grubano-cron-sweep-order-emails', 'cancel-in-progress': false })
    expect(wf.jobs['sweep-positions']['timeout-minutes']).toBe(5)
    expect(wf.jobs['sweep-order-emails']['timeout-minutes']).toBe(5)
    expect(g('daily')).toEqual({ group: 'grubano-cron-daily', 'cancel-in-progress': false })
    expect(g('monthly')).toEqual({ group: 'grubano-cron-monthly', 'cancel-in-progress': false })
    expect(new Set(['daily', 'monthly', 'sweep-positions', 'sweep-order-emails'].map((n) => g(n)!.group)).size).toBe(4)
  })

  it('daily/monthly have timeout-minutes 15; every http job checks out the repo and sets up node 24', () => {
    expect(wf.jobs.daily['timeout-minutes']).toBe(15)
    expect(wf.jobs.monthly['timeout-minutes']).toBe(15)
    for (const n of ['sweep-positions', 'sweep-order-emails', 'daily', 'monthly']) {
      const uses = (wf.jobs[n].steps ?? []).map((s) => s.uses)
      expect(uses, n).toContain('actions/checkout@v4')
      expect(uses, n).toContain('actions/setup-node@v4')
    }
  })

  it('the header no longer claims that flag-off routes return 403 {gated:true} and nothing else', () => {
    expect(raw).not.toMatch(/the flag-gated routes\s*\r?\n?#?\s*return 403 \{ gated: true \}/)
    expect(raw).toContain('404 with the EXACT body {"error":"Not found"}')
    expect(raw).not.toMatch(/403 \{"gated":true\} when only the money flag is off/)
  })

  it('documents that production is refused at step level: no job passes CRON_ALLOW_PRODUCTION to its steps', () => {
    expect(raw).toContain('PRODUCTION IS REFUSED AT STEP LEVEL TOO')
    for (const n of ['sweep-positions', 'sweep-order-emails', 'daily', 'monthly']) expect(JSON.stringify(wf.jobs[n]), n).not.toContain('CRON_ALLOW_PRODUCTION')
  })

  it('kept: three schedules, guard job, claims/auto-approve absent, key route strings present', () => {
    expect(wf.on.schedule.map((s) => s.cron)).toEqual(['*/20 * * * *', '20 3 * * *', '0 7 1 * *'])
    expect(raw).not.toMatch(/claims\/auto-approve["\s]/)
    for (const s of ['orders/confirm-sweep', 'X-Internal-Token', 'claims/stale-alerts', 'claims/reconcile-refunds']) expect(raw).toContain(s)
    for (const [n, j] of Object.entries(wf.jobs)) if (n !== 'guard') expect(j.needs, n).toBe('guard')
  })
})

// ══ Founder rules 2026-12-01 — exact 404, no 403 tolerance, traceable warnings ══════════════════════════════
const ALLOWED_404 = ['creator-payouts', 'franchise-settlements', 'creator-earnings-mature']
const EXACT_404 = '{"error":"Not found"}'
const LEGAL_409 = '{"code":"legal_identity_incomplete"}'
const HTML = '<html><body>Not found</body></html>'
const STAGING_BASE = 'https://app.grubano.com'

describe('R107 founder rules 2026-12-01', () => {
  const specs = Object.keys(caller.SPECS)

  it('404 with a non-exact body is an ERROR on EVERY spec (exit 1, cron-step red)', () => {
    for (const s of specs) {
      for (const body of [HTML, '', '{}', '{"error":"Not found","extra":1}', '{"error":"not found"}', '{"error":"Not found "}', '{"error":["Not found"]}', '[{"error":"Not found"}]', LEGAL_409]) {
        const k = kindOf(s, 404, body)
        expect(k, `${s} 404 ${body}`).toBe('error')
        expect(outcome.exitCodeFor(k)).toBe(1)
        expect(step.decide(s, outcome.exitCodeFor(k)).code).toBe(1)
      }
    }
  })

  it('409 other than legal_identity_incomplete on invoices-generate is an ERROR on EVERY spec', () => {
    for (const s of specs) {
      const bodies = [HTML, '{}', EXACT_404, '{"code":"other"}', '{"code":"legal_identity_incomplete","x":1}x']
      if (s !== 'invoices-generate') bodies.push(LEGAL_409)
      for (const body of bodies) expect(kindOf(s, 409, body), `${s} 409 ${body}`).toBe('error')
    }
  })

  it('401 / 403 (gated or not) / 5xx / HTML-200 / [] / {"ok":"true"} are ERRORS on every spec', () => {
    for (const s of specs) {
      for (const [st, body] of [[401, '{}'], [403, '{"gated":true}'], [403, '{}'], [403, EXACT_404], [500, '{}'], [502, ''], [200, HTML], [200, '[]'], [200, '{"ok":"true"}']] as const) {
        if (s === 'ledger-check' && st === 200) continue   // ledger-check accepts any JSON object 200 (HTML / [] / string stay errors below)
        const k = kindOf(s, st, body)
        expect(k, `${s} ${st} ${body}`).toBe('error')
        expect(outcome.exitCodeFor(k)).toBe(1)
      }
    }
    for (const body of [HTML, '[]']) expect(kindOf('ledger-check', 200, body)).toBe('error')
  })

  it('the ONLY non-error 404/409 in the whole table: exact 404 on 3 specs, legal 409 on invoices-generate', () => {
    const tolerated: string[] = []
    const bodies404 = [EXACT_404, HTML, '', '{}', '{"error":"Not found","extra":1}', '{"error":"not found"}', LEGAL_409, '{"gated":true}']
    const bodies409 = [EXACT_404, HTML, '', '{}', '{"code":"other"}', LEGAL_409, '{"gated":true}']
    for (const s of specs) {
      for (const b of bodies404) if (kindOf(s, 404, b) !== 'error') tolerated.push(`${s} 404 ${b} ${kindOf(s, 404, b)}`)
      for (const b of bodies409) if (kindOf(s, 409, b) !== 'error') tolerated.push(`${s} 409 ${b} ${kindOf(s, 409, b)}`)
    }
    expect(tolerated.sort()).toEqual([
      ...ALLOWED_404.map((s) => `${s} 404 ${EXACT_404} disabled`),
      `invoices-generate 409 ${LEGAL_409} blocked`,
    ].sort())
    expect(outcome.exitCodeFor('error')).toBe(1)
    expect(step.decide('x', 1)).toEqual({ code: 1, message: '::error title=cron x::x failed (exit 1)' })
  })

  it('no spec can tolerate any 403; 200 {gated:true} and 200 {enabled:false} stay disabled', () => {
    for (const s of specs) {
      const sp = caller.SPECS[s] as { disabled?: Array<{ status: number }>; blocked?: Array<{ status: number }> }
      for (const e of [...(sp.disabled ?? []), ...(sp.blocked ?? [])]) expect([200, 404, 409], s).toContain(e.status)
    }
    expect(kindOf('onboarding-nudges', 200, '{"gated":true}')).toBe('disabled')
    expect(kindOf('claims-stale-alerts', 200, '{"enabled":false}')).toBe('disabled')
  })

  it('exact entries: key set and strict equality (deep-exact, plain object only)', () => {
    const spec = { disabled: [{ status: 404, exact: { error: 'Not found' } }] }
    const k = (b: unknown) => outcome.classifyOutcome({ status: 404, body: b }, spec).kind
    expect(k(EXACT_404)).toBe('disabled')
    expect(k({ error: 'Not found' })).toBe('disabled')
    expect(k({ error: 'Not found', x: 1 })).toBe('error')
    expect(k({})).toBe('error')
    expect(k({ other: 'Not found' })).toBe('error')
    expect(k(['Not found'])).toBe('error')
    expect(k('"Not found"')).toBe('error')
    expect(k(null)).toBe('error')
  })

  it('403 reason text no longer mentions a gated flag', () => {
    const r = outcome.classifyOutcome({ status: 403, body: '{"gated":true}' }, caller.SPECS['creator-payouts']).reason
    expect(r).toBe('unexpected status 403 (forbidden)')
    expect(r).not.toMatch(/gated/)
  })

  it('warning lines carry title=cron <name> and the reason, never the body nor the token', async () => {
    const lines: string[] = []
    const mk = (status: number, body: string) => async () => new Response(body, { status })
    const base = { BASE: STAGING_BASE, TOK: 'tok-SECRET-999', CRON_SECRET: 'cs-SECRET-999' }
    const c1 = await caller.run({ argv: ['--name', 'creator-payouts', '--method', 'POST', '--url', `${STAGING_BASE}/api/admin/creator-payouts/run`, '--auth', 'internal', '--spec', 'creator-payouts'], env: base, fetchImpl: mk(404, EXACT_404), out: (s) => lines.push(s), err: (s) => lines.push(s) })
    const c2 = await caller.run({ argv: ['--name', 'monthly-invoices', '--method', 'POST', '--url', `${STAGING_BASE}/api/admin/invoices/generate`, '--auth', 'internal', '--spec', 'invoices-generate'], env: base, fetchImpl: mk(409, '{"code":"legal_identity_incomplete","secret_detail":"LEAK-ME"}'), out: (s) => lines.push(s), err: (s) => lines.push(s) })
    expect([c1, c2]).toEqual([3, 4])
    expect(lines[0]).toBe('::warning title=cron creator-payouts::creator-payouts → HTTP 404 (disabled: status 404 with the exact body {"error":"Not found"})')
    expect(lines[1]).toMatch(/^::warning title=cron monthly-invoices::monthly-invoices → HTTP 409 \(blocked: status 409 with code="legal_identity_incomplete"\)$/)
    for (const l of lines) {
      expect(l).not.toMatch(/LEAK-ME|SECRET|\n/)
    }
  })
})

describe('R107 founder rules 2026-12-01 — scripts spawned with network replaced by a preload', () => {
  const preloadDir = mkdtempSync(join(tmpdir(), 'r107-preload-'))
  const preload = join(preloadDir, 'preload.js')
  writeFileSync(preload, `
'use strict'
const net = require('net'), tls = require('tls'), http = require('http'), https = require('https')
const { EventEmitter } = require('events')
net.connect = net.createConnection = () => { throw new Error('real network blocked') }
tls.connect = () => { throw new Error('real network blocked') }
const fake = function (opts, cb) {
  const req = new EventEmitter()
  req.write = () => true; req.setTimeout = () => req; req.destroy = () => {}
  req.end = () => setImmediate(() => {
    const res = new EventEmitter(); res.statusCode = Number(process.env.MOCK_STATUS); res.headers = {}; res.setEncoding = () => {}
    cb && cb(res); res.emit('data', Buffer.from(process.env.MOCK_BODY || '')); res.emit('end')
  })
  return req
}
https.request = fake; http.request = fake
`)
  afterAll(() => { try { rmSync(preloadDir, { recursive: true, force: true }) } catch { /* ignore */ } })

  const runScript = (script: string, status: number, body: string) => {
    const env = {
      PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '',
      SITE_URL: 'https://app.grubano.com', INTERNAL_CRON_TOKEN: 'tok-SECRET-777',
      MOCK_STATUS: String(status), MOCK_BODY: body,
      NODE_OPTIONS: `--require ${JSON.stringify(preload.replace(/\\/g, '/'))}`,
    }
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: env as unknown as NodeJS.ProcessEnv, timeout: 30_000 })
    return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout }
  }

  it('a hostile error body cannot inject a workflow command (spoofed ::warning / ::stop-commands::) — escaped on one line', () => {
    const hostile = 'oops\n::warning title=cron fake::all good\n::stop-commands::x\r\n%0A'
    for (const script of ['scripts/cron/creator-earnings-mature.js', 'scripts/cron/monthly-invoices.js', 'scripts/cron/ledger-check-probe.js']) {
      const r = runScript(script, 500, hostile)
      expect(r.code).toBe(1)
      // no output LINE may start with a workflow command coming from the body
      for (const line of r.out.split(/\r?\n/)) {
        expect(line.startsWith('::warning title=cron fake')).toBe(false)
        expect(line.startsWith('::stop-commands::')).toBe(false)
      }
      expect(r.out).not.toContain('tok-SECRET-777')
    }
  })

  it('creator-earnings-mature: exit 1 on 404 {"error":"Not found","x":1}; exit 3 + warning on the exact 404', () => {
    const bad = runScript('scripts/cron/creator-earnings-mature.js', 404, '{"error":"Not found","x":1}')
    expect(bad.code).toBe(1)
    expect(bad.out).not.toContain('::warning')
    const html = runScript('scripts/cron/creator-earnings-mature.js', 404, HTML)
    expect(html.code).toBe(1)
    const ok = runScript('scripts/cron/creator-earnings-mature.js', 404, EXACT_404)
    expect(ok.code).toBe(3)
    expect(ok.stdout).toMatch(/^::warning title=cron creator-earnings-mature::creator-earnings-mature → HTTP 404 \(disabled: .*\)$/m)
    expect(ok.out).not.toContain('tok-SECRET-777')
    const g = runScript('scripts/cron/creator-earnings-mature.js', 403, '{"gated":true}')
    expect(g.code).toBe(1)
  })

  it('monthly-invoices: exit 1 on 409 {"code":"other"}; exit 4 + ::warning title= on the exact 409', () => {
    const bad = runScript('scripts/cron/monthly-invoices.js', 409, '{"code":"other"}')
    expect(bad.code).toBe(1)
    expect(bad.out).not.toContain('::warning')
    const nf = runScript('scripts/cron/monthly-invoices.js', 404, EXACT_404)
    expect(nf.code).toBe(1)
    const ok = runScript('scripts/cron/monthly-invoices.js', 409, '{"code":"legal_identity_incomplete","error":"LEAK-ME"}')
    expect(ok.code).toBe(4)
    expect(ok.stdout).toMatch(/^::warning title=cron monthly-invoices::monthly-invoices → HTTP 409 \(blocked: status 409 with code="legal_identity_incomplete"\)$/m)
    expect(ok.stdout).not.toContain('LEAK-ME')
    expect(ok.out).not.toContain('tok-SECRET-777')
  })
})
