'use strict'
/* ══════════════════════════════════════════════════════════════════════════════════════════════
   r99-staging-migrate.js — FAIL-CLOSED, IDEMPOTENT, DRY-RUN-BY-DEFAULT staging operator (R99/R105).

   Applies the additive R99 schema migration on STAGING (docs/security/r99-stripe-durable-trace.md §2)
   and proves, by itself, that it is safe. It is the exact sibling of dprime-staging-migrate.js
   (same driver — the server's own Prisma client —, same staging predicates, same PASS/FAIL block)
   with the guarantees R99 additionally requires:

     MARIADB ONLY (o2switch): `ADD COLUMN IF NOT EXISTS` / `CREATE TABLE IF NOT EXISTS`.
     Shape checks assert invariants (type family, nullability, default semantics, unique eventId, index
     column lists) so they hold across MariaDB 10.x / 11.4 / 12.x and MySQL 8 information_schema variants.
     NOT rehearsed on a native 11.4 server (proof ran on 12.3): that remains a human step.

   THE MIGRATION (nothing else, SQL is a compiled constant — never read from argv or env):
     ServiceInvoice.stripeCheckoutAmountCents  INT NULL
     StripePaymentException                    new table (unique eventId + 4 indexes)

   COMMANDS (run from ~/app.grubano.com with the nodevenv node, schema BEFORE code):
     node scripts/server/staging-backup.js --label pre-r99          # prints BACKUP FILE + SHA256
     R99_EXPECT_DB=<db>_staging R99_BACKUP_FILE=<.sql.gz> R99_BACKUP_SHA256=<sha> \
       node scripts/server/r99-staging-migrate.js                   # DRY-RUN (default, writes nothing)
     … R99_CONFIRM="I AUTHORIZE THE R99 STAGING MIGRATION" node scripts/server/r99-staging-migrate.js
     … --rollback                                                    # dry-run of the rollback
     … --rollback R99_APP_STOPPED=yes R99_ROLLBACK_CONFIRM="I AUTHORIZE THE R99 STAGING ROLLBACK" \
         R99_ROLLBACK_EXPORT=/abs/path/outside/app/file.json
   Then regenerate the client: scripts/server/r99-regen-client.js.

   GUARANTEES (each is a refusal with its own exit code, before any DESTRUCTIVE DDL):
     11 PRODUCTION  — db name deyi0010_grubano (any case / URL-encoding / trailing slash / ?database=),
                      or *grubano without _staging, NEXTAUTH_URL / SITE_URL on grubano.com (trailing dots
                      ignored; not app./business.), or app root / cwd under …/grubano.com.
     12 IDENTITY    — db name must match /_staging$/ ; R99_EXPECT_DB is REQUIRED and must equal the DSN
                      name AND `SELECT DATABASE()` on the live connection (host/version/port printed).
     13 BACKUP      — a staging-backup.js .sql.gz: staging-* name, sha256 (streamed) equals R99_BACKUP_SHA256,
                      gzip OK, completion trailer in the last 256 bytes, same database name, `-- Host:` header
                      equal to the DSN host (localhost ≡ 127.0.0.1 only when the DSN is local; otherwise
                      R99_BACKUP_HOST_OVERRIDE must equal the header host exactly), CREATE TABLE ServiceInvoice,
                      fresh (≤ 60 min by file name stamp AND mtime). Only needed when something is to be
                      written (an already-applied run is a no-op and needs none).
     14 SHAPE       — information_schema introspection. A StripePaymentException (or column) that exists
                      with a DIFFERENT shape is refused and reported — never altered. Collation differences
                      are a WARNING only. Tables named StripePaymentException_r99bak_* are never inspected.
     15 ROLLBACK    — NOTHING DESTRUCTIVE DONE (it may come AFTER the non-destructive RENAME: the table is kept).
                      Rollback refuses when StripePaymentException has rows (or the column holds values)
                      unless R99_ROLLBACK_EXPORT is a new absolute .json path outside the app root and any
                      `public` directory (else exit 10); the export is written and read back BEFORE any DDL.
                      ORDER: (1) re-count the exception rows vs the export (mismatch = exit 15, nothing done);
                      (2) RENAME TABLE (non-destructive); (3) re-count the column values (count + sum) vs the
                      export (mismatch = exit 15: table already renamed, column NOT dropped, no data deleted;
                      re-run with a NEW export path); (4) DROP COLUMN last.
     16 DDL FAILED  — a statement failed (re-run converges: only the missing objects are issued).
     17 VERIFY      — post-apply re-introspection / ServiceInvoice-count check failed. NEVER restore the
                      backup on a live app because of this: re-run in dry-run to inspect.
     10 CONFIG (incl. connection/auth failure, missing R99_APP_STOPPED), 18 UNEXPECTED.
     0 = PASS (applied, already applied = no-op, dry-run, or applied WITH WARNINGS: rows written by a live app).
   LOCK WAIT (R106): every DDL runs under `SET SESSION lock_wait_timeout = N` (default 30 s, R99_LOCK_WAIT_TIMEOUT = integer
   1..600, anything else = exit 10) on the SAME connection (the Prisma pool is pinned to 1 connection and the session value is
   re-read before each statement). A blocked ALTER therefore fails fast with exit 16 (nothing half-applied) instead of waiting
   for the server default (86400 s) while queueing every reader/writer of ServiceInvoice behind it.
   Dry-run is the DEFAULT: without the confirm sentence NOTHING is written (no DDL, no file).
   ROLLBACK IS A LAST RESORT: the additive objects are inert for the old code and the table holds
   proof of unapplied payments. Prefer leaving them. The rollback needs R99_APP_STOPPED=yes ("app stopped /
   OFFLINE" attestation); it RENAMEs the table to StripePaymentException_r99bak_<UTC stamp> (the data is
   kept atomically, never dropped) and drops only the new column after the export.

   IT MOVES NO MONEY: no gate, no flag, no Stripe, no e-mail, no .env.local write. DATABASE_URL is
   masked in every line printed. No `prisma db push`, no `--accept-data-loss`.
   ══════════════════════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')

const EXIT = { PASS: 0, CONFIG: 10, PROD: 11, IDENTITY: 12, BACKUP: 13, SHAPE: 14, ROLLBACK_DATA: 15, DDL: 16, VERIFY: 17, UNEXPECTED: 18 }
const CONFIRM_SENTENCE = 'I AUTHORIZE THE R99 STAGING MIGRATION'
const ROLLBACK_CONFIRM_SENTENCE = 'I AUTHORIZE THE R99 STAGING ROLLBACK'
const BACKUP_MAX_AGE_MIN = 60
const PROD_DB = 'deyi0010_grubano'
const NO_RESTORE = 'do NOT restore the backup; re-run in dry-run to inspect'

/* ── The migration. Verbatim from docs/security/r99-stripe-durable-trace.md §2 (pinned by a test). ── */
const SQL_ADD_COLUMN = 'ALTER TABLE `ServiceInvoice` ADD COLUMN IF NOT EXISTS `stripeCheckoutAmountCents` INTEGER NULL'
const SQL_CREATE_TABLE = [
  'CREATE TABLE IF NOT EXISTS `StripePaymentException` (',
  '    `id` VARCHAR(191) NOT NULL,',
  '    `eventId` VARCHAR(191) NOT NULL,',
  '    `eventType` VARCHAR(191) NOT NULL,',
  '    `channel` VARCHAR(191) NOT NULL,',
  '    `sessionId` VARCHAR(191) NULL,',
  '    `paymentIntentId` VARCHAR(191) NULL,',
  '    `targetType` VARCHAR(191) NOT NULL,',
  '    `targetId` VARCHAR(191) NULL,',
  '    `reason` VARCHAR(191) NOT NULL,',
  '    `amountTotal` INTEGER NULL,',
  '    `expectedCents` INTEGER NULL,',
  '    `currency` VARCHAR(191) NULL,',
  "    `state` VARCHAR(191) NOT NULL DEFAULT 'open',",
  '    `attempts` INTEGER NOT NULL DEFAULT 1,',
  '    `firstSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),',
  '    `lastSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),',
  '    `resolvedAt` DATETIME(3) NULL,',
  '    `resolution` VARCHAR(191) NULL,',
  '    `resolvedBy` VARCHAR(191) NULL,',
  '    UNIQUE INDEX `StripePaymentException_eventId_key`(`eventId`),',
  '    INDEX `StripePaymentException_state_firstSeenAt_idx`(`state`, `firstSeenAt`),',
  '    INDEX `StripePaymentException_sessionId_idx`(`sessionId`),',
  '    INDEX `StripePaymentException_paymentIntentId_idx`(`paymentIntentId`),',
  '    INDEX `StripePaymentException_targetType_targetId_idx`(`targetType`, `targetId`),',
  '    PRIMARY KEY (`id`)',
  ') DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
].join('\n')
/* Rollback (last resort): the column is dropped (doc §2 "Rollback") after the export; the table is RENAMEd, never dropped. */
const SQL_DROP_COLUMN = 'ALTER TABLE `ServiceInvoice` DROP COLUMN `stripeCheckoutAmountCents`'
const BAK_PREFIX = 'StripePaymentException_r99bak_'
const sqlRenameTable = (stamp) => 'RENAME TABLE `StripePaymentException` TO `' + BAK_PREFIX + stamp + '`'
const RENAME_RE = /^RENAME TABLE `StripePaymentException` (?:WAIT ([1-9]\d{0,2}) )?TO `StripePaymentException_r99bak_\d{14}`$/
/** The ONLY DDL this operator may ever send (the RENAME is matched by RENAME_RE: its stamp is dynamic). */
const ALLOWED_DDL = new Set([SQL_ADD_COLUMN, SQL_CREATE_TABLE, SQL_DROP_COLUMN])
/* MariaDB `WAIT n` (metadata-lock wait for THIS statement, seconds): `ALTER TABLE x WAIT n …` / `RENAME TABLE x WAIT n TO …`.
   CREATE TABLE IF NOT EXISTS takes no exclusive metadata lock on an existing table (it returns a warning), so it stays unchanged
   (the session lock_wait_timeout still covers it). The waited forms are matched by EXACT regexes, n = integer 1..600. */
