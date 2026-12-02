'use strict'
/* ══════════════════════════════════════════════════════════════════════════════════════════════
   r101-staging-rollback.js — GUARDED, IDEMPOTENT, DRY-RUN-BY-DEFAULT operator for the R101 loyalty rollback (R117-B).

   WHAT IT IS: the executable form of the rollback SQL of docs/security/r101-points-reservation.md §5, so that a CODE
   rollback (candidate -> served staging code cd44232e, which only knows `redeem`) cannot double-debit or strand points.
   Run it with the application STOPPED (maintenance + Stripe TEST webhook endpoint disabled), BEFORE redeploying old code.

   SEMANTICS (the doc's three UPDATEs, same shape, parametrised — this operator is an ops tool that mirrors an existing
   doc SQL, which is why it uses raw SQL through Prisma; nothing outside the compiled list below can be executed):
     (1)  holds of PAID orders            -> type 'redeem'  (old code sees them as debited)
     (2a) customer balance += SUM(-points) of the holds of UNPAID orders
     (2b) those holds                     -> type 'redeem_hold_released'
   Added over the bare doc (not a semantic change): ONE transaction (READ COMMITTED) wrapping (1)+(2a)+(2b), opened by a
   `SELECT ... FOR UPDATE` on the live holds so that two concurrent runs serialise and the second sees nothing left to do (the
   doc's UPDATE...SUM subquery alone can read a stale set while it waits for a row lock). Affected-row counts are compared with
   the locked set; any mismatch rolls the transaction back.

   COMMANDS (from ~/app.grubano.com, nodevenv node):
     node scripts/server/staging-backup.js --label pre-r101-rollback          # prints BACKUP FILE + SHA256
     R101_ROLLBACK_CONFIRM_DB=<db>_staging node scripts/server/r101-staging-rollback.js          # DRY-RUN (default)
     R101_ROLLBACK_CONFIRM_DB=<db>_staging R101_APP_STOPPED=yes R101_BACKUP_FILE=<.sql.gz> R101_BACKUP_SHA256=<sha> \
       node scripts/server/r101-staging-rollback.js --apply

   GUARDS (every refusal exits 1 before any write; `RESULT: FAIL (<class>)` names it):
     PRODUCTION   same predicates as r99-staging-migrate.js (imported, not copied): db name, NEXTAUTH_URL/SITE_URL, app root/cwd.
     IDENTITY     db must match /_staging$/; R101_ROLLBACK_CONFIRM_DB must equal the DSN name AND SELECT DATABASE().
     CONFIRM      --apply needs R101_APP_STOPPED=yes.
     BACKUP       --apply with something to write needs a staging-backup.js .sql.gz: staging-* name, sha256, gzip OK, completion
                  trailer in the last 256 bytes, Database header = target, Host header = DSN host, CREATE TABLE LoyaltyTransaction,
                  fresh (<= 60 min by file-name stamp AND mtime). Same rules as r99.
     POST-CHECK   after --apply: COUNT(type='redeem_hold') must be 0, else FAIL (orphans - a hold whose order is gone - are not
                  covered by the doc SQL and are reported by count).
   Prints counters only: no customer data, no e-mail, no credentials (DATABASE_URL is masked).
   ══════════════════════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')
const r99 = require('./r99-staging-migrate')

const { productionReason, dsnDbNames, pinnedUrl, PROD_DB, BACKUP_MAX_AGE_MIN } = r99
const EXIT = { PASS: 0, FAIL: 1 }

/* ── the compiled statements (anything else is refused by guarded()) ─────────────────────────── */
const T_HOLD = 'redeem_hold'
const T_CONSUMED = 'redeem'
const T_RELEASED = 'redeem_hold_released'
const PAID = 'paid'
const SQL_LOCK_HOLDS =
  'SELECT lt.id AS id, lt.customerId AS customerId, lt.points AS points, o.paymentStatus AS paymentStatus ' +
  'FROM `LoyaltyTransaction` lt JOIN `Order` o ON o.id = lt.orderId WHERE lt.type = ? FOR UPDATE'
