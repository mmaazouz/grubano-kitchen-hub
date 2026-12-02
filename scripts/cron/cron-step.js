'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   cron-step.js — R107: runs ONE cron command inside a workflow step and decides the colour.

     node scripts/cron/cron-step.js <label> -- <command> [args...]

   Exit-code contract (see cron-outcome.js): 0 → green · 3 (flag off by design, exact predefined
   response) → green with a ::warning title=cron <label> annotation · 4 (documented business
   block) → same · anything else (1, a
   signal, a spawn failure, any other code) → `::error::` + exit 1, so the step goes RED.
   There is deliberately NO `|| echo` anywhere: a failure can no longer be swallowed.
   ═══════════════════════════════════════════════════════════════════════════════ */

const { spawnSync } = require('child_process')
const { EXIT_OK, EXIT_ERROR, EXIT_DISABLED, EXIT_BLOCKED } = require('./cron-outcome.js')

/** Pure: translate a child's exit status into { code, message }. */
function decide(label, status, signal) {
  if (status === EXIT_OK) return { code: 0, message: null }
  if (status === EXIT_DISABLED) return { code: 0, message: `::warning title=cron ${label}::${label}: disabled (feature flag off, exact predefined response) — expected` }
  if (status === EXIT_BLOCKED) return { code: 0, message: `::warning title=cron ${label}::${label}: blocked (documented business code) — expected` }
  const how = status === null ? `signal ${signal ?? 'unknown'}` : `exit ${status}`
  return { code: EXIT_ERROR, message: `::error title=cron ${label}::${label} failed (${how})` }
}

function main(argv) {
  const sep = argv.indexOf('--')
  if (argv.length < 3 || sep !== 1 || sep === argv.length - 1) {
    console.error('::error::usage: cron-step.js <label> -- <command> [args...]')
    return EXIT_ERROR
  }
  const label = argv[0]
  const [cmd, ...args] = argv.slice(sep + 1)
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: process.env })
  if (r.error) {
    console.error(`::error::${label} could not start (${r.error.code || r.error.name})`)
    return EXIT_ERROR
  }
  const d = decide(label, r.status, r.signal)
  if (d.message) (d.code === 0 ? console.log : console.error)(d.message)
  return d.code
}

module.exports = { decide, main }

if (require.main === module) process.exit(main(process.argv.slice(2)))