const WAIT_ADD_RE = /^ALTER TABLE `ServiceInvoice` WAIT ([1-9]\d{0,2}) ADD COLUMN IF NOT EXISTS `stripeCheckoutAmountCents` INTEGER NULL$/
const WAIT_DROP_RE = /^ALTER TABLE `ServiceInvoice` WAIT ([1-9]\d{0,2}) DROP COLUMN `stripeCheckoutAmountCents`$/
const waitOk = (n) => Number(n) >= 1 && Number(n) <= 600
/** The compiled statement with its own `WAIT n` (n = the validated lock-wait seconds). Anything else is returned unchanged. */
function withWait(sql, n) {
  if (!Number.isInteger(n) || !waitOk(n)) throw new Error('withWait: n must be an integer 1..600')
  if (sql === SQL_ADD_COLUMN || sql === SQL_DROP_COLUMN) return sql.replace('ALTER TABLE `ServiceInvoice` ', 'ALTER TABLE `ServiceInvoice` WAIT ' + n + ' ')
  if (/^RENAME TABLE `StripePaymentException` TO /.test(sql)) return sql.replace('`StripePaymentException` TO ', '`StripePaymentException` WAIT ' + n + ' TO ')
  return sql
}
const isAllowedDdl = (sql) => {
  if (ALLOWED_DDL.has(sql)) return true
  for (const re of [RENAME_RE, WAIT_ADD_RE, WAIT_DROP_RE]) { const m = re.exec(sql); if (m) return m[1] === undefined || waitOk(m[1]) }
  return false
}
/** The single door to DDL: anything outside the compiled allow-list throws before reaching the driver. */
function guardedExec(db, record) {
  return async (sql) => {
    if (!isAllowedDdl(sql)) throw new Error('refusing to execute a statement outside the compiled allow-list')
    record.push(sql)
    return db.exec(sql)
  }
}

/* ── The expected shape (must equal prisma/schema.prisma model StripePaymentException; pinned by a test). ── */
const V = (name, nullable, extra) => ({ name, type: 'varchar', len: 191, nullable, ...(extra || {}) })
const I = (name, nullable, extra) => ({ name, type: 'int', nullable, ...(extra || {}) })
const D = (name, nullable, extra) => ({ name, type: 'datetime', prec: 3, nullable, ...(extra || {}) })
const SPE_COLUMNS = [
  V('id', false), V('eventId', false), V('eventType', false), V('channel', false),
  V('sessionId', true), V('paymentIntentId', true), V('targetType', false), V('targetId', true), V('reason', false),
  I('amountTotal', true), I('expectedCents', true), V('currency', true),
  V('state', false, { def: 'open' }), I('attempts', false, { def: '1' }),
  D('firstSeenAt', false, { def: 'current_timestamp(3)' }), D('lastSeenAt', false, { def: 'current_timestamp(3)' }),
  D('resolvedAt', true), V('resolution', true), V('resolvedBy', true),
]
const SPE_INDEXES = {
  PRIMARY: { unique: true, cols: ['id'] },
  StripePaymentException_eventId_key: { unique: true, cols: ['eventId'] },
  StripePaymentException_state_firstSeenAt_idx: { unique: false, cols: ['state', 'firstSeenAt'] },
  StripePaymentException_sessionId_idx: { unique: false, cols: ['sessionId'] },
  StripePaymentException_paymentIntentId_idx: { unique: false, cols: ['paymentIntentId'] },
  StripePaymentException_targetType_targetId_idx: { unique: false, cols: ['targetType', 'targetId'] },
}
const MIGRATION_HASH = crypto.createHash('sha256').update(SQL_ADD_COLUMN + ';\n' + SQL_CREATE_TABLE + ';\n').digest('hex').slice(0, 16)

