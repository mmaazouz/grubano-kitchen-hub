'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   cpanel-run.js — R118/R122: launcher of the HTTP cron tasks FROM cPanel (founder decision
   2026-12-02, « option A »: GitHub Actions `schedule` is unreliable for this repo, cPanel
   crons become the ONLY scheduler; .github/workflows/cron.yml stays as a MANUAL fallback).

     node scripts/cron/cpanel-run.js <task>            run one HTTP task
     node scripts/cron/cpanel-run.js heartbeat         missing-task detector (NO network, NO secret)
     node scripts/cron/cpanel-run.js mark <task> <exit> record a run of a LEGACY cPanel script (no network)

   It does exactly what a cron.yml step does — `cron-step.js <task> -- cron-http-call.js …` —
   in-process, reusing the SAME modules (cron-target-guard, cron-http-call, cron-step.decide):
     • loads <appRoot>/.env.local (server.js semantics) into a PRIVATE object — process.env is
       never modified, and the call receives a MINIMAL env (BASE + the one token + PATH);
     • target = CRON_TARGET_BASE_URL || NEXTAUTH_URL, checked by the EXISTING guard (positively
       staging, https, no path). CRON_ALLOW_PRODUCTION is never read nor forwarded: production
       is refused, full stop;
     • per-task exclusive lock (tmp/cron-locks/<task>.lock, 'wx', stale after 15 min);
     • every output line is « <ISO UTC> <task> <text> »; never a token, header, body or env —
       reasons only (a status, a field NAME), so no e-mail / id / personal data can reach a log.
   Exit codes: 0 ok (also disabled/blocked, with a ::warning line) · 1 anything else
               · 3 « disabled by operator » (R122: the task is not enabled in tmp/cron-state/enabled-tasks).

   R122 hardening:
     • OPERATOR ALLOWLIST  <appRoot>/tmp/cron-state/enabled-tasks — one line per enabled task:
           <task> [since=<ISO UTC>] [founder-authorised]
         A task that is not listed exits 3 BEFORE .env.local is read and BEFORE any network call.
         orders-confirm-sweep (it can send transactional e-mails) additionally needs the
         `founder-authorised` word on its line. Removing / commenting a line stops the task at the
         next tick, without touching the crontab.
     • STATE  <appRoot>/tmp/cron-state/<task>.json = {lastRunAt, lastKind}, written (temp + rename,
         file 0600, dir 0700) after every ok / disabled / blocked run — never after an error, a
         skip or an operator-disable. No secret, no response data.
     • heartbeat: exit 1 on stderr when an ENABLED task's last run is older than its limit
         (sweeps 2 h, dailies 26 h, monthly 32 d) or when it never ran although `since=` (its
         declared activation date) is older than that limit. A task that is not enabled, or enabled
         without `since=` and never run, never alarms (not-yet-activated tasks stay silent).
     • mark: the 3 legacy cPanel scripts (ledger-check-probe, creator-earnings-mature,
         monthly-invoices) do not go through this launcher; `mark <task> $?` after the script
         records exit 0/3/4 as a run so that heartbeat can see them.
     • per-call TIMEOUT (cron-http-call.TIMEOUT_MS = 60 s, covers connect, headers AND body) plus a
         hard process watchdog; a hung server = exit 1.
     • stale-lock reclaim serialised by a guard file; release only deletes OUR lock.
     • POSIX: if stdout/stderr is a regular file broader than 0600, ONE warning line (never a chmod).

   THE TASK TABLE BELOW IS THE ONLY COPY; tests/r118-cpanel-run.test.ts parses cron.yml and
   fails if any method / path / auth / spec drifts.
   ═══════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const path = require('path')
const { assertCronTargetAllowed } = require(path.join(__dirname, 'cron-target-guard.js'))
const httpCall = require(path.join(__dirname, 'cron-http-call.js'))
const { decide } = require(path.join(__dirname, 'cron-step.js'))

const STALE_LOCK_MS = 15 * 60 * 1000
const RECLAIM_GUARD_STALE_MS = 60 * 1000
const HARD_TIMEOUT_MS = (httpCall.TIMEOUT_MS || 60000) + 30000

