'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   cron-http-call.js — R107: the ONE HTTP caller of .github/workflows/cron.yml.

   It replaces every `curl -sS ... -o /dev/null -w "HTTP %{http_code}"` of the workflow, which
   never failed on a status and so made every job green (see cron-outcome.js).

     node scripts/cron/cron-http-call.js --name <label> --method GET|POST \
          --url "$BASE/api/..." --auth internal|bearer --spec <specName>

   ENV   BASE         the guarded target, RE-VALIDATED here with assertCronTargetAllowed
                      (defence in depth: production is refused even if a job were wired wrong)
         TOK          INTERNAL_CRON_TOKEN  (--auth internal → header X-Internal-Token)
         CRON_SECRET                       (--auth bearer   → header Authorization: Bearer)
   --url MUST start with the guarded BASE + '/': a URL pointing anywhere else is refused, so a
   typo cannot carry a live token to another host. Redirects are NOT followed (the token would
   follow them): a 3xx is an error.

   OUTPUT  exactly ONE line:  <name> → HTTP <code> (<kind>: <reason>)
           disabled / blocked are emitted as a GitHub annotation so they show in the run summary:
           ::warning title=cron <name>::<name> → HTTP <code> (<kind>: <reason>)
   NEVER the body, the headers or the token. A 403 (even {"gated":true}) is an ERROR; a 404 is
   « disabled » only with the exact body {"error":"Not found"} (founder rules 2026-12-01).
   EXIT    0 ok · 1 error · 3 disabled (flag off by design) · 4 blocked — see cron-outcome.js.
           cron-step.js turns 0/3/4 into a green step and anything else into a red one.

   The route literal stays in the YAML (`$BASE/api/...`) because tests derive the cron routes
   by parsing it from cron.yml.
   ═══════════════════════════════════════════════════════════════════════════════ */

const path = require('path')
const { assertCronTargetAllowed } = require(path.join(__dirname, 'cron-target-guard.js'))
const { classifyOutcome, exitCodeFor, EXIT_ERROR } = require(path.join(__dirname, 'cron-outcome.js'))

const TIMEOUT_MS = 60_000

/* Founder rules 2026-12-01: NO 403 is ever tolerated (403 {"gated":true} included: it is a RED step).
   Role masked by a flag (P0-06 doctrine Q8): the route answers 404 with the EXACT body
   {"error":"Not found"} (own keys exactly {error}, value exactly "Not found"). Any other 404 (extra
   key, other case, HTML page, empty, route not deployed) stays a REAL ERROR. */
const MASKED_404 = { status: 404, exact: { error: 'Not found' } }

/* R107 review: a 200 is NOT enough. Success needs a JSON OBJECT body and, wherever every 200 path of
   the route returns a marker, that marker (`ok: true`, strictly boolean). */
const OK_TRUE = { status: 200, field: 'ok', equals: true }

/** One spec per endpoint the workflow calls. Anything not listed here is an ERROR. */
const SPECS = {
  'positions-sweep':          { ok: [OK_TRUE] },
  'orders-confirm-sweep':     { ok: [OK_TRUE] },
  'creator-payouts':          { ok: [OK_TRUE], disabled: [MASKED_404] },
  'onboarding-nudges':        { ok: [OK_TRUE], disabled: [{ status: 200, field: 'gated', equals: true }] },
  'reconcile-ghost-orders':   { ok: [OK_TRUE] },
  'claims-stale-alerts':      { ok: [OK_TRUE], disabled: [{ status: 200, field: 'enabled', equals: false }] },
  'claims-reconcile-refunds': { ok: [OK_TRUE] },
  'franchise-settlements':    { ok: [OK_TRUE], disabled: [MASKED_404] },
  'ledger-check':             { ok: [200] },  // JSON object only: ok:false is the script's alert-mail case
  'creator-earnings-mature':  { ok: [OK_TRUE], disabled: [MASKED_404] },
  'invoices-generate':        { ok: [{ status: 200, field: 'invoices', isArray: true }], blocked: [{ status: 409, field: 'code', equals: 'legal_identity_incomplete' }] },
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]
    if (!k || !k.startsWith('--') || i + 1 >= argv.length) return { error: `malformed arguments near "${k ?? ''}"` }
    out[k.slice(2)] = argv[i + 1]
  }
  return { args: out }
}