/* Compiled-constant self-check: forward SQL is purely additive. */
const FORBIDDEN_FORWARD = /\b(DROP|TRUNCATE|DELETE|UPDATE|RENAME|MODIFY|CHANGE|ALTER\s+TABLE\s+`StripePaymentException`)\b/i
function selfCheck() {
  if (!/^ALTER TABLE `ServiceInvoice` ADD COLUMN IF NOT EXISTS `stripeCheckoutAmountCents` INTEGER NULL$/.test(SQL_ADD_COLUMN)) return 'ADD COLUMN is not the documented nullable additive statement'
  if (!/^CREATE TABLE IF NOT EXISTS `StripePaymentException` \(/.test(SQL_CREATE_TABLE)) return 'CREATE TABLE is not CREATE TABLE IF NOT EXISTS StripePaymentException'
  if (FORBIDDEN_FORWARD.test(SQL_ADD_COLUMN) || FORBIDDEN_FORWARD.test(SQL_CREATE_TABLE)) return 'a forward statement contains a destructive keyword'
  return null
}

/* ── helpers ─────────────────────────────────────────────────────────────────────────────────── */
function maskDsn(dsn) { try { const u = new URL(dsn); return `${u.protocol}//***:***@${u.host}${u.pathname}` } catch { return '(unparseable, masked)' } }
const num = (v) => (v === null || v === undefined ? null : Number(v))
const jsonSafe = (_k, v) => (typeof v === 'bigint' ? Number(v) : v)
const LOCK_WAIT_DEFAULT = 30
/** R99_LOCK_WAIT_TIMEOUT → seconds (integer 1..600, default 30) or an error string. */
function parseLockWait(raw) {
  if (raw === undefined || raw === '') return { value: LOCK_WAIT_DEFAULT }
  if (!/^\d{1,3}$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 600) return { error: 'R99_LOCK_WAIT_TIMEOUT must be an integer between 1 and 600 (seconds)' }
  return { value: Number(raw) }
}
/** MariaDB ER_LOCK_WAIT_TIMEOUT (1205): the driver's error code field, or the server message — never a bare "1205" anywhere in the text. */
const isLockTimeout = (e) => {
  const code = e && e.meta && e.meta.code
  return String(code) === '1205' || /Code: `1205`/.test(String((e && e.message) || '')) || /Lock wait timeout exceeded/i.test(String((e && e.message) || e))
}
/** The DSN the Prisma client actually uses: the SAME url with `connection_limit=1` (every other part, incl. the encoded password and path, kept). */
function pinnedUrl(dsn) {
  const u = new URL(dsn)
  u.searchParams.set('connection_limit', '1')
  return u.toString()
}
/** One readable line from a driver error (Prisma raw errors start with blank lines and a generic header). */
const errLine = (e) => { const ls = String((e && e.message) || e).split(/\r?\n/).map((l) => l.trim()).filter(Boolean); const k = ls.filter((l) => /Raw query failed|denied|Message:|Code:|error/i.test(l)); return (k.length ? k : ls).join(' | ').slice(0, 300) }

/** Hostname of a URL-ish string, lowercased, no leading www., no trailing dots — '' when unparseable. */
function hostOf(u) { try { return new URL(u).hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '') } catch { return '' } }

/** Every database name a DSN can designate: the path (decoded, trailing slashes stripped, lowercased) AND any
 *  database/db/dbname/schema query parameter (a conflicting parameter must never go unnoticed). */
function dsnDbNames(dsn) {
  let u
  try { u = new URL(dsn) } catch { return [] }
  const norm = (s) => { let d = String(s); try { d = decodeURIComponent(d) } catch { /* keep raw */ } return d.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase() }
  const names = [norm(u.pathname)]
  for (const k of ['database', 'db', 'dbname', 'schema']) if (u.searchParams.has(k)) names.push(norm(u.searchParams.get(k)))
  return names
}

/** PRODUCTION predicates — a superset of dprime-staging-migrate.js's (db name, URL) plus app root / cwd.
 *  `dbName` is the DSN database; `dbNames` (optional) every name the DSN designates. */