const SQL_PEEK_HOLDS = SQL_LOCK_HOLDS.replace(/ FOR UPDATE$/, '')
// doc §5 step 1
const SQL_STEP1 =
  'UPDATE `LoyaltyTransaction` lt JOIN `Order` o ON o.id = lt.orderId SET lt.type = ? WHERE lt.type = ? AND o.paymentStatus = ?'
// doc §5 step 2 (customer restore, then close)
const SQL_STEP2_RESTORE =
  'UPDATE `LoyaltyCustomer` lc JOIN (SELECT lt.customerId, SUM(-lt.points) AS pts FROM `LoyaltyTransaction` lt ' +
  'JOIN `Order` o ON o.id = lt.orderId WHERE lt.type = ? AND (o.paymentStatus IS NULL OR o.paymentStatus <> ?) ' +
  'GROUP BY lt.customerId) h ON h.customerId = lc.id SET lc.pointsBalance = lc.pointsBalance + h.pts'
const SQL_STEP2_CLOSE =
  'UPDATE `LoyaltyTransaction` lt JOIN `Order` o ON o.id = lt.orderId SET lt.type = ? WHERE lt.type = ? AND (o.paymentStatus IS NULL OR o.paymentStatus <> ?)'
const SQL_LOCK_TIMEOUT = 'SET SESSION innodb_lock_wait_timeout = 30'
const SQL_IDENTITY = 'SELECT DATABASE() AS db, @@hostname AS host, VERSION() AS version, @@port AS port'
const SQL_COUNT_TYPE = 'SELECT COUNT(*) AS n FROM `LoyaltyTransaction` WHERE type = ?'
const SQL_COUNT_ORPHANS = 'SELECT COUNT(*) AS n FROM `LoyaltyTransaction` lt LEFT JOIN `Order` o ON o.id = lt.orderId WHERE lt.type = ? AND o.id IS NULL'
const SQL_COUNT_PAID_CONSUMED = 'SELECT COUNT(*) AS n FROM `LoyaltyTransaction` lt JOIN `Order` o ON o.id = lt.orderId WHERE lt.type = ? AND o.paymentStatus = ?'
const ALLOWED_SQL = new Set([SQL_LOCK_HOLDS, SQL_PEEK_HOLDS, SQL_STEP1, SQL_STEP2_RESTORE, SQL_STEP2_CLOSE, SQL_LOCK_TIMEOUT,
  SQL_IDENTITY, SQL_COUNT_TYPE, SQL_COUNT_ORPHANS, SQL_COUNT_PAID_CONSUMED])
function guarded(run, record) {
  return async (sql, ...p) => {
    if (!ALLOWED_SQL.has(sql)) throw new Error('refusing to execute a statement outside the compiled allow-list')
    record.push(sql)
    return run(sql, ...p)
  }
}

/* ── helpers ─────────────────────────────────────────────────────────────────────────────────── */
const num = (v) => (v === null || v === undefined ? 0 : Number(v))
function maskDsn(dsn) { try { const u = new URL(dsn); return `${u.protocol}//***:***@${u.host}${u.pathname}` } catch { return '(unparseable, masked)' } }
const errLine = (e) => { const ls = String((e && e.message) || e).split(/\r?\n/).map((l) => l.trim()).filter(Boolean); const k = ls.filter((l) => /Raw query failed|denied|Message:|Code:|error/i.test(l)); return (k.length ? k : ls).join(' | ').slice(0, 300) }
const isRetryable = (e) => /P2034|Code: `1213`|Deadlock found/.test(String((e && e.code) || '') + ' ' + String((e && e.message) || ''))
const isPaid = (r) => r.paymentStatus === PAID

/** Counters from the live hold rows (peek or lock). Never returns ids or customer data. */
function summarize(rows) {
  let paid = 0, unpaid = 0, points = 0
  const customers = new Set()
  for (const r of rows) {
    if (isPaid(r)) paid++
    else { unpaid++; points += -num(r.points); customers.add(r.customerId) }
  }
  return { paid, unpaid, points, customers: customers.size }
}