const HOUR = 3600 * 1000
/** Heartbeat limits (period x tolerance, already folded in): sweeps 2 h, dailies 26 h, monthly 32 days. */
const LIMITS_MS = Object.freeze({ sweep: 2 * HOUR, daily: 26 * HOUR, monthly: 32 * 24 * HOUR })
/** task → class. HTTP tasks run through this launcher; LEGACY ones are the 3 older cPanel scripts (marked via `mark`). */
const TASK_CLASS = Object.freeze({
  'positions-sweep': 'sweep', 'orders-confirm-sweep': 'sweep',
  'creator-payouts': 'daily', 'onboarding-nudges': 'daily', 'reconcile-ghost-orders': 'daily',
  'claims-stale-alerts': 'daily', 'claims-reconcile-refunds': 'daily',
  'franchise-settlements': 'monthly',
  'ledger-check-probe': 'daily', 'creator-earnings-mature': 'daily', 'monthly-invoices': 'monthly',
})
const LEGACY_TASKS = Object.freeze(['ledger-check-probe', 'creator-earnings-mature', 'monthly-invoices'])
/** Tasks that can send e-mails: enabling them needs the `founder-authorised` word (a separate founder authorisation). */
const FOUNDER_AUTH_TASKS = Object.freeze(['orders-confirm-sweep'])
const STATE_DIR = ['tmp', 'cron-state']
const EXIT_OPERATOR_DISABLED = 3

/** task → the call (name and spec are the task name in every cron.yml step). */
const TASKS = Object.freeze({
  'positions-sweep':          Object.freeze({ method: 'POST', path: '/api/logistics/positions/sweep',       auth: 'bearer',   spec: 'positions-sweep' }),
  'orders-confirm-sweep':     Object.freeze({ method: 'POST', path: '/api/admin/orders/confirm-sweep',      auth: 'internal', spec: 'orders-confirm-sweep' }),
  'creator-payouts':          Object.freeze({ method: 'POST', path: '/api/admin/creator-payouts/run',       auth: 'internal', spec: 'creator-payouts' }),
  'onboarding-nudges':        Object.freeze({ method: 'POST', path: '/api/admin/onboarding-nudges/run',     auth: 'internal', spec: 'onboarding-nudges' }),
  'reconcile-ghost-orders':   Object.freeze({ method: 'GET',  path: '/api/admin/reconcile-ghost-orders',    auth: 'internal', spec: 'reconcile-ghost-orders' }),
  'claims-stale-alerts':      Object.freeze({ method: 'GET',  path: '/api/admin/claims/stale-alerts',       auth: 'internal', spec: 'claims-stale-alerts' }),
  'claims-reconcile-refunds': Object.freeze({ method: 'POST', path: '/api/admin/claims/reconcile-refunds',  auth: 'internal', spec: 'claims-reconcile-refunds' }),
  'franchise-settlements':    Object.freeze({ method: 'POST', path: '/api/admin/franchise-settlements/run', auth: 'internal', spec: 'franchise-settlements' }),
})

/**
 * .env.local parsing — SAME semantics as server.js: split on \r?\n, `^([A-Z_][A-Z0-9_]*)=(.*)$`,
 * a variable already set (truthy) wins, surrounding quote chars stripped THEN trimmed; within the
 * file the FIRST occurrence wins (server.js assigns only while the variable is still falsy).
 * @param {string} text
 * @param {Record<string, string|undefined>} existing
 * @returns {Record<string, string>} the variables the file sets
 */
