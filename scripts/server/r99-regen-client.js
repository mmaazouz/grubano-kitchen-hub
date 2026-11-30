'use strict'
/* ══════════════════════════════════════════════════════════════════════════════════════════════
   r99-regen-client.js — ONE-SHOT, FAIL-CLOSED, IDEMPOTENT: regenerate the server's Prisma client
   against the deployed R99 schema and restart Passenger (derived from dprime-regen-client.js, whose
   REQUIRED field list is D′-specific and therefore NOT reusable as is).

     ~/nodevenv/app.grubano.com/24/bin/node ~/app.grubano.com/scripts/server/r99-regen-client.js

   Run AFTER r99-staging-migrate.js has applied the additive migration and the R99 schema/code is
   deployed. PRODUCTION REFUSAL FIRST (exit 11): APP_ROOT, cwd, the process env and each .env.local it would
   load (NEXTAUTH_URL, SITE_URL, DATABASE_URL names) are tested with the migrate operator's own predicates.
   restart.txt is written ONLY inside an app.grubano.com tree (elsewhere: reported NOT TOUCHED).
   R99_VERIFY_FIELDS may only APPEND to the required fields. Steps (abort NON-ZERO on the first failure): 0 deployed SHA pin (R99_EXPECT_SHA, optional)
   → 1 deployed prisma/schema.prisma carries ServiceInvoice.stripeCheckoutAmountCents and the
   StripePaymentException model → 2 prisma generate (pinned 5.22.0, no shell) → 3 "Generated Prisma
   Client" marker → 4 generated index.d.ts exposes the fields in the MODEL-SCOPED scalar enums →
   5 touch tmp/restart.txt and read it back. The Passenger reload itself is asynchronous and NOT
   proven here. NO DB read/write, no gate, no flag, no Stripe, no e-mail, no money, no secret.
   ══════════════════════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
// The production predicates are the migrate operator's own (one implementation, one test).
const { productionReason, dsnDbNames } = require('./r99-staging-migrate.js')

const APP_ROOT = process.env.R99_APP_ROOT || path.join(__dirname, '..', '..')
/** Founder pin (R99): when set, the DEPLOYED build must be exactly this SHA or the run refuses. */
const EXPECT_SHA = process.env.R99_EXPECT_SHA || ''
/** The R99 fields (docs/security/r99-stripe-durable-trace.md §2), with the model each one must belong to. */
const REQUIRED = [
  { model: 'ServiceInvoice', field: 'stripeCheckoutAmountCents' },
  { model: 'StripePaymentException', field: 'eventId' },
  { model: 'StripePaymentException', field: 'state' },
  { model: 'StripePaymentException', field: 'attempts' },
]
/** R99_VERIFY_FIELDS (local negative-control hook, never set on the server): `Model.field,…` — a bare field means
 *  ServiceInvoice.<field>. It can only APPEND to REQUIRED, never replace or shrink it. */
function parseVerifyFields(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean).map((f) => {
    const [model, field] = f.includes('.') ? f.split('.') : ['ServiceInvoice', f]
    return { model, field }
  })
}
const verifyList = (raw) => REQUIRED.concat(parseVerifyFields(raw))
const VERIFY = verifyList(process.env.R99_VERIFY_FIELDS)

/** restart.txt is touched ONLY inside an app.grubano.com tree (the staging app); anywhere else: never. */
function restartTarget(appRoot) {
  const root = path.resolve(appRoot)
  if (path.basename(root) !== 'app.grubano.com') return null
  const rf = path.join(root, 'tmp', 'restart.txt')
  return rf.startsWith(root + path.sep) ? rf : null
}

/** KEY=VALUE pairs of a .env.local (read-only; nothing is written to process.env). */
function readEnvFile(file) {
  const out = {}
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  } catch { /* absent */ }
  return out
}

function pass(o) {
  console.log('========================================')
  console.log('GRUBANO R99 CLIENT REGENERATION')
  console.log('RESULT: PASS')
  console.log('DEPLOYED BUILD: ' + (o.deployed || 'NOT PINNED (R99_EXPECT_SHA unset)'))
  console.log('PRISMA GENERATE: ' + o.generate)
  console.log('CLIENT FIELDS: ' + o.fields)
  console.log('PASSENGER RESTART: ' + o.restart)
  console.log('MONEY MOVED: NO — no DB write, no schema change, no gate, no flag, no Stripe, no e-mail')
  console.log('VERIFY: the reload is asynchronous and is NOT proven here — check a B2B webhook/invoice read after reload')
  console.log('        (e.g. a prestataire invoice read) must succeed once Passenger has reloaded.')
  console.log('SAFE TO CONTINUE: YES')
  console.log('========================================')
  process.exit(0)
}
function fail(step, action, code) {
  console.log('========================================')
  console.log('GRUBANO R99 CLIENT REGENERATION')
  console.log('RESULT: FAIL')
  console.log('FAILED STEP: ' + step)
  console.log('SAFE TO CONTINUE: NO')
  console.log('ACTION: ' + (action || 'RETURN THIS OUTPUT TO CLAUDE CODE'))
  console.log('========================================')
  process.exit(code || 1)
}