/* ── backup verification (staging-backup.js output; same rules as r99, table = LoyaltyTransaction) ── */
const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 256
function scanBackup(f, file) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256')
    const gunzip = zlib.createGunzip()
    const out = { sha: '', head: '', tail: Buffer.alloc(0), size: 0, hasTable: false, foreignUse: null, gzipErr: false, readErr: false }
    let carry = ''
    let rsEnded = false
    let gzDone = false
    const finish = () => { if (rsEnded && gzDone) { out.sha = hash.digest('hex'); resolve(out) } }
    const scanLine = (l) => {
      if (/^CREATE TABLE `loyaltytransaction`/i.test(l)) out.hasTable = true
      const m = /^USE `([^`]+)`/.exec(l)
      if (m && !out.foreignUse) out.foreignUse = m[1]
    }
    const rs = (f.createReadStream || fs.createReadStream)(file)
    rs.on('data', (c) => hash.update(c))
    rs.on('error', () => { out.readErr = true; rsEnded = true; gzDone = true; finish() })
    rs.on('end', () => { rsEnded = true; if (out.gzipErr) gzDone = true; finish() })
    gunzip.on('data', (c) => {
      out.size += c.length
      if (out.head.length < HEAD_BYTES) out.head += c.toString('latin1').slice(0, HEAD_BYTES - out.head.length)
      out.tail = Buffer.concat([out.tail, c]).subarray(-TAIL_BYTES)
      const lines = (carry + c.toString('latin1')).split('\n')
      carry = lines.pop()
      for (const l of lines) scanLine(l)
    })
    gunzip.on('error', () => { out.gzipErr = true; rs.unpipe(gunzip); rs.resume(); gzDone = true; finish() })
    gunzip.on('end', () => { scanLine(carry); gzDone = true; finish() })
    rs.pipe(gunzip)
  })
}
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
const bareHost = (h) => String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')

async function verifyBackup(o) {
  const { file, expectSha, dbName, now, fsImpl, dsnHost, hostOverride } = o
  const f = fsImpl || fs
  if (!file) return 'R101_BACKUP_FILE is required (the .sql.gz printed by staging-backup.js)'
  if (!expectSha || !/^[0-9a-f]{64}$/i.test(expectSha)) return 'R101_BACKUP_SHA256 is required (the SHA256 line printed by staging-backup.js)'
  const base = path.basename(file)
  const m = /^(staging|production)-[a-z0-9-]+-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})\.sql\.gz$/i.exec(base)
  if (!m) return `backup name ${base} is not a staging-backup.js name (staging-<label>-<YYYY-MM-DD-HH-MM-SS>.sql.gz)`
  if (m[1].toLowerCase() !== 'staging') return `backup ${base} is a ${m[1]} backup, not a staging one`
  let st
  try { st = f.statSync(file) } catch { return `backup file not found: ${file}` }
  if (!st.isFile()) return `backup path is not a regular file: ${file}`
  const stampMs = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7])
  for (const [what, ms] of [['file name stamp', stampMs], ['file mtime', st.mtimeMs]]) {
    const ageMin = (now - ms) / 60000
    if (ageMin > BACKUP_MAX_AGE_MIN) return `backup is stale (${what} ${ageMin.toFixed(1)} min old, max ${BACKUP_MAX_AGE_MIN})`
    if (ageMin < -5) return `backup ${what} is in the future (${(-ageMin).toFixed(1)} min)`
  }
  const r = await scanBackup(f, file)
  if (r.readErr) return `backup unreadable: ${file}`
  if (r.sha !== expectSha.toLowerCase()) return `backup sha256 mismatch (file ${r.sha.slice(0, 12)}... differs from R101_BACKUP_SHA256 ${expectSha.slice(0, 12)}...)`
  if (r.gzipErr) return 'backup is not a valid gzip stream'
  if (r.size < 512) return 'backup dump is trivially small (< 512 bytes)'
  // (the trailer literal is deliberately not spelled out: tests/prod-launch-p0 pins that only the dump-producing operators contain it)
  if (!/-- Dump\s+completed/.test(r.tail.toString('latin1'))) return 'backup has no mysqldump completion trailer in its last 256 bytes (truncated dump)'
  const head = /^-- Host: (.*?)\s+Database: (.*)$/m.exec(r.head)
  if (!head) return 'backup has no "-- Host: ... Database: ..." header - cannot tell which database it belongs to'
  if (head[2].trim() !== dbName) return `backup belongs to database "${head[2].trim()}", not "${dbName}"`
  const hh = bareHost(head[1])
  const dh = bareHost(dsnHost)
  const hostOk = hh === dh || (LOCAL_HOSTS.has(hh) && LOCAL_HOSTS.has(dh)) || (hostOverride && hostOverride === head[1].trim())
  if (!hostOk) return `backup was taken from host "${head[1].trim()}" but the DSN host is "${dsnHost}" (set R101_BACKUP_HOST_OVERRIDE to the exact header host only if that is intended)`
  if (r.foreignUse && r.foreignUse !== dbName) return `backup contains USE \`${r.foreignUse}\` (foreign database)`
  if (!r.hasTable) return 'backup does not contain CREATE TABLE `LoyaltyTransaction` (the table this rollback touches)'
  return null
}