function parseEnvTextLikeServer(text, existing) {
  const env = Object.assign({}, existing || {})
  const out = {}
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
    if (m && !env[m[1]]) {
      const v = m[2].replace(/^["']|["']$/g, '').trim()
      env[m[1]] = v
      out[m[1]] = v
    }
  }
  return out
}

/**
 * Exclusive per-task lock (token-checked release, race-free stale reclaim).
 * Reclaiming a stale lock is serialised by a short-lived `<task>.reclaim` guard (created 'wx'): the
 * holder re-checks staleness UNDER the guard, so two processes that both saw the same stale lock can
 * never both end up holding it (the former unlink-then-create let the slower one delete the faster
 * one's fresh lock). `hooks.afterStaleSeen` is a test seam, called between « I saw it stale » and
 * the reclaim attempt.
 * @returns {{ok: true, release: () => void} | {ok: false}}
 */
function acquireLock(lockDir, task, staleMs, hooks) {
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  const file = path.join(lockDir, `${task}.lock`)
  const guard = path.join(lockDir, `${task}.reclaim`)
  const limit = staleMs === undefined ? STALE_LOCK_MS : staleMs
  const token = `${process.pid} ${new Date().toISOString()} ${Math.random().toString(36).slice(2)}\n`
  const create = () => {
    const fd = fs.openSync(file, 'wx', 0o600)
    try { fs.writeSync(fd, token) } finally { fs.closeSync(fd) }
    return {
      ok: true,
      release: () => {
        try { if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file) } catch (_) { /* gone, or not ours */ }
      },
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return create()
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e
    }
    let age
    try { age = Date.now() - fs.statSync(file).mtimeMs } catch (_) { continue } // vanished: retry
    if (age <= limit) return { ok: false }
    if (hooks && typeof hooks.afterStaleSeen === 'function') hooks.afterStaleSeen()
    // serialise the reclaim
    try { fs.closeSync(fs.openSync(guard, 'wx', 0o600)) } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e
      // another process is reclaiming right now; drop the guard only if its owner died long ago
      try { if (Date.now() - fs.statSync(guard).mtimeMs > RECLAIM_GUARD_STALE_MS) fs.unlinkSync(guard) } catch (_) { /* ignore */ }
      return { ok: false }
    }
    try {
      let stillStale
      try { stillStale = Date.now() - fs.statSync(file).mtimeMs > limit } catch (_) { stillStale = null } // null: vanished
      if (stillStale === false) return { ok: false } // refreshed meanwhile: it is live
      if (stillStale === true) { try { fs.unlinkSync(file) } catch (_) { /* gone */ } }
      try { return create() } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e
        return { ok: false }
      }
    } finally {
      try { fs.unlinkSync(guard) } catch (_) { /* ignore */ }
    }
  }
  return { ok: false }
}

// ── R122: operator allowlist, state files, heartbeat, log hygiene ───────────────────────────────

const stateDirOf = (appRoot) => path.join(appRoot, ...STATE_DIR)

/**
 * Parse tmp/cron-state/enabled-tasks. Never throws. `#` comments and blank lines are ignored,
 * unknown names and words are ignored. @returns {Map<string, {since: number|null, founderAuthorised: boolean}>}
 */
function readEnabledTasks(appRoot) {
  const map = new Map()
  let text
  try { text = fs.readFileSync(path.join(stateDirOf(appRoot), 'enabled-tasks'), 'utf8') } catch (_) { return map }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const [name, ...words] = line.split(/\s+/)
    if (!Object.prototype.hasOwnProperty.call(TASK_CLASS, name)) continue
    let since = null
    let founderAuthorised = false
    for (const w of words) {
      if (w === 'founder-authorised') founderAuthorised = true
      const m = w.match(/^since=(.+)$/)
      if (m) { const t = Date.parse(m[1]); if (Number.isFinite(t)) since = t }
    }
    map.set(name, { since, founderAuthorised })
  }
  return map
}

/** @returns {{enabled: true} | {enabled: false, reason: string}} */
function checkEnabled(appRoot, task) {
  const e = readEnabledTasks(appRoot).get(task)
  if (!e) return { enabled: false, reason: 'not listed in tmp/cron-state/enabled-tasks' }
  if (FOUNDER_AUTH_TASKS.includes(task) && !e.founderAuthorised) {
    return { enabled: false, reason: 'its enable line lacks the founder-authorised marker' }
  }
  return { enabled: true }
}