function productionReason(o) {
  const { dbName, env, appRoot, cwd } = o
  for (const raw of [dbName, ...(o.dbNames || [])]) {
    const n = String(raw || '').toLowerCase()
    if (n === PROD_DB) return `db=${n} is the production database`
    if (/grubano$/.test(n) && !/_staging$/.test(n)) return `db=${n} looks like production`
  }
  for (const k of ['NEXTAUTH_URL', 'SITE_URL', 'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_APP_URL']) {
    const v = String(env[k] || '').toLowerCase().trim().replace(/\.+(?=[:/?#]|$)/g, '')
    if (!v) continue
    if (hostOf(v) === 'grubano.com' || /(^|\/\/)(www\.)?grubano\.com([:/?#]|$)/.test(v)) return `${k}=grubano.com`
  }
  for (const [label, p] of [['app root', appRoot], ['cwd', cwd]]) {
    if (/(^|[\\/])grubano\.com([\\/]|$)/i.test(String(p || ''))) return `${label} ${p} is the production tree (…/grubano.com)`
  }
  return null
}

/* ── backup verification (staging-backup.js output) — STREAMED: only head (64 KB) + tail (256 B) are kept ── */
const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 256
function scanBackup(f, file) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256')
    const gunzip = zlib.createGunzip()
    const out = { sha: '', head: '', tail: Buffer.alloc(0), size: 0, hasSi: false, foreignUse: null, gzipErr: false, readErr: false }
    let carry = ''
    let rsEnded = false
    let gzDone = false
    const finish = () => { if (rsEnded && gzDone) { out.sha = hash.digest('hex'); resolve(out) } }
    const scanLine = (l) => {
      if (/^CREATE TABLE `serviceinvoice`/i.test(l)) out.hasSi = true
      const m = /^USE `([^`]+)`/.exec(l)
      if (m && !out.foreignUse) out.foreignUse = m[1]
    }
    const rs = (f.createReadStream || fs.createReadStream)(file)
    rs.on('data', (c) => hash.update(c))
    rs.on('error', () => { out.readErr = true; rsEnded = true; gzDone = true; try { hash.update('') } catch { /* ignore */ } finish() })
    rs.on('end', () => { rsEnded = true; if (out.gzipErr) gzDone = true; finish() })
    gunzip.on('data', (c) => {
      out.size += c.length
      if (out.head.length < HEAD_BYTES) out.head += c.toString('latin1').slice(0, HEAD_BYTES - out.head.length)
      out.tail = Buffer.concat([out.tail, c]).subarray(-TAIL_BYTES)
      const lines = (carry + c.toString('latin1')).split('\n')
      carry = lines.pop()
      for (const l of lines) scanLine(l)
    })
    gunzip.on('error', () => { out.gzipErr = true; rs.unpipe(gunzip); rs.resume(); gzDone = true; finish() }) // keep reading the raw file: the sha must still be computed
    gunzip.on('end', () => { scanLine(carry); gzDone = true; finish() })
    rs.pipe(gunzip)
  })
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
const bareHost = (h) => String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')

async function verifyBackup(o) {
  const { file, expectSha, dbName, now, fsImpl, dsnHost, hostOverride } = o
  const f = fsImpl || fs
  if (!file) return 'R99_BACKUP_FILE is required (the .sql.gz printed by staging-backup.js)'
  if (!expectSha || !/^[0-9a-f]{64}$/i.test(expectSha)) return 'R99_BACKUP_SHA256 is required (the SHA256 line printed by staging-backup.js)'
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
  if (r.sha !== expectSha.toLowerCase()) return `backup sha256 mismatch (file ${r.sha.slice(0, 12)}… ≠ R99_BACKUP_SHA256 ${expectSha.slice(0, 12)}…)`
  if (r.gzipErr) return 'backup is not a valid gzip stream'
  if (r.size < 512) return 'backup dump is trivially small (< 512 bytes)'
  // (the trailer literal is deliberately not spelled out: tests/prod-launch-p0 pins that only the dump-producing operators contain it)
  if (!/-- Dump\s+completed/.test(r.tail.toString('latin1'))) return 'backup has no mysqldump completion trailer in its last 256 bytes (truncated dump)'
  const head = /^-- Host: (.*?)\s+Database: (.*)$/m.exec(r.head)
  if (!head) return 'backup has no "-- Host: … Database: …" header — cannot tell which database it belongs to'
  if (head[2].trim() !== dbName) return `backup belongs to database "${head[2].trim()}", not "${dbName}"`
  const hh = bareHost(head[1])
  const dh = bareHost(dsnHost)
  const hostOk = hh === dh || (LOCAL_HOSTS.has(hh) && LOCAL_HOSTS.has(dh)) || (hostOverride && hostOverride === head[1].trim())
  if (!hostOk) return `backup was taken from host "${head[1].trim()}" but the DSN host is "${dsnHost}" (set R99_BACKUP_HOST_OVERRIDE to the exact header host only if that is intended)`
  if (r.foreignUse && r.foreignUse !== dbName) return `backup contains USE \`${r.foreignUse}\` (foreign database)`
  if (!r.hasSi) return 'backup does not contain CREATE TABLE `ServiceInvoice` (the table this migration touches)'
  return null
}

/* ── introspection ───────────────────────────────────────────────────────────────────────────── */
async function inspect(db, dbName) {
  const tables = (await db.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?, ?)', dbName, 'ServiceInvoice', 'StripePaymentException')).map((r) => String(r.TABLE_NAME).toLowerCase())
  // Table names compared case-insensitively: a Windows/macOS rehearsal server (lower_case_table_names) reports them lowercased.
  const si = { table: tables.includes('serviceinvoice'), col: null }
  if (si.table) {
    const r = await db.query('SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', dbName, 'ServiceInvoice', 'stripeCheckoutAmountCents')
    si.col = r[0] || null
  }
  const spe = { exists: tables.includes('stripepaymentexception'), cols: [], idx: [] }
  if (spe.exists) {
    spe.cols = await db.query('SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, CHARACTER_MAXIMUM_LENGTH, DATETIME_PRECISION, CHARACTER_SET_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', dbName, 'StripePaymentException')
    spe.idx = await db.query('SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX', dbName, 'StripePaymentException')
  }
  return { si, spe }
}

/* ── semantic normalisers: the same shape reads differently across MariaDB 10.x/11.4/12.x and MySQL 8 ── */
/** COLUMN_DEFAULT → null (no default; includes the string 'NULL' newer MariaDB reports) or the unquoted literal. */
function normDef(d) {
  if (d === null || d === undefined) return null
  let s = String(d).trim()
  if (/^null$/i.test(s)) return null
  const q = /^(['"])([\s\S]*)\1$/.exec(s) // MariaDB >= 10.2.7 quotes literals ('open'); MySQL / older MariaDB do not
  if (q) s = q[2]
  return s
}
const INT_FAMILY = new Set(['int', 'integer'])
const TS_DEFAULT = /^(current_timestamp|now|localtimestamp|localtime)\(3\)$/i
const UNSIGNED = /unsigned|zerofill/i // COLUMN_TYPE `int(11)` vs `int` is a display-width variant and is ignored; unsigned is not

function colProblems(row) {
  const p = []
  const n = 'ServiceInvoice.stripeCheckoutAmountCents'
  if (!INT_FAMILY.has(String(row.DATA_TYPE).toLowerCase())) p.push(`${n} is ${row.DATA_TYPE}, expected int`)
  if (UNSIGNED.test(String(row.COLUMN_TYPE || ''))) p.push(`${n} is ${row.COLUMN_TYPE} (must be signed)`)
  if (row.IS_NULLABLE !== 'YES') p.push(`${n} is NOT NULL (must be nullable)`)
  if (normDef(row.COLUMN_DEFAULT) !== null) p.push(`${n} carries a default (${row.COLUMN_DEFAULT})`)
  return p
}

/** Invariants of StripePaymentException → { problems (blocking), warnings (never blocking) }. */
function speAnalyze(spe) {
  const p = []
  const w = []
  const byName = new Map(spe.cols.map((c) => [c.COLUMN_NAME, c]))
  for (const e of SPE_COLUMNS) {
    const c = byName.get(e.name)
    if (!c) { p.push(`column ${e.name} missing`); continue }
    const dt = String(c.DATA_TYPE).toLowerCase()
    if (e.type === 'int' ? !INT_FAMILY.has(dt) : dt !== e.type) p.push(`${e.name} is ${c.DATA_TYPE}, expected ${e.type}`)
    if (e.type === 'int' && UNSIGNED.test(String(c.COLUMN_TYPE || ''))) p.push(`${e.name} is ${c.COLUMN_TYPE} (must be signed)`)
    if ((c.IS_NULLABLE === 'YES') !== e.nullable) p.push(`${e.name} nullability is ${c.IS_NULLABLE}, expected ${e.nullable ? 'YES' : 'NO'}`)
    const got = normDef(c.COLUMN_DEFAULT)
    let defOk
    if (e.def === undefined) defOk = got === null
    else if (e.type === 'datetime') defOk = got !== null && TS_DEFAULT.test(got)
    else if (e.type === 'int') defOk = got !== null && Number(got) === Number(e.def) && /^-?\d+$/.test(got)
    else defOk = got === e.def
    if (!defOk) p.push(`${e.name} default is ${c.COLUMN_DEFAULT === null || c.COLUMN_DEFAULT === undefined ? 'none' : c.COLUMN_DEFAULT}, expected ${e.def === undefined ? 'none' : e.def}`)
    if (e.len !== undefined && num(c.CHARACTER_MAXIMUM_LENGTH) !== e.len) p.push(`${e.name} length is ${num(c.CHARACTER_MAXIMUM_LENGTH)}, expected ${e.len}`)
    if (e.prec !== undefined && num(c.DATETIME_PRECISION) !== e.prec) p.push(`${e.name} precision is ${num(c.DATETIME_PRECISION)}, expected ${e.prec}`)
    if (e.type === 'varchar') {
      if (c.CHARACTER_SET_NAME !== 'utf8mb4') p.push(`${e.name} charset is ${c.CHARACTER_SET_NAME}, expected utf8mb4`)
      if (c.COLLATION_NAME !== 'utf8mb4_unicode_ci') w.push(`${e.name} collation is ${c.COLLATION_NAME} (the migration specifies utf8mb4_unicode_ci; collation differences never block)`)
    }
  }
  const want = new Set(SPE_COLUMNS.map((c) => c.name))
  for (const c of spe.cols) if (!want.has(c.COLUMN_NAME)) p.push(`unexpected extra column ${c.COLUMN_NAME}`)
  // Indexes: asserted by (uniqueness, column list); names are a warning (Prisma's later introspection relies on them).
  const idx = new Map()
  for (const r of [...spe.idx].sort((a, b) => num(a.SEQ_IN_INDEX) - num(b.SEQ_IN_INDEX))) {
    if (!idx.has(r.INDEX_NAME)) idx.set(r.INDEX_NAME, { unique: num(r.NON_UNIQUE) === 0, cols: [] })
    idx.get(r.INDEX_NAME).cols.push(r.COLUMN_NAME)
  }
  const used = new Set()
  for (const [name, e] of Object.entries(SPE_INDEXES)) {
    let hit = null
    for (const [n, g] of idx) if (!used.has(n) && g.unique === e.unique && g.cols.join(',') === e.cols.join(',')) { hit = n; break }
    if (!hit) { p.push(e.unique ? `${name === 'PRIMARY' ? 'primary key' : 'unique index'} on (${e.cols.join(',')}) missing` : `index on (${e.cols.join(',')}) missing`); continue }
    used.add(hit)
    if (hit !== name) w.push(`index on (${e.cols.join(',')}) is named ${hit}, expected ${name}`)
  }
  for (const n of idx.keys()) if (!used.has(n)) p.push(`unexpected extra index ${n} (${idx.get(n).unique ? 'unique ' : ''}${idx.get(n).cols.join(',')})`)
  return { problems: p, warnings: w }
}
const speProblems = (spe) => speAnalyze(spe).problems

/** state of each object: 'absent' | 'ok' | 'bad' (+ problems / warnings). */
function classify(snap) {
  const out = { problems: [], warnings: [], si: 'absent', spe: 'absent' }
  if (!snap.si.table) { out.problems.push('table ServiceInvoice not found'); out.si = 'no-table' }
  else if (snap.si.col) { const p = colProblems(snap.si.col); out.si = p.length ? 'bad' : 'ok'; out.problems.push(...p) }
  if (snap.spe.exists) { const a = speAnalyze(snap.spe); out.spe = a.problems.length ? 'bad' : 'ok'; out.problems.push(...a.problems.map((x) => 'StripePaymentException: ' + x)); out.warnings.push(...a.warnings) }
  return out
}
/** Human-readable ACTUAL shape, printed next to the problems on a post-verify mismatch. */
function describeActual(snap) {
  const lines = []
  if (snap.si.col) lines.push(`  ACTUAL ServiceInvoice.${snap.si.col.COLUMN_NAME}: ${snap.si.col.COLUMN_TYPE || snap.si.col.DATA_TYPE} nullable=${snap.si.col.IS_NULLABLE} default=${snap.si.col.COLUMN_DEFAULT}`)
  else lines.push('  ACTUAL ServiceInvoice.stripeCheckoutAmountCents: absent')
  for (const c of snap.spe.cols) lines.push(`  ACTUAL StripePaymentException.${c.COLUMN_NAME}: ${c.COLUMN_TYPE || c.DATA_TYPE} nullable=${c.IS_NULLABLE} default=${c.COLUMN_DEFAULT} collation=${c.COLLATION_NAME}`)
  const idx = new Map()
  for (const r of snap.spe.idx) { if (!idx.has(r.INDEX_NAME)) idx.set(r.INDEX_NAME, { u: num(r.NON_UNIQUE) === 0, c: [] }); idx.get(r.INDEX_NAME).c.push(r.COLUMN_NAME) }
  for (const [n, g] of idx) lines.push(`  ACTUAL index ${n}: ${g.u ? 'UNIQUE ' : ''}(${g.c.join(',')})`)
  return lines
}

/** A rollback export path must be absolute, outside the app root and outside any `public` directory. */
function exportPathProblem(p, appRoot) {
  if (!path.isAbsolute(p)) return 'R99_ROLLBACK_EXPORT must be an absolute path'
  const r = path.resolve(p)
  if (r.split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'public')) return 'R99_ROLLBACK_EXPORT must not be inside a `public` directory (it would be web-served)'
  if (appRoot) {
    const rel = path.relative(path.resolve(appRoot), r)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return 'R99_ROLLBACK_EXPORT must be outside the app root'
  }
  return null
}

/* ── the operator ────────────────────────────────────────────────────────────────────────────── */
/**
 * @param {{env:Record<string,string|undefined>, argv:string[], db:{query:Function,exec:Function,connect?:Function}|null,
 *          openDb?:()=>Promise<{query:Function,exec:Function,connect?:Function,close?:Function}>, now?:number, appRoot?:string, cwd?:string,
 *          log?:(s:string)=>void, fsImpl?:any}} o
 * @returns {Promise<{code:number, result:string, ddl:string[]}>}
 */
async function runOperator(o) {
  const env = o.env
  const log = o.log || ((s) => console.log(s))
  const now = o.now ?? Date.now()
  const f = o.fsImpl || fs
  const rollback = o.argv.includes('--rollback')
  const ddl = []
  const title = rollback ? 'GRUBANO R99 STAGING ROLLBACK' : 'GRUBANO R99 STAGING MIGRATION'
  let db = null
  const done = async (code, result, lines) => {
    log('========================================')
    log(title)
    log('RESULT: ' + result)
    for (const l of lines || []) log(l)
    log('EXIT CODE: ' + code)
    log('========================================')
    if (db && db.close) { try { await db.close() } catch { /* ignore */ } }
    return { code, result, ddl }
  }
  const refuse = (code, klass, step, why, changed) => done(code, 'FAIL (' + klass + ')', [
    'FAILED STEP: ' + step, 'REASON: ' + why, 'DATABASE CHANGED: ' + (changed || 'NO'), 'SAFE TO CONTINUE: NO'])
  let exec = null

  // 1 — config
  const bad = selfCheck()
  if (bad) return refuse(EXIT.CONFIG, 'CONFIG', '1 self-check', bad)
  const DSN = env.DATABASE_URL
  if (!DSN) return refuse(EXIT.CONFIG, 'CONFIG', '1 env', 'DATABASE_URL absent')
  let url
  try { url = new URL(DSN) } catch { return refuse(EXIT.CONFIG, 'CONFIG', '1 env', 'DATABASE_URL unparseable') }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''))
  const dbNames = dsnDbNames(DSN)
  const expectDb = env.R99_EXPECT_DB || ''
  log(`[r99-migrate] mode=${rollback ? 'ROLLBACK' : 'FORWARD'} target=${maskDsn(DSN)} migration hash=${MIGRATION_HASH}`)
  if (!expectDb) return refuse(EXIT.CONFIG, 'CONFIG', '1 env', 'R99_EXPECT_DB is required (the exact staging database name)')
  const lw = parseLockWait(env.R99_LOCK_WAIT_TIMEOUT)
  if (lw.error) return refuse(EXIT.CONFIG, 'CONFIG', '1 env', lw.error)
  const lockWait = lw.value

  // 2 — production refusal (before anything, incl. before the expect-db comparison is reported)
  const prod = productionReason({ dbName, dbNames, env, appRoot: o.appRoot, cwd: o.cwd })
  if (prod || expectDb.toLowerCase() === PROD_DB) return refuse(EXIT.PROD, 'PRODUCTION', '2 production-refusal', 'target looks like PRODUCTION: ' + (prod || `R99_EXPECT_DB=${expectDb}`))
  // 3 — staging regex + pinned name (a conflicting ?database= parameter is an identity error too)
  if (!/_staging$/.test(dbName)) return refuse(EXIT.IDENTITY, 'IDENTITY', '3 staging-regex', `db "${dbName}" does not match /_staging$/`)
  if (dbNames.some((n) => n !== dbName.toLowerCase())) return refuse(EXIT.IDENTITY, 'IDENTITY', '3 dsn-database', `the DSN designates more than one database (${dbNames.join(', ')}) — refusing the ambiguity`)
  if (expectDb !== dbName) return refuse(EXIT.IDENTITY, 'IDENTITY', '3 expect-db', `R99_EXPECT_DB=${expectDb} but the DSN targets ${dbName}`)

  // 4 — connect + live identity (still no write)
  try {
    db = o.db || (await o.openDb())
    if (db.connect) await db.connect() // connection / authentication failures are CONFIG (exit 10), not UNEXPECTED
  } catch (e) { return refuse(EXIT.CONFIG, 'CONFIG', '4 connect', errLine(e)) }
  exec = guardedExec(db, ddl)
  try {
    const id = (await db.query('SELECT DATABASE() AS db, @@hostname AS host, VERSION() AS version, @@port AS port'))[0] || {}
    log(`[r99-migrate] connected: DATABASE()=${id.db} host=${id.host} port=${id.port} version=${id.version}`)
    if (String(id.db).toLowerCase() === PROD_DB) return refuse(EXIT.PROD, 'PRODUCTION', '4 live-identity', 'SELECT DATABASE() is the production database')
    if (id.db !== dbName || id.db !== expectDb) return refuse(EXIT.IDENTITY, 'IDENTITY', '4 live-identity', `SELECT DATABASE()=${id.db} ≠ DSN name ${dbName} / R99_EXPECT_DB ${expectDb}`)
    if (!/_staging$/.test(String(id.db))) return refuse(EXIT.IDENTITY, 'IDENTITY', '4 live-identity', `SELECT DATABASE()=${id.db} does not match /_staging$/`)

    // lock-wait: set ONCE on the session and re-read before EVERY statement (a reconnect would silently lose it)
    let lockSet = false
    const setLockWait = async () => { await db.query('SET SESSION lock_wait_timeout = ' + lockWait); lockSet = true; log(`[r99-migrate] session lock_wait_timeout = ${lockWait}s`) }
    const assertLockWait = async () => {
      if (!lockSet) throw new Error('internal: lock_wait_timeout not set before DDL')
      const v = Number(((await db.query('SELECT @@SESSION.lock_wait_timeout AS v'))[0] || {}).v)
      if (v !== lockWait) throw new Error(`session lock_wait_timeout is ${v}, expected ${lockWait} (connection changed) — refusing to run DDL without the timeout`)
    }
    /** Runs one DDL under the verified timeout. Returns null on success, or the refusal result. */
    const runDdl = async (s, idx, total, applied, step) => {
      try { await assertLockWait(); await exec(withWait(s, lockWait)); return null } catch (e) {
        const changed = applied > 0 ? `YES (partial: ${applied}/${total} statement(s) applied)` : `NO (statement ${idx}/${total} failed first)`
        const rerun = step === '9 rollback' && applied > 0 ? `; RE-RUN REQUIREMENTS: a NEW R99_ROLLBACK_EXPORT path (an existing export is never overwritten) and a fresh staging-backup.js backup if more than ${BACKUP_MAX_AGE_MIN} minutes have passed` : ''
        if (isLockTimeout(e)) return refuse(EXIT.DDL, 'DDL FAILED', step, `LOCK WAIT TIMEOUT after ${lockWait}s on statement ${idx}/${total} (${s.split('\n')[0].slice(0, 90)}): a transaction still holds a metadata lock on the table; ${applied} statement(s) applied before it — safe to re-run once the blocking transaction ends (find it: SELECT * FROM information_schema.PROCESSLIST WHERE COMMAND <> 'Sleep', or SHOW FULL PROCESSLIST)${rerun}; ${NO_RESTORE}`, changed)
        return refuse(EXIT.DDL, 'DDL FAILED', step, `${errLine(e)} — re-run converges (only missing objects are issued)${rerun}; ${NO_RESTORE}`, changed)
      }
    }

    // 5 — shape
    const snap = await inspect(db, dbName)
    const cls = classify(snap)
    for (const w of cls.warnings) log('[r99-migrate] WARNING: ' + w)
    if (!snap.si.table) return refuse(EXIT.SHAPE, 'SHAPE', '5 precheck', 'table ServiceInvoice not found — wrong database or schema older than R97')
    if (cls.si === 'bad' || cls.spe === 'bad') return refuse(EXIT.SHAPE, 'SHAPE', '5 unknown-shape', 'existing objects do not match the contract — refusing to alter them: ' + cls.problems.join(' ; '))
    const hasCol = cls.si === 'ok'
    const hasTable = cls.spe === 'ok'
    log(`[r99-migrate] state: ServiceInvoice.stripeCheckoutAmountCents=${hasCol ? 'present(ok)' : 'absent'} StripePaymentException=${hasTable ? 'present(ok)' : 'absent'}`)
    const backupCheck = () => verifyBackup({ file: env.R99_BACKUP_FILE, expectSha: env.R99_BACKUP_SHA256, dbName, now, fsImpl: f, dsnHost: url.hostname, hostOverride: env.R99_BACKUP_HOST_OVERRIDE })
    // Row-count scope on a LIVE app: ServiceInvoice only (plus StripePaymentException where relevant) — a global comparison false-fails.
    const siCount = async () => Number((await db.query('SELECT COUNT(*) AS n FROM `ServiceInvoice`'))[0].n)
    const amountStats = async () => { const r = (await db.query('SELECT COUNT(*) AS n, COALESCE(SUM(`stripeCheckoutAmountCents`), 0) AS s FROM `ServiceInvoice` WHERE `stripeCheckoutAmountCents` IS NOT NULL'))[0]; return { n: Number(r.n), s: Number(r.s ?? 0) } }

    return rollback ? await doRollback() : await doForward()

    // ── FORWARD ───────────────────────────────────────────────────────────────────────────────
    async function doForward() {
      const plan = []
      if (!hasCol) plan.push(SQL_ADD_COLUMN)
      if (!hasTable) plan.push(SQL_CREATE_TABLE) // a StripePaymentException_r99bak_* table is never inspected: a fresh table is created beside it
      if (!plan.length) return done(EXIT.PASS, 'PASS (ALREADY_APPLIED_AND_VERIFIED — no-op)', [
        'MIGRATION HASH: ' + MIGRATION_HASH, 'BACKUP: NOT NEEDED (nothing to write)', 'DDL ISSUED: 0', 'DATABASE CHANGED: NO',
        'NEXT: deploy the R99 code, then run r99-regen-client.js (schema BEFORE code)'])
      const be = await backupCheck()
      if (be) return refuse(EXIT.BACKUP, 'BACKUP', '6 backup', be)
      log('[r99-migrate] backup verified: ' + path.basename(env.R99_BACKUP_FILE))
      if (env.R99_CONFIRM !== CONFIRM_SENTENCE) return done(EXIT.PASS, 'DRY-RUN (nothing written)', [
        'WOULD ISSUE ' + plan.length + ' statement(s):', ...plan.map((s) => { const w = withWait(s, lockWait); return '  ' + w.split('\n')[0] + (w.includes('\n') ? ' …' : '') }),
        'TO APPLY: set R99_CONFIRM="' + CONFIRM_SENTENCE + '"', 'DDL ISSUED: 0', 'DATABASE CHANGED: NO'])
      const before = await siCount()
      await setLockWait()
      let okCount = 0
      for (const s of plan) {
        const r = await runDdl(s, okCount + 1, plan.length, okCount, '7 apply')
        if (r) return r
        okCount++
      }
      const postSnap = await inspect(db, dbName)
      const post = classify(postSnap)
      for (const w of post.warnings) log('[r99-migrate] WARNING: ' + w)
      if (post.si !== 'ok' || post.spe !== 'ok') {
        for (const pr of post.problems) log('  DIFF: ' + pr)
        for (const l of describeActual(postSnap)) log(l)
        return refuse(EXIT.VERIFY, 'VERIFY', '8 post-verify', `final shape differs from expectations (diff above); ${NO_RESTORE}`, 'YES')
      }
      const after = await siCount()
      // A LIVE app may legitimately INSERT during the apply (growth = WARN); a DECREASE is never legitimate (FAIL).
      if (after < before) return refuse(EXIT.VERIFY, 'VERIFY', '9 preservation', `ServiceInvoice row count DECREASED ${before}→${after}; ${NO_RESTORE}`, 'YES')
      const warns = []
      if (after > before) warns.push(`WARN: ${after - before} ServiceInvoice row(s) written during the apply (live app; ${before}→${after}) — expected on a live staging, not a failure`)
      const nn = (await amountStats()).n
      if (nn !== 0 && !hasCol) return refuse(EXIT.VERIFY, 'VERIFY', '9 preservation', `stripeCheckoutAmountCents is non-NULL on ${nn} row(s) right after the ADD COLUMN: a writer filled the new column — R99 code live before the schema? The schema must precede the code; ${NO_RESTORE}`, 'YES')
      if (!hasTable) {
        const rows = Number((await db.query('SELECT COUNT(*) AS n FROM `StripePaymentException`'))[0].n)
        if (rows !== 0) warns.push(`WARN: the new StripePaymentException already holds ${rows} row(s): a writer (the R99 CODE?) is live, which contradicts the schema-BEFORE-code order — the shape/unique-index verification passed, so the schema is fine, but check the deploy order`)
      }
      for (const w of warns) log('[r99-migrate] ' + w)
      return done(EXIT.PASS, warns.length ? 'PASS (APPLIED, WITH WARNINGS)' : 'PASS (APPLIED)', [
        ...warns,
        'MIGRATION HASH: ' + MIGRATION_HASH, 'BACKUP: VERIFIED (' + path.basename(env.R99_BACKUP_FILE) + ')',
        'DDL ISSUED: ' + ddl.length, 'POST-MIGRATION SHAPE: VERIFIED via information_schema', after === before ? 'ServiceInvoice ROW COUNT: UNCHANGED (' + before + ')' : `ServiceInvoice ROW COUNT: ${before}→${after} (growth, see WARN)`,
        'MONEY MOVED: NO — no gate, no flag, no Stripe, no e-mail', 'NEXT: deploy the R99 code, then run r99-regen-client.js'])
    }

    // ── ROLLBACK (last resort) ────────────────────────────────────────────────────────────────
    async function doRollback() {
      if (!hasCol && !hasTable) return done(EXIT.PASS, 'PASS (NOTHING TO ROLL BACK — no-op)', ['DDL ISSUED: 0', 'DATABASE CHANGED: NO'])
      const be = await backupCheck()
      if (be) return refuse(EXIT.BACKUP, 'BACKUP', '6 backup', be)
      const rows = hasTable ? Number((await db.query('SELECT COUNT(*) AS n FROM `StripePaymentException`'))[0].n) : 0
      const amounts = hasCol ? await amountStats() : { n: 0, s: 0 }
      log(`[r99-migrate] data at risk: StripePaymentException rows=${rows} (kept by RENAME), ServiceInvoice.stripeCheckoutAmountCents non-NULL=${amounts.n} (dropped with the column)`)
      const exportPath = env.R99_ROLLBACK_EXPORT || ''
      if ((rows > 0 || amounts.n > 0) && !exportPath) return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '7 data-at-risk',
        `${rows} StripePaymentException row(s) / ${amounts.n} checkout amount(s) at risk: set R99_ROLLBACK_EXPORT=<new absolute .json path outside the app>`)
      if (exportPath) {
        const pp = exportPathProblem(exportPath, o.appRoot)
        if (pp) return refuse(EXIT.CONFIG, 'CONFIG', '7 export-path', pp)
        if (!/\.json$/i.test(exportPath)) return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '7 export-path', 'R99_ROLLBACK_EXPORT must end with .json')
        if (f.existsSync(exportPath)) return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '7 export-path', 'export file already exists (never overwritten)')
        if (!f.existsSync(path.dirname(path.resolve(exportPath)))) return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '7 export-path', 'export directory does not exist')
      }
      const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14)
      const bakName = BAK_PREFIX + stamp
      const plan = []
      if (hasTable) plan.push(sqlRenameTable(stamp)) // order: RENAME (non-destructive) first, DROP COLUMN (destructive) LAST
      if (hasCol) plan.push(SQL_DROP_COLUMN)
      if (env.R99_ROLLBACK_CONFIRM !== ROLLBACK_CONFIRM_SENTENCE) return done(EXIT.PASS, 'DRY-RUN (nothing written)', [
        'WOULD ' + (exportPath ? `EXPORT to ${exportPath}, then ` : '') + 'ISSUE ' + plan.length + ' statement(s) under WAIT ' + lockWait + 's (order: recount rows → RENAME → recount column → DROP COLUMN):', ...plan.map((s) => '  ' + withWait(s, lockWait)),
        'ROLLBACK IS A LAST RESORT (the additive objects are inert for the old code and hold payment evidence).',
        'REQUIRES R99_APP_STOPPED=yes (app stopped / OFFLINE) to apply.',
        'TO APPLY: set R99_ROLLBACK_CONFIRM="' + ROLLBACK_CONFIRM_SENTENCE + '"', 'DDL ISSUED: 0', 'DATABASE CHANGED: NO'])
      if (env.R99_APP_STOPPED !== 'yes') return refuse(EXIT.CONFIG, 'CONFIG', '7 maintenance-attestation', 'R99_APP_STOPPED=yes is required: the rollback may only run with the app stopped / OFFLINE (no concurrent writer)')
      const before = await siCount()
      let exportInfo = 'NONE (no data at risk)'
      if (exportPath) {
        // datetimes are exported as the server's own wall-clock text (CAST … AS CHAR): no driver time-zone skew in the evidence
        const data = {
          exportedAt: new Date(now).toISOString(), database: dbName,
          stripePaymentException: hasTable ? await db.query('SELECT ' + SPE_COLUMNS.map((c) => (c.type === 'datetime' ? 'CAST(`' + c.name + '` AS CHAR) AS `' + c.name + '`' : '`' + c.name + '`')).join(', ') + ' FROM `StripePaymentException` ORDER BY `firstSeenAt`') : [],
          serviceInvoiceCheckoutAmounts: hasCol ? await db.query('SELECT `id`, `stripeCheckoutAmountCents` FROM `ServiceInvoice` WHERE `stripeCheckoutAmountCents` IS NOT NULL') : [],
        }
        const text = JSON.stringify(data, jsonSafe, 2)
        try { f.writeFileSync(exportPath, text, { mode: 0o600, flag: 'wx' }) } catch (e) {
          return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '8 export-write', `export file could not be written (${errLine(e)}) — nothing changed`)
        }
        let back
        try { back = JSON.parse(f.readFileSync(exportPath, 'utf8')) } catch { back = null }
        if (!back || back.stripePaymentException.length !== data.stripePaymentException.length || back.serviceInvoiceCheckoutAmounts.length !== data.serviceInvoiceCheckoutAmounts.length) {
          return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '8 export-readback', 'export file did not read back — nothing changed')
        }
        exportInfo = `${exportPath} (${data.stripePaymentException.length} exception row(s), ${data.serviceInvoiceCheckoutAmounts.length} amount(s), sha256 ${crypto.createHash('sha256').update(text).digest('hex')})`
        log('[r99-migrate] export written + read back: ' + exportInfo)
      }
      let okCount = 0
      const run = async (s) => {
        const r = await runDdl(s, okCount + 1, plan.length, okCount, '9 rollback')
        if (r) return r
        okCount++
        return null
      }
      await setLockWait()
      // Re-count the exception rows against the export BEFORE the first DDL (nothing dropped/renamed yet on refusal).
      const speRecount = async () => Number((await db.query('SELECT COUNT(*) AS n FROM `StripePaymentException`'))[0].n)
      if (hasTable && exportPath) {
        const n2 = await speRecount()
        if (n2 !== rows) return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '9 recount-exceptions-before-ddl',
          `StripePaymentException row count changed since the export (${rows}→${n2}): a writer is still active — nothing dropped or renamed; stop the app and re-run`)
      }
      // ORDER (R106 review P2-1): 1 exception recount (above) → 2 RENAME (non-destructive) → 3 column recount → 4 DROP COLUMN (destructive) LAST.
      // Exit 15 therefore never comes after anything destructive; after step 2 the table is merely kept under its _r99bak_ name.
      const rbWarns = []
      if (hasTable) {
        const r2 = await run(sqlRenameTable(stamp)); if (r2) return r2
        try {
          const bakRows = Number((await db.query('SELECT COUNT(*) AS n FROM `' + bakName + '`'))[0].n)
          if (bakRows !== rows) { const w = `WARN: ${bakName} holds ${bakRows} rows, export holds ${rows} (rows written between recount and RENAME are in ${bakName}, not in the export)`; rbWarns.push(w); log('[r99-migrate] ' + w) }
        } catch (e) { log('[r99-migrate] could not count the kept table: ' + errLine(e)) }
      }
      if (hasCol) {
        // Re-count IMMEDIATELY before the DROP COLUMN: any change since the export aborts (column NOT dropped, no data deleted).
        const now2 = await amountStats()
        if (now2.n !== amounts.n || now2.s !== amounts.s) return refuse(EXIT.ROLLBACK_DATA, 'ROLLBACK DATA', '9 recount-before-drop',
          `stripeCheckoutAmountCents changed since the export (count ${amounts.n}→${now2.n}, sum ${amounts.s}→${now2.s}): a writer is still active — ` +
          (hasTable ? `table already renamed to ${bakName}, column NOT dropped, no data deleted; re-run rollback with a NEW R99_ROLLBACK_EXPORT path to finish (the re-run only has the column left to export and drop; take a fresh staging-backup.js backup first if more than ${BACKUP_MAX_AGE_MIN} minutes have passed)` : 'column NOT dropped, no data deleted; stop the app and re-run with a NEW R99_ROLLBACK_EXPORT path'),
          hasTable ? `YES (partial: table renamed to ${bakName}, nothing deleted)` : 'NO')
        const r1 = await run(SQL_DROP_COLUMN); if (r1) return r1
      }
      const postSnap = await inspect(db, dbName)
      const post = classify(postSnap)
      let bakOk = true
      if (hasTable) bakOk = (await db.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', dbName, bakName)).length === 1
      if (post.si === 'ok' || post.spe !== 'absent' || !bakOk) return refuse(EXIT.VERIFY, 'VERIFY', '10 post-verify', `rollback end state differs (column present=${post.si === 'ok'}, table still present=${post.spe !== 'absent'}, backup table ${hasTable ? (bakOk ? 'present' : 'MISSING') : 'n/a'}); ${NO_RESTORE}`, 'YES')
      const after = await siCount()
      if (before !== after) return refuse(EXIT.VERIFY, 'VERIFY', '10 preservation', `ServiceInvoice row count changed ${before}→${after}; ${NO_RESTORE}`, 'YES')
      return done(EXIT.PASS, 'PASS (ROLLED BACK)', [...rbWarns, 'EXPORT: ' + exportInfo, 'TABLE KEPT AS: ' + (hasTable ? bakName : 'n/a'), 'DDL ISSUED: ' + ddl.length, 'ServiceInvoice ROW COUNT: UNCHANGED (' + before + ')', 'NOTE: rollback is a last resort — re-apply with the forward operator when needed (it creates a FRESH table; ' + BAK_PREFIX + '* is never inspected)'])
    }
  } catch (e) {
    return refuse(EXIT.UNEXPECTED, 'UNEXPECTED', 'unexpected', errLine(e), 'UNKNOWN')
  }
}