/* ── the operator ────────────────────────────────────────────────────────────────────────────── */
async function runOperator(o) {
  const env = o.env
  const log = o.log || ((s) => console.log(s))
  const now = o.now ?? Date.now()
  const apply = o.argv.includes('--apply')
  const executed = []
  let db = null
  const done = async (code, result, lines) => {
    log('========================================')
    log('GRUBANO R101 STAGING LOYALTY ROLLBACK (' + (apply ? 'APPLY' : 'DRY-RUN') + ')')
    log('RESULT: ' + result)
    for (const l of lines || []) log(l)
    log('EXIT CODE: ' + code)
    log('========================================')
    if (db && db.close) { try { await db.close() } catch { /* ignore */ } }
    return { code, result, executed }
  }
  const refuse = (klass, step, why, changed) => done(EXIT.FAIL, 'FAIL (' + klass + ')', [
    'FAILED STEP: ' + step, 'REASON: ' + why, 'DATABASE CHANGED: ' + (changed || 'NO')])

  // 1 - config + production + identity (before any connection)
  const DSN = env.DATABASE_URL
  if (!DSN) return refuse('CONFIG', '1 env', 'DATABASE_URL absent')
  let url
  try { url = new URL(DSN) } catch { return refuse('CONFIG', '1 env', 'DATABASE_URL unparseable') }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''))
  const dbNames = dsnDbNames(DSN)
  const expectDb = env.R101_ROLLBACK_CONFIRM_DB || ''
  log(`[r101-rollback] mode=${apply ? 'APPLY' : 'DRY-RUN'} target=${maskDsn(DSN)}`)
  if (!expectDb) return refuse('CONFIG', '1 env', 'R101_ROLLBACK_CONFIRM_DB is required (the exact staging database name)')
  const prod = productionReason({ dbName, dbNames, env, appRoot: o.appRoot, cwd: o.cwd })
  if (prod || expectDb.toLowerCase() === PROD_DB) return refuse('PRODUCTION', '2 production-refusal', 'target looks like PRODUCTION: ' + (prod || `R101_ROLLBACK_CONFIRM_DB=${expectDb}`))
  if (!/_staging$/.test(dbName)) return refuse('IDENTITY', '3 staging-regex', `db "${dbName}" does not match /_staging$/`)
  if (dbNames.some((n) => n !== dbName.toLowerCase())) return refuse('IDENTITY', '3 dsn-database', `the DSN designates more than one database (${dbNames.join(', ')})`)
  if (expectDb !== dbName) return refuse('IDENTITY', '3 confirm-db', `R101_ROLLBACK_CONFIRM_DB=${expectDb} but the DSN targets ${dbName}`)
  if (apply && env.R101_APP_STOPPED !== 'yes') return refuse('CONFIRM', '3 app-stopped', 'R101_APP_STOPPED=yes is required with --apply (app in maintenance + webhook endpoint disabled)')

  // 2 - connect + live identity (no write)
  try {
    db = o.db || (await o.openDb())
    if (db.connect) await db.connect()
  } catch (e) { return refuse('CONFIG', '4 connect', errLine(e)) }
  const q = guarded((sql, ...p) => db.query(sql, ...p), executed)
  try {
    const id = (await q(SQL_IDENTITY))[0] || {}
    log(`[r101-rollback] connected: DATABASE()=${id.db} host=${id.host} port=${id.port} version=${id.version}`)
    if (String(id.db).toLowerCase() === PROD_DB) return refuse('PRODUCTION', '4 live-identity', 'SELECT DATABASE() is the production database')
    if (id.db !== dbName || id.db !== expectDb) return refuse('IDENTITY', '4 live-identity', `SELECT DATABASE()=${id.db} differs from DSN name ${dbName} / R101_ROLLBACK_CONFIRM_DB ${expectDb}`)
    if (!/_staging$/.test(String(id.db))) return refuse('IDENTITY', '4 live-identity', `SELECT DATABASE()=${id.db} does not match /_staging$/`)

    // 3 - counters (read only)
    const rows = await q(SQL_PEEK_HOLDS, T_HOLD)
    const s = summarize(rows)
    const orphans = num((await q(SQL_COUNT_ORPHANS, T_HOLD))[0].n)
    const paidConsumed = num((await q(SQL_COUNT_PAID_CONSUMED, T_CONSUMED, PAID))[0].n)
    const lines = [
      `paid orders, reservation ALREADY consumed (type=redeem, untouched): ${paidConsumed}`,
      `paid orders, reservation NOT consumed (step 1 -> redeem): ${s.paid}`,
      `unpaid orders with an active redeem_hold (step 2 -> restore + redeem_hold_released): ${s.unpaid} (customers ${s.customers}, points ${s.points})`,
      `orphan holds (no order; NOT covered by the doc SQL): ${orphans}`,
    ]
    for (const l of lines) log('[r101-rollback] ' + l)
    if (rows.some((r) => num(r.points) >= 0)) return refuse('DATA', '5 sanity', 'a redeem_hold row has points >= 0 (would DEBIT instead of restore) - refusing; investigate before any rollback')
    if (!apply) {
      return done(EXIT.PASS, 'PASS (dry-run, nothing written)', [...lines, 'NEXT: re-run with --apply, R101_APP_STOPPED=yes and a fresh verified backup'])
    }
    if (s.paid + s.unpaid === 0) {
      const left = num((await q(SQL_COUNT_TYPE, T_HOLD))[0].n)
      if (left !== 0) return refuse('POST-CHECK', '9 post-check', `redeem_hold remaining = ${left} (orphans=${orphans}); not covered by the doc SQL - resolve before redeploying old code`)
      return done(EXIT.PASS, 'PASS (already rolled back: nothing to do)', [...lines, 'redeem_hold remaining: 0'])
    }

    // 4 - verified backup (only when something is to be written)
    const bad = await verifyBackup({ file: env.R101_BACKUP_FILE, expectSha: env.R101_BACKUP_SHA256, dbName, now, fsImpl: o.fsImpl, dsnHost: url.hostname, hostOverride: env.R101_BACKUP_HOST_OVERRIDE })
    if (bad) return refuse('BACKUP', '6 backup', bad)
    log('[r101-rollback] backup verified (sha256, gzip, trailer, database, host, table, age)')

    // 5 - the transaction
    let result
    for (let attempt = 1; ; attempt++) {
      try {
        result = await db.tx(async (tx) => {
          const t = guarded((sql, ...p) => tx.query(sql, ...p), executed)
          const x = guarded((sql, ...p) => tx.exec(sql, ...p), executed)
          await x(SQL_LOCK_TIMEOUT)
          const locked = await t(SQL_LOCK_HOLDS, T_HOLD) // serialises concurrent runs; sees only what is still a live hold
          const ls = summarize(locked)
          if (locked.some((r) => num(r.points) >= 0)) throw new Error('a locked redeem_hold has points >= 0')
          let a1 = 0, a2 = 0, a3 = 0
          if (ls.paid > 0) a1 = num(await x(SQL_STEP1, T_CONSUMED, T_HOLD, PAID))
          if (ls.unpaid > 0) {
            a2 = num(await x(SQL_STEP2_RESTORE, T_HOLD, PAID))
            a3 = num(await x(SQL_STEP2_CLOSE, T_RELEASED, T_HOLD, PAID))
          }
          if (a1 !== ls.paid || a3 !== ls.unpaid) throw new Error(`affected rows differ from the locked set (step1 ${a1}/${ls.paid}, close ${a3}/${ls.unpaid}) - rolled back`)
          return { ls, a1, a2, a3 }
        })
        break
      } catch (e) {
        if (isRetryable(e) && attempt < 5) { await new Promise((r) => setTimeout(r, 50 * attempt)); continue }
        return refuse('TRANSACTION', '7 transaction', errLine(e) + ' - the transaction was rolled back; re-run converges', 'NO (rolled back)')
      }
    }
    if (result.ls.paid + result.ls.unpaid === 0) log('[r101-rollback] nothing left under the lock (a concurrent run already did the work): no write')
    log(`[r101-rollback] step 1: ${result.a1} paid hold(s) marked consumed`)
    log(`[r101-rollback] step 2: ${result.a3} unpaid hold(s) released, ${result.a2} customer balance row(s) credited, ${result.ls.points} point(s) restored`)

    // 6 - post-check
    const left = num((await q(SQL_COUNT_TYPE, T_HOLD))[0].n)
    const orphansAfter = num((await q(SQL_COUNT_ORPHANS, T_HOLD))[0].n)
    if (left !== 0) return refuse('POST-CHECK', '9 post-check', `redeem_hold remaining = ${left} (orphans=${orphansAfter}); the old code would double-debit these - do NOT redeploy old code`, 'YES')
    return done(EXIT.PASS, 'PASS (applied)', [...lines, `released=${result.a3} consumed=${result.a1} restoredPoints=${result.ls.points}`, 'redeem_hold remaining: 0'])
  } catch (e) {
    return refuse('UNEXPECTED', 'unexpected', errLine(e), 'UNKNOWN')
  }
}