/** Atomic (temp + rename) 0600 write of the last-run state. Never throws. @returns {boolean} */
function writeState(appRoot, task, kind, nowMs) {
  const dir = stateDirOf(appRoot)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') { try { fs.chmodSync(dir, 0o700) } catch (_) { /* not ours */ } }
    const file = path.join(dir, `${task}.json`)
    const tmp = path.join(dir, `.${task}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
    const body = JSON.stringify({ lastRunAt: new Date(nowMs === undefined ? Date.now() : nowMs).toISOString(), lastKind: kind })
    fs.writeFileSync(tmp, body + '\n', { mode: 0o600, flag: 'wx' })
    try { fs.renameSync(tmp, file) } catch (e) { try { fs.unlinkSync(tmp) } catch (_) { /* ignore */ } throw e }
    return true
  } catch (_) { return false }
}

function readState(appRoot, task) {
  let raw
  try { raw = fs.readFileSync(path.join(stateDirOf(appRoot), `${task}.json`), 'utf8') } catch (_) { return { present: false } }
  try {
    const j = JSON.parse(raw)
    const t = Date.parse(j && j.lastRunAt)
    if (!Number.isFinite(t)) return { present: true, corrupt: true }
    return { present: true, at: t, kind: typeof j.lastKind === 'string' ? j.lastKind : '?' }
  } catch (_) { return { present: true, corrupt: true } }
}

const fmtAge = (ms) => (ms >= 48 * HOUR ? `${Math.floor(ms / (24 * HOUR))} d` : `${Math.floor(ms / HOUR)} h`)

/**
 * heartbeat: NO network, NO secret. Watches the enabled HTTP tasks, plus a legacy task that is
 * enabled-with-a-line or already has a state file. A task that was never enabled is never alarmed.
 * A never-run task alarms only when `since=` is declared and older than the task's limit.
 * @returns {number} 0 healthy, 1 at least one problem
 */
function heartbeat({ appRoot, nowMs, out, err }) {
  const now = nowMs === undefined ? Date.now() : nowMs
  const enabled = readEnabledTasks(appRoot)
  const problems = []
  let watched = 0
  let pending = 0
  for (const task of Object.keys(TASK_CLASS)) {
    const legacy = LEGACY_TASKS.includes(task)
    const st = readState(appRoot, task)
    const en = enabled.get(task)
    if (!legacy && !en) continue                   // an HTTP task the operator did not enable: not expected
    if (legacy && !en && !st.present) continue     // a legacy script nobody wrapped: invisible by design
    watched++
    const limit = LIMITS_MS[TASK_CLASS[task]]
    if (st.present && st.corrupt) { problems.push(`${task}: state file unreadable`); continue }
    if (st.present) {
      const age = now - st.at
      if (age > limit) problems.push(`${task}: last run ${fmtAge(age)} ago (limit ${fmtAge(limit)})`)
      continue
    }
    if (en && en.since !== null && now - en.since > limit) {
      problems.push(`${task}: never ran since activation, ${fmtAge(now - en.since)} ago (limit ${fmtAge(limit)})`)
    } else {
      pending++
    }
  }
  for (const p of problems) err(`::error::heartbeat ${p}`)
  if (problems.length) return 1
  out(`ok (${watched} task(s) watched, ${pending} not yet due)`)
  return 0
}

/** `mark <task> <exitCode>` for the legacy cPanel scripts: 0 / 3 / 4 record a run, anything else records nothing. No network. */
function markLegacy({ task, exitArg, appRoot, nowMs, out, err }) {
  if (!LEGACY_TASKS.includes(task)) { err(`::error::mark: unknown legacy task. Known: ${LEGACY_TASKS.join(', ')}`); return 1 }
  const code = Number(exitArg)
  if (exitArg === undefined || String(exitArg).trim() === '' || !Number.isInteger(code)) {
    err('::error::mark: the second argument must be the exit code of the script')
    return 1
  }
  if (code !== 0 && code !== 3 && code !== 4) { err(`::error::mark: the script exited ${code} (a failure): no state recorded`); return 1 }
  const kind = code === 0 ? 'ok' : code === 3 ? 'disabled' : 'blocked'
  if (!writeState(appRoot, task, kind, nowMs)) { err('::error::mark: state file not written'); return 1 }
  out(`marked ${kind}`)
  return 0
}

/**
 * Log hygiene (POSIX): when stdout/stderr is a REGULAR FILE broader than 0600, one warning line.
 * We never chmod a file we did not create. @returns {string[]} 0 or 1 line
 */
function logPermWarnings({ fds, fstat, platform }) {
  if ((platform || process.platform) === 'win32') return []
  const seen = new Set()
  const lines = []
  for (const fd of fds || [1, 2]) {
    let st
    try { st = (fstat || fs.fstatSync)(fd) } catch (_) { continue }
    if (!st || typeof st.isFile !== 'function' || !st.isFile()) continue
    const key = `${st.dev}:${st.ino}`
    if (seen.has(key)) continue
    seen.add(key)
    const mode = st.mode & 0o777
    if (mode & 0o077) lines.push(`::warning::log file mode is ${mode.toString(8)}, broader than 600 (create it with: umask 077; touch <log>)`)
  }
  return lines.slice(0, 1)
}

const HEADER_TOKEN_RE = /^[\x21-\x7E]+$/

/**
 * @param {{task: string, appRoot: string, processEnv?: Record<string,string|undefined>,
 *          fetchImpl?: typeof fetch, out?: (s: string) => void, err?: (s: string) => void,
 *          staleMs?: number, platform?: string, timeoutMs?: number, nowMs?: number}} p
 * `fetchImpl`, `timeoutMs`, `nowMs` are FUNCTION parameters (tests only): production passes none, so
 * nothing can redirect the call through the environment. The guard is NOT overridable.
 * @returns {Promise<number>}
 */
async function runTask(p) {
  const { task, appRoot } = p
  const processEnv = p.processEnv || process.env
  const rawOut = p.out || ((s) => process.stdout.write(s + '\n'))
  const rawErr = p.err || ((s) => process.stderr.write(s + '\n'))
  const stamp = (s) => `${new Date().toISOString()} ${task} ${s}`
  const out = (s) => rawOut(stamp(s))
  const err = (s) => rawErr(stamp(s))

  if (typeof task !== 'string' || !Object.prototype.hasOwnProperty.call(TASKS, task)) {
    rawErr(`${new Date().toISOString()} cpanel-run ::error::unknown task. Known: ${Object.keys(TASKS).join(', ')}, heartbeat, mark`)
    return 1
  }
  const def = TASKS[task]

  // ── operator allowlist: BEFORE any file with secrets is read, BEFORE any network call ──
  const gate = checkEnabled(appRoot, task)
  if (!gate.enabled) {
    out(`::warning::disabled by operator (${gate.reason})`)
    return EXIT_OPERATOR_DISABLED
  }

  // ── .env.local ──
  const envFile = path.join(appRoot, '.env.local')
  let text
  try { text = fs.readFileSync(envFile, 'utf8') } catch (_) {
    err('::error::.env.local is missing or unreadable — refusing to run')
    return 1
  }
  const platform = p.platform || process.platform
  if (platform !== 'win32') {
    try {
      const mode = fs.statSync(envFile).mode & 0o777
      if (mode & 0o077) out(`::warning::.env.local mode is ${mode.toString(8)}, broader than 600`)
    } catch (_) { /* ignore */ }
  }
  const fromFile = parseEnvTextLikeServer(text, processEnv)
  const get = (k) => (processEnv[k] ? processEnv[k] : fromFile[k])

  // ── target guard (attestation env deliberately empty: production can never be unlocked here) ──
  const rawBase = get('CRON_TARGET_BASE_URL') || get('NEXTAUTH_URL')
  const target = assertCronTargetAllowed(rawBase, {})
  if (!target.ok) {
    const hasBom = String(text).charCodeAt(0) === 0xfeff
    if (!rawBase && (hasBom || Object.keys(fromFile).length === 0)) {
      err(`::error::.env.local is malformed: ${hasBom ? 'it starts with a UTF-8 BOM (the first line is ignored by server.js too)' : 'no valid KEY=VALUE line'} — refusing to run`)
    } else {
      err(`::error::${target.error}`)
    }
    return 1
  }

  // ── minimal call env: BASE + the single token this task needs + PATH ──
  const tokenVar = def.auth === 'internal' ? 'INTERNAL_CRON_TOKEN' : 'CRON_SECRET'
  const token = String(get(tokenVar) || '').trim()
  if (!token) { err(`::error::${tokenVar} is not set (or blank) — refusing to run`); return 1 }
  if (!HEADER_TOKEN_RE.test(token)) { err(`::error::${tokenVar} contains characters that are invalid in an HTTP header — refusing to run`); return 1 }
  const childEnv = { BASE: target.base, PATH: processEnv.PATH || '' }
  if (def.auth === 'internal') childEnv.TOK = token
  else childEnv.CRON_SECRET = token

  // ── overlap lock ──
  const lock = acquireLock(path.join(appRoot, 'tmp', 'cron-locks'), task, p.staleMs)
  if (!lock.ok) {
    out('skipped: previous run still active')
    return 0
  }
  try {
    out('start')
    const code = await httpCall.run({
      argv: ['--name', task, '--method', def.method, '--url', `${target.base}${def.path}`, '--auth', def.auth, '--spec', def.spec],
      env: childEnv,
      fetchImpl: p.fetchImpl,
      timeoutMs: p.timeoutMs,
      out,
      err,
    })
    const d = decide(task, code, null)
    if (d.message) (d.code === 0 ? out : err)(d.message)
    if (d.code === 0) {
      // 0 = ok, 3 = disabled by design, 4 = blocked: the task DID run and the server answered as documented.
      const kind = code === 0 ? 'ok' : code === 3 ? 'disabled' : 'blocked'
      if (!writeState(appRoot, task, kind, p.nowMs)) out('::warning::state file not written (heartbeat will not see this run)')
    }
    out(`end exit=${d.code}`)
    return d.code
  } catch (e) {
    err(`::error::unexpected failure (${e && e.name ? e.name : 'error'})`)
    return 1
  } finally {
    lock.release()
  }
}

/** CLI dispatcher. @returns {Promise<number>} */
async function main(argv, appRoot) {
  const first = argv[0]
  const stamp = (name, s) => `${new Date().toISOString()} ${name} ${s}`
  const name = typeof first === 'string' && first ? first : 'cpanel-run'
  for (const w of logPermWarnings({})) process.stdout.write(stamp(name, w) + '\n')
  if (first === 'heartbeat') {
    return heartbeat({
      appRoot,
      out: (s) => process.stdout.write(stamp('heartbeat', s) + '\n'),
      err: (s) => process.stderr.write(stamp('heartbeat', s) + '\n'),
    })
  }
  if (first === 'mark') {
    return markLegacy({
      task: argv[1], exitArg: argv[2], appRoot,
      out: (s) => process.stdout.write(stamp(`mark:${argv[1]}`, s) + '\n'),
      err: (s) => process.stderr.write(stamp(`mark:${argv[1]}`, s) + '\n'),
    })
  }
  return runTask({ task: first, appRoot })
}

module.exports = {
  TASKS, TASK_CLASS, LEGACY_TASKS, LIMITS_MS, STALE_LOCK_MS, HARD_TIMEOUT_MS,
  parseEnvTextLikeServer, acquireLock, runTask, readEnabledTasks, checkEnabled, writeState, readState,
  heartbeat, markLegacy, logPermWarnings, main,
}

if (require.main === module) {
  // Hard watchdog: whatever hangs (DNS, socket, a bug), the process ends with exit 1.
  const wd = setTimeout(() => {
    process.stderr.write(`${new Date().toISOString()} cpanel-run ::error::watchdog: the run exceeded ${Math.round(HARD_TIMEOUT_MS / 1000)} s, aborted\n`)
    process.exit(1)
  }, HARD_TIMEOUT_MS)
  wd.unref()
  main(process.argv.slice(2), path.resolve(__dirname, '..', '..')).then(
    (code) => process.exit(code),
    () => process.exit(1),
  )
}
