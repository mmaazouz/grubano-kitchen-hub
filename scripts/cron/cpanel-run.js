'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   cpanel-run.js — R118: launcher of the HTTP cron tasks FROM cPanel (founder decision
   2026-12-02, « option A »: GitHub Actions `schedule` is unreliable for this repo, cPanel
   crons become the ONLY scheduler; .github/workflows/cron.yml stays as a MANUAL fallback).

     node scripts/cron/cpanel-run.js <task>

   It does exactly what a cron.yml step does — `cron-step.js <task> -- cron-http-call.js …` —
   in-process, reusing the SAME modules (cron-target-guard, cron-http-call, cron-step.decide):
     • loads <appRoot>/.env.local (server.js semantics) into a PRIVATE object — process.env is
       never modified, and the call receives a MINIMAL env (BASE + the one token + PATH);
     • target = CRON_TARGET_BASE_URL || NEXTAUTH_URL, checked by the EXISTING guard (positively
       staging, https, no path). CRON_ALLOW_PRODUCTION is never read nor forwarded: production
       is refused, full stop;
     • per-task exclusive lock (tmp/cron-locks/<task>.lock, 'wx', stale after 15 min);
     • every output line is « <ISO UTC> <task> <text> »; never a token, header, body or env.
   Exit codes: 0 ok (also disabled/blocked, with a ::warning line) · 1 anything else.

   THE TASK TABLE BELOW IS THE ONLY COPY; tests/r118-cpanel-run.test.ts parses cron.yml and
   fails if any method / path / auth / spec drifts.
   ═══════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const path = require('path')
const { assertCronTargetAllowed } = require(path.join(__dirname, 'cron-target-guard.js'))
const httpCall = require(path.join(__dirname, 'cron-http-call.js'))
const { decide } = require(path.join(__dirname, 'cron-step.js'))

const STALE_LOCK_MS = 15 * 60 * 1000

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

/** Exclusive per-task lock. @returns {{ok: true, release: () => void} | {ok: false}} */
function acquireLock(lockDir, task, staleMs) {
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  const file = path.join(lockDir, `${task}.lock`)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try { fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`) } finally { fs.closeSync(fd) }
      return { ok: true, release: () => { try { fs.unlinkSync(file) } catch (_) { /* already gone */ } } }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e
      let age = 0
      try { age = Date.now() - fs.statSync(file).mtimeMs } catch (_) { continue } // vanished: retry
      if (age <= (staleMs === undefined ? STALE_LOCK_MS : staleMs)) return { ok: false }
      try { fs.unlinkSync(file) } catch (_) { /* someone else reclaimed it */ }
    }
  }
  return { ok: false }
}

/**
 * @param {{task: string, appRoot: string, processEnv?: Record<string,string|undefined>,
 *          fetchImpl?: typeof fetch, out?: (s: string) => void, err?: (s: string) => void,
 *          staleMs?: number, platform?: string}} p
 * `fetchImpl` is a FUNCTION parameter (tests only): production passes none, so nothing can
 * redirect the call through the environment. The guard is NOT overridable.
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
    rawErr(`${new Date().toISOString()} cpanel-run ::error::unknown task. Known: ${Object.keys(TASKS).join(', ')}`)
    return 1
  }
  const def = TASKS[task]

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
    err(`::error::${target.error}`)
    return 1
  }

  // ── minimal call env: BASE + the single token this task needs + PATH ──
  const childEnv = { BASE: target.base, PATH: processEnv.PATH || '' }
  if (def.auth === 'internal') childEnv.TOK = get('INTERNAL_CRON_TOKEN')
  else childEnv.CRON_SECRET = get('CRON_SECRET')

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
      out,
      err,
    })
    const d = decide(task, code, null)
    if (d.message) (d.code === 0 ? out : err)(d.message)
    out(`end exit=${d.code}`)
    return d.code
  } catch (e) {
    err(`::error::unexpected failure (${e && e.name ? e.name : 'error'})`)
    return 1
  } finally {
    lock.release()
  }
}

module.exports = { TASKS, STALE_LOCK_MS, parseEnvTextLikeServer, acquireLock, runTask }

if (require.main === module) {
  runTask({ task: process.argv[2], appRoot: path.resolve(__dirname, '..', '..') }).then(
    (code) => process.exit(code),
    () => process.exit(1),
  )
}