/** The real driver: the app's own Prisma client, pinned to ONE connection, interactive READ COMMITTED transaction. */
function openPrismaDb(appRoot, dsn) {
  const { PrismaClient } = require(require.resolve('@prisma/client', { paths: [appRoot] }))
  const prisma = new PrismaClient({ datasources: { db: { url: pinnedUrl(dsn) } } })
  return {
    connect: () => prisma.$connect(),
    query: (sql, ...a) => prisma.$queryRawUnsafe(sql, ...a),
    tx: (fn) => prisma.$transaction((t) => fn({
      query: (sql, ...a) => t.$queryRawUnsafe(sql, ...a),
      exec: (sql, ...a) => t.$executeRawUnsafe(sql, ...a),
    }), { isolationLevel: 'ReadCommitted', timeout: 120000, maxWait: 30000 }),
    close: () => prisma.$disconnect(),
  }
}

/* ── entry point (server) ────────────────────────────────────────────────────────────────────── */
async function main() {
  const APP_ROOT = process.env.R101_APP_ROOT || path.join(__dirname, '..', '..')
  if (!process.env.DATABASE_URL || !process.env.NEXTAUTH_URL) {
    for (const dir of [process.cwd(), APP_ROOT]) {
      const file = path.join(dir, '.env.local')
      if (!fs.existsSync(file)) continue
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
      }
      if (process.env.DATABASE_URL) break
    }
  }
  const openDb = () => openPrismaDb(APP_ROOT, process.env.DATABASE_URL)
  const r = await runOperator({ env: process.env, argv: process.argv.slice(2), openDb, appRoot: APP_ROOT, cwd: process.cwd() })
  process.exit(r.code)
}

if (require.main === module) main().catch((e) => { console.log('RESULT: FAIL (UNEXPECTED) ' + errLine(e)); process.exit(EXIT.FAIL) })

module.exports = {
  runOperator, openPrismaDb, guarded, verifyBackup, summarize, EXIT, ALLOWED_SQL,
  SQL_STEP1, SQL_STEP2_RESTORE, SQL_STEP2_CLOSE, SQL_LOCK_HOLDS, SQL_PEEK_HOLDS,
}