/**
 * @param {{argv: string[], env: Record<string,string|undefined>, fetchImpl?: typeof fetch,
 *          out?: (s: string) => void, err?: (s: string) => void, timeoutMs?: number}} p
 * timeoutMs: R122 test seam (a function parameter, never an env); default TIMEOUT_MS = 60 s.
 * @returns {Promise<number>} the exit code
 */
async function run({ argv, env, fetchImpl, out, err, timeoutMs }) {
  const stdout = out || ((s) => process.stdout.write(s + '\n'))
  const stderr = err || ((s) => process.stderr.write(s + '\n'))
  const fail = (msg) => { stderr(`::error::cron-http-call: ${msg}`); return EXIT_ERROR }

  const parsed = parseArgs(argv)
  if (parsed.error) return fail(parsed.error)
  const { name, method, url, auth, spec } = parsed.args
  if (!name || !method || !url || !auth || !spec) return fail('--name, --method, --url, --auth and --spec are all required')
  if (method !== 'GET' && method !== 'POST') return fail('--method must be GET or POST')
  if (auth !== 'internal' && auth !== 'bearer') return fail('--auth must be internal or bearer')
  const specObj = SPECS[spec]
  if (!specObj) return fail(`unknown --spec "${spec}"`)

  // Defence in depth: re-run the SAME guard the `guard` job ran.
  const target = assertCronTargetAllowed(env.BASE, env)
  if (!target.ok) return fail(target.error)
  if (!url.startsWith(target.base + '/')) return fail(`--url does not start with the guarded BASE (${target.base})`)

  const secret = auth === 'internal' ? env.TOK : env.CRON_SECRET
  if (!secret || !String(secret).trim()) return fail(`${auth === 'internal' ? 'TOK (INTERNAL_CRON_TOKEN)' : 'CRON_SECRET'} is not set`)
  const headers = auth === 'internal'
    ? { 'X-Internal-Token': String(secret).trim() }
    : { Authorization: `Bearer ${String(secret).trim()}` }
  headers['User-Agent'] = 'grubano-cron-actions/1'

  const doFetch = fetchImpl || fetch
  let status = null
  let body = null
  try {
    const res = await doFetch(url, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS),
    })
    status = res.status
    try { body = await res.text() } catch (_) { body = null }
  } catch (e) {
    // Only the error NAME: messages can embed URLs, and nothing here may echo a secret.
    stdout(`${name} → no response (error: ${e && e.name ? e.name : 'network error'})`)
    return EXIT_ERROR
  }

  const verdict = classifyOutcome({ status, body }, specObj)
  const line = `${name} → HTTP ${status} (${verdict.kind}: ${verdict.reason})`
  // disabled / blocked are EXPECTED but mean the job did NOT run: surface them in the run summary.
  // The reason is built from the status and a field NAME only (never the body); newlines stripped anyway.
  const safeLine = line.replace(/[\r\n%]+/g, ' ')
  const safeName = String(name).replace(/[\r\n%,:]+/g, ' ')
  stdout(verdict.kind === 'disabled' || verdict.kind === 'blocked' ? `::warning title=cron ${safeName}::${safeLine}` : safeLine)
  return exitCodeFor(verdict.kind)
}

module.exports = { SPECS, run, parseArgs, TIMEOUT_MS }

if (require.main === module) {
  run({ argv: process.argv.slice(2), env: process.env }).then(
    (code) => process.exit(code),
    () => process.exit(EXIT_ERROR),
  )
}
