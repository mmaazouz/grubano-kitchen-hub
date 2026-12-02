'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   cron-outcome.js — R107: THE ONE definition of « did this cron call succeed ».

   WHAT WAS WRONG. cron.yml ran `curl ... -o /dev/null -w "HTTP %{http_code}"` (no --fail) and
   `node scripts/cron/X.js || echo "..."`: every job was GREEN whatever the server answered.
   Observed 2026-12-01: creator-earnings 404, invoices 409, creator-payouts 404,
   franchise-settlements 404 — all green. A scheduler that cannot go red is not a scheduler.

   THE MODEL. A response is classified into exactly one of four KINDS:
     ok        the documented success status
     disabled  a feature flag is OFF by design (the route says so: 404 with the EXACT body
               {"error":"Not found"} — nothing more, nothing less — or 200 {"gated":true} /
               200 {"enabled":false}) — expected, not a failure
     blocked   a documented BUSINESS block (invoices 409 code=legal_identity_incomplete)
     error     EVERYTHING ELSE (founder rules 2026-12-01): every other 404 / 409, 401, 403
               (INCLUDING 403 {"gated":true}), 429, 400, 5xx, HTML, a network error, an
               unparsable body where a field was required.

   EXIT CODES (shared by cron-http-call.js and the three cron scripts; cron-step.js maps them):
     EXIT_OK        0   success
     EXIT_ERROR     1   real error  → the workflow step must go RED
     EXIT_DISABLED  3   feature flag off by design → the step stays green, with a log line
     EXIT_BLOCKED   4   documented business block  → the step stays green, with a log line
   cPanel runs the scripts with `>> log 2>&1`, so a 3 or a 4 is harmless there.

   PURE: no network, no filesystem, no process.env. Never echoes the body: reasons are built
   from the status and the NAME of the matched field only.

   A spec lists, per kind, the accepted responses. An entry is either a bare HTTP status
   (number) or { status, field, equals } which additionally requires that JSON field to be
   strictly equal to `equals` (strict: "true" is not true), or { status, field, isArray: true }
   which requires that field to be an array, or { status, exact: {...} } which requires the parsed
   body to be a plain object whose OWN keys are exactly those of `exact`, each strictly equal
   (deep-exact: an extra key, a different case or an HTML page does not match). A SUCCESS (kind ok) additionally requires the body
   to be a JSON OBJECT (not HTML, not text, not an array): a 200 from a proxy or an error page
   must never read as success. Precedence: disabled, then blocked, then ok — so that
   `200 {gated:true}` is reported as disabled rather than ok.
   ═══════════════════════════════════════════════════════════════════════════════ */

const EXIT_OK = 0
const EXIT_ERROR = 1
const EXIT_DISABLED = 3
const EXIT_BLOCKED = 4

/** Parse a body that may already be an object, a JSON string, or garbage. Never throws. */
function parseBody(body) {
  if (body && typeof body === 'object') return body
  if (typeof body === 'string' && body.trim()) {
    try {
      const p = JSON.parse(body)
      return p && typeof p === 'object' ? p : null
    } catch (_) { return null }
  }
  return null
}

function matches(entry, status, parsed) {
  const e = typeof entry === 'number' ? { status: entry } : entry
  if (!e || e.status !== status) return false
  if (Object.prototype.hasOwnProperty.call(e, 'exact')) {
    if (!isPlainObject(parsed)) return false
    const want = Object.keys(e.exact)
    if (Object.keys(parsed).length !== want.length) return false
    return want.every((k) => Object.prototype.hasOwnProperty.call(parsed, k) && parsed[k] === e.exact[k])
  }
  if (Object.prototype.hasOwnProperty.call(e, 'field')) {
    if (!parsed || !Object.prototype.hasOwnProperty.call(parsed, e.field)) return false
    if (e.isArray) return Array.isArray(parsed[e.field])
    return parsed[e.field] === e.equals
  }
  return true
}

function isPlainObject(p) { return !!p && typeof p === 'object' && !Array.isArray(p) }

function describe(entry) {
  if (typeof entry === 'number') return `status ${entry}`
  if (Object.prototype.hasOwnProperty.call(entry, 'exact')) return `status ${entry.status} with the exact body ${JSON.stringify(entry.exact)}`
  if (entry.isArray) return `status ${entry.status} with ${entry.field}[]`
  return Object.prototype.hasOwnProperty.call(entry, 'field')
    ? `status ${entry.status} with ${entry.field}=${JSON.stringify(entry.equals)}`
    : `status ${entry.status}`
}

/**
 * @param {{status: unknown, body?: unknown}} res
 * @param {{ok?: Array, disabled?: Array, blocked?: Array}} spec
 * @returns {{kind: 'ok'|'disabled'|'blocked'|'error', reason: string}}
 */
function classifyOutcome(res, spec) {
  const status = res && res.status
  if (!Number.isInteger(status)) return { kind: 'error', reason: 'no HTTP status (network error or timeout)' }
  const parsed = parseBody(res.body)
  const s = spec || {}
  for (const kind of ['disabled', 'blocked', 'ok']) {
    for (const entry of s[kind] || []) {
      if (!matches(entry, status, parsed)) continue
      if (kind === 'ok' && !isPlainObject(parsed)) continue   // success needs a JSON object body
      return { kind, reason: describe(entry) }
    }
  }
  let reason = `unexpected status ${status}`
  const okStatus = (s.ok || []).some((e) => (typeof e === 'number' ? e : e && e.status) === status)
  if (okStatus) reason = `status ${status} without the expected JSON success body`
  if (status === 401) reason += ' (authentication refused)'
  else if (status === 403) reason += ' (forbidden)'
  else if (status === 429) reason += ' (rate limited)'
  else if (status >= 500) reason += ' (server error)'
  return { kind: 'error', reason }
}

/** Map a kind to the process exit code. */
function exitCodeFor(kind) {
  switch (kind) {
    case 'ok': return EXIT_OK
    case 'disabled': return EXIT_DISABLED
    case 'blocked': return EXIT_BLOCKED
    default: return EXIT_ERROR
  }
}

module.exports = { EXIT_OK, EXIT_ERROR, EXIT_DISABLED, EXIT_BLOCKED, classifyOutcome, exitCodeFor, parseBody }