/** The body of `model <Name> { … }` in a Prisma schema, or null. */
function modelBody(schema, model) {
  const m = new RegExp('(^|\\n)model\\s+' + model + '\\s*\\{').exec(schema)
  if (!m) return null
  const start = m.index + m[0].length
  const end = schema.indexOf('\n}', start)
  return end < 0 ? null : schema.slice(start, end)
}

function main() {
  // ── P. PRODUCTION REFUSAL (exit 11) — before anything is read, generated or touched ─────────
  // Checked against: APP_ROOT, cwd, the process env, and EACH .env.local that would be loaded (cwd, app root):
  // NEXTAUTH_URL / SITE_URL and every database name DATABASE_URL designates (decoded, any case, ?database=).
  const cwd = process.cwd()
  const views = [{ label: 'process env', env: process.env }]
  for (const dir of [cwd, APP_ROOT]) {
    const file = path.join(dir, '.env.local')
    if (fs.existsSync(file)) views.push({ label: file, env: readEnvFile(file) })
  }
  for (const v of views) {
    const names = v.env.DATABASE_URL ? dsnDbNames(v.env.DATABASE_URL) : []
    const prod = productionReason({ dbName: names[0] || '', dbNames: names, env: v.env, appRoot: APP_ROOT, cwd })
    if (prod) return fail('P production-refusal (' + v.label + '): target looks like PRODUCTION: ' + prod, 'run on STAGING only (~/app.grubano.com)', 11)
  }

  // ── 0. the DEPLOYED BUILD must be the one the founder pinned (R99) ─────────────────────
  // Read-only: public/version.json is a static artifact stamped by the deploy. It proves WHICH
  // build the files on disk came from — regenerating a client against a schema from another
  // deploy is exactly the mismatch this operator exists to prevent.
  let deployed = 'NOT PINNED (R99_EXPECT_SHA unset)'
  if (EXPECT_SHA) {
    let v = null
    try { v = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'public', 'version.json'), 'utf8')) } catch { /* absent */ }
    if (!v || !v.commit) return fail('0 expect-sha: public/version.json unreadable — the deployed build cannot be identified', 'check the deploy, then re-run')
    const want = EXPECT_SHA.slice(0, 7)
    if (!String(v.commit).startsWith(want) && !String(v.shortCommit || '').startsWith(want)) {
      return fail('0 expect-sha: deployed ' + (v.shortCommit || v.commit) + ' ≠ expected ' + EXPECT_SHA, 'deploy the expected SHA first, then re-run')
    }
    deployed = (v.shortCommit || String(v.commit).slice(0, 7)) + ' (branch ' + (v.branch || '?') + ', build ' + (v.buildDate || '?') + ')'
    console.log('[r99-regen] deployed build:', deployed)
  }

  // ── 1. the DEPLOYED schema must carry the R99 fields, each on its own model ─────────────────
  const schemaPath = path.join(APP_ROOT, 'prisma', 'schema.prisma')
  if (!fs.existsSync(schemaPath)) return fail('1 env: prisma/schema.prisma not found under ' + APP_ROOT, 'run from the deployed app (~/app.grubano.com)')
  const schema = fs.readFileSync(schemaPath, 'utf8')
  for (const { model, field } of REQUIRED) {
    const body = modelBody(schema, model)
    if (body === null) return fail('1 env: model ' + model + ' not found in the deployed schema', 'RETURN THIS OUTPUT TO CLAUDE CODE')
    if (!new RegExp('(^|\\n)\\s*' + field + '\\s').test(body)) {
      return fail('1 env: the deployed schema lacks ' + model + '.' + field + ' (R99 schema not deployed)', 'deploy the R99 schema first, then re-run')
    }
  }

  // ── 2/3. prisma generate (pinned 5.22.0, the deploy workflow's own command, NO shell) ──────
  const localCli = path.join(APP_ROOT, 'node_modules', 'prisma', 'build', 'index.js')
  const binDir = path.dirname(process.execPath)
  const npxPath = [path.join(binDir, 'npx'), path.join(binDir, 'npx.cmd')].find((c) => fs.existsSync(c))
  console.log('[r99-regen] app root:', APP_ROOT)
  console.log('[r99-regen] node:', process.execPath)
  const runEnv = { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' }
  let genOut = ''
  let route = ''
  try {
    if (fs.existsSync(localCli)) {
      route = 'local CLI ' + path.relative(APP_ROOT, localCli)
      genOut = execFileSync(process.execPath, [localCli, 'generate'], { cwd: APP_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: runEnv })
    } else if (npxPath && process.platform !== 'win32') {
      route = 'npx prisma@5.22.0 (' + npxPath + ')'
      genOut = execFileSync(npxPath, ['prisma@5.22.0', 'generate'], { cwd: APP_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: runEnv })
    } else if (npxPath) {
      route = 'npx.cmd prisma@5.22.0'
      genOut = execFileSync('cmd.exe', ['/d', '/s', '/c', '"' + npxPath + '" prisma@5.22.0 generate'], { cwd: APP_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: runEnv })
    } else {
      return fail('3 prisma generate: no local CLI and no npx next to ' + process.execPath, 'run with the nodevenv node')
    }
  } catch (e) {
    const msg = String((e && (e.stderr || e.stdout || e.message)) || e).split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300)
    return fail('3 prisma generate failed via ' + route + ': ' + msg, 'check nodevenv / prisma 5.22.0 availability')
  }
  console.log('[r99-regen] generate route:', route)
  if (!/Generated Prisma Client/i.test(genOut)) return fail('3 prisma generate: no "Generated Prisma Client" marker in output', 'RETURN THIS OUTPUT TO CLAUDE CODE')

  // ── 4. PROVE the regenerated client exposes the R99 fields ON THE RIGHT MODELS ──────────────
  // A bare substring search would pass on a stale client that happens to mention the word
  // elsewhere, so each field is looked up inside its model's own scalar-field enum.
  const dts = [
    path.join(APP_ROOT, 'node_modules', '.prisma', 'client', 'index.d.ts'),
    path.join(APP_ROOT, 'node_modules', '@prisma', 'client', 'index.d.ts'),
  ].find((p) => fs.existsSync(p))
  if (!dts) return fail('4 verify: generated client index.d.ts not found', 'RETURN THIS OUTPUT TO CLAUDE CODE')
  const types = fs.readFileSync(dts, 'utf8')
  const missing = []
  for (const { model, field } of VERIFY) {
    const enumRe = new RegExp('const ' + model + 'ScalarFieldEnum:\\s*\\{([\\s\\S]*?)\\}')
    const m = enumRe.exec(types)
    if (!m) { missing.push(model + '.' + field + ' (no ' + model + 'ScalarFieldEnum in the generated client)'); continue }
    if (!new RegExp('(^|\\s)' + field + ':').test(m[1])) missing.push(model + '.' + field)
  }
  if (missing.length) return fail('4 verify: the regenerated client lacks ' + missing.join(', '), 'schema/client mismatch — RETURN THIS OUTPUT')

  // ── 5. Passenger restart (the same touch the deploy workflow performs) ─────────────────────
  // The touch is PROVEN by reading it back (content + a fresh mtime). The Passenger reload that
  // follows is asynchronous and is NOT proven here — a live read is what proves the new client is
  // live, and the report says so rather than implying a restart happened.
  let restart
  const rf = restartTarget(APP_ROOT)
  if (!rf) {
    restart = 'NOT TOUCHED (APP_ROOT ' + APP_ROOT + ' is not an app.grubano.com tree — restart.txt is only ever written there)'
  } else {
    try {
      fs.mkdirSync(path.dirname(rf), { recursive: true })
      const stamp = 'r99-regen ' + new Date().toISOString()
      fs.writeFileSync(rf, stamp)
      const readBack = fs.readFileSync(rf, 'utf8')
      const ageMs = Date.now() - fs.statSync(rf).mtimeMs
      if (readBack !== stamp) return fail('5 restart: tmp/restart.txt does not read back what was written')
      if (!(ageMs >= 0 && ageMs < 60_000)) return fail('5 restart: tmp/restart.txt mtime is not fresh (' + ageMs + ' ms)')
      restart = 'TOUCHED tmp/restart.txt (read back, mtime fresh) — reload is asynchronous, not proven here'
    } catch (e) {
      return fail('5 restart: could not touch tmp/restart.txt (' + String(e.message || e).slice(0, 120) + ')')
    }
  }

  return pass({
    deployed,
    generate: 'OK (' + route + ', marker present)',
    fields: 'VERIFIED (' + VERIFY.map((f) => f.model + '.' + f.field).join(', ') + ' in ' + path.relative(APP_ROOT, dts) + ', model-scoped)',
    restart,
  })
}

// Guarded so `require()` (a test reading the constants) never regenerates anything.
if (require.main === module) main()

module.exports = { REQUIRED, modelBody, parseVerifyFields, verifyList, restartTarget }