/* ── entry point (server) ────────────────────────────────────────────────────────────────────── */
async function main() {
  const APP_ROOT = process.env.R99_APP_ROOT || path.join(__dirname, '..', '..')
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
  let prisma = null
  const openDb = async () => {
    const { PrismaClient } = require(require.resolve('@prisma/client', { paths: [APP_ROOT] }))
    // ONE connection: `SET SESSION lock_wait_timeout` must apply to the very connection that later runs the DDL.
    prisma = new PrismaClient({ datasources: { db: { url: pinnedUrl(process.env.DATABASE_URL) } } })
    return {
      connect: () => prisma.$connect(),
      query: (sql, ...a) => prisma.$queryRawUnsafe(sql, ...a),
      exec: (sql) => prisma.$executeRawUnsafe(sql),
      close: () => prisma.$disconnect(),
    }
  }
  const r = await runOperator({ env: process.env, argv: process.argv.slice(2), db: null, openDb, appRoot: APP_ROOT, cwd: process.cwd() })
  process.exit(r.code)
}

if (require.main === module) main().catch((e) => { console.log('RESULT: FAIL (UNEXPECTED) ' + errLine(e)); process.exit(EXIT.UNEXPECTED) })

module.exports = {
  pinnedUrl, withWait, runOperator, verifyBackup, productionReason, dsnDbNames, classify, inspect, speProblems, speAnalyze, colProblems, guardedExec, exportPathProblem,
  EXIT, CONFIRM_SENTENCE, ROLLBACK_CONFIRM_SENTENCE, MIGRATION_HASH, PROD_DB, BAK_PREFIX,
  SQL_ADD_COLUMN, SQL_CREATE_TABLE, SQL_DROP_COLUMN, sqlRenameTable, isAllowedDdl, ALLOWED_DDL, SPE_COLUMNS, SPE_INDEXES, BACKUP_MAX_AGE_MIN,
}
