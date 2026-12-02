'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   staging-backup.js — ONE-SHOT, FAIL-CLOSED, READ-ONLY: fresh VERIFIED backup of the
   STAGING database (default) or of PRODUCTION (explicit, attested), as ONE founder command.

   PROD-3 — THE TARGET IS NOW EXPLICIT, and staging remains the default so every existing
   invocation and every doc reference keeps its exact behaviour. Production is a separate,
   attested mode because before the first production launch there was NO way to back up
   production at all: this operator refused it by name, and so did every migration operator.
   « We have backups » was not true of the only database that will hold real orders.
   The verification block lives HERE, once, for both targets — a copied twin would mean the
   next fix lands in one file and not the other (the T-108 lesson, already paid for).

     STAGING (default, unchanged):
       … staging-backup.js --label pre-cleanroom
     PRODUCTION (requires the attestation, exactly):
       GRUBANO_BACKUP_CONFIRM="I AUTHORIZE A PRODUCTION DATABASE BACKUP" \
         … staging-backup.js --production --label pre-launch

   A backup is READ-ONLY on both targets: the operator never writes to the database. Clean Room runbook step 1
   (docs/ops/CLEAN-ROOM-RUNBOOK.md §4) — the `--i-confirm-local-backup` attestation
   of clean-room.js must rest on THIS output, never on a stale download.

     ~/nodevenv/app.grubano.com/24/bin/node ~/app.grubano.com/scripts/server/staging-backup.js --label pre-cleanroom

   WHAT IT DOES (and nothing else):
     1. env: DATABASE_URL (+ NEXTAUTH_URL) from process.env or the app .env.local;
     2. PROVE STAGING (refuses production db / URL, refuses ambiguity);
     3. mysqldump --single-transaction --quick --routines --triggers via a 0600
        defaults-extra-file (deleted right after) → ~/grubano-backups/staging-<label>-<ts>.sql.gz
        (timestamped, NEVER overwrites, keeps every previous backup);
     4. VERIFY the dump: size ≥ 512 B · "-- Dump completed" marker · INSERT ≥ 1 ·
        gzip round-trip equality · sha256 of the .gz ·
        MANIFEST: every base table of the schema has its CREATE TABLE in the dump
        and every NON-EMPTY table (live COUNT(*)) has ≥ 1 INSERT — a silently
        missing / under-privileged table = FAIL;
     5. print a single PASS / FAIL block with path · size · sha256 · manifest.
   NO write to the database (COUNT(*) reads only). NO Stripe. NO secret printed
   (DSN masked, password only in the transient 0600 cnf). Idempotent: every run
   makes a NEW file; a name collision = FAIL, never an overwrite.
   Overrides for LOCAL rehearsal only: MYSQLDUMP_BIN, GRUBANO_BACKUP_DIR.

   R120/R121 — (a) DISK-SPACE GUARD: before creating ANY file the operator refuses to start when the free space of the backup
   directory (fs.statfsSync) is below max(2 x the live data+index size estimate, 256 MiB). (b) SAFE CLEANUP: every failure path
   removes ONLY the files THIS run created (claimed before an exclusive 'wx' create, released on EEXIST); a pre-existing file is
   never deleted, whatever the failure. main() takes { statfs, floorBytes } as FUNCTION PARAMETERS for tests only (never env).
   ═══════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
// R107 — dumps and the transient credential file are owner-only (0600, dir 0700), created exclusively.
const { ensurePrivateDir, writePrivateFile, openPrivateFile } = require('./private-file')

// ── env: DATABASE_URL + NEXTAUTH_URL from process env or .env.local (cwd, then app root) — read when main() runs, never on require()
function loadEnv() {
  if (process.env.DATABASE_URL && process.env.NEXTAUTH_URL) return
  for (const dir of [process.cwd(), path.join(__dirname, '..', '..')]) {
    const f = path.join(dir, '.env.local')
    if (!fs.existsSync(f)) continue
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
    if (process.env.DATABASE_URL) break
  }
}

let MYSQLDUMP = 'mysqldump'
let BACKUP_DIR = ''
const ARGS = process.argv.slice(2)
/* PROD-3 — TARGET. `--production` is the ONLY way to reach the production branch, and it additionally
   requires the attestation sentence below. Absent or misspelt ⇒ STAGING, which is the safe direction:
   the staging guard refuses a production DSN, so a typo can never dump production by accident. */
const TARGET = ARGS.includes('--production') ? 'production' : 'staging'
const PROD_CONFIRM_SENTENCE = 'I AUTHORIZE A PRODUCTION DATABASE BACKUP'
const labelIdx = ARGS.indexOf('--label')
const LABEL = (labelIdx >= 0 && ARGS[labelIdx + 1] ? ARGS[labelIdx + 1] : 'manual').replace(/[^a-z0-9-]/gi, '-').slice(0, 40)

function maskDsn(dsn) { try { const u = new URL(dsn); return `${u.protocol}//***:***@${u.host}${u.pathname}` } catch { return '(unparseable, masked)' } }
/* R121 — OWNERSHIP. A path is removable only if THIS run claimed it while it did not exist (claim() runs right before the
   exclusive 'wx' create) and the create did not fail with EEXIST (isExists() releases the claim: the file is another run's). */
const OWN = new Set()
function claim(p) { if (fs.existsSync(p)) return false; OWN.add(path.resolve(p)); return true }
function cleanup(p) { const k = path.resolve(p); if (!OWN.has(k)) return; OWN.delete(k); try { fs.unlinkSync(k) } catch {} }
function cleanupAll() { for (const k of [...OWN]) cleanup(k) }
function isExists(e) { const x = !!e && e.code === 'EEXIST'; if (x && e.path) OWN.delete(path.resolve(String(e.path))); return x }

/* R121 — DISK-SPACE GUARD (byte-identical with staging-restore.js; tests/r120-* pins the two sources equal).
   Refuses when the free bytes of `dir` are below max(2 x expectedBytes, floorBytes). Fail-closed: when the free space cannot be
   measured the run is refused. `statfs` / `floorBytes` are function parameters for tests only. */
const DISK_FLOOR_BYTES = 256 * 1024 * 1024
function assertDiskSpace(dir, expectedBytes, { statfs = fs.statfsSync, floorBytes = DISK_FLOOR_BYTES } = {}) {
  if (typeof statfs !== 'function') return { ok: false, reason: 'cannot measure free disk space (fs.statfsSync needs Node >= 18.15)' }
  let free
  try { const st = statfs(dir); free = Number(st.bavail) * Number(st.bsize) } catch (e) { return { ok: false, reason: 'cannot measure free disk space (' + String((e && e.code) || e).slice(0, 40) + ')' } }
  if (!Number.isFinite(free)) return { ok: false, reason: 'cannot measure free disk space (unreadable statfs)' }
  const exp = Math.max(0, Number(expectedBytes) || 0)
  const need = Math.max(2 * exp, floorBytes)
  if (free < need) return { ok: false, reason: 'not enough free disk space in ' + dir + ': ' + free + ' bytes free < ' + need + ' required (max(2 x ' + exp + ', floor ' + floorBytes + '))', free, need }
  return { ok: true, free, need }
}
function pass(o) {
  console.log('========================================')
  console.log('GRUBANO STAGING BACKUP')
  console.log('RESULT: PASS')
  console.log('BACKUP FILE: ' + o.file)
  console.log('SIZE: ' + o.size)
  console.log('SHA256: ' + o.sha256)
  console.log('DUMP: ' + o.dump)
  console.log('MANIFEST: ' + o.manifest)
  console.log('DATABASE CHANGED: NO')
  console.log('NEXT: download this file OFF the server (cPanel File Manager), check sha256 locally, then Clean Room step 2.')
  console.log('========================================')
  process.exit(0)
}
function fail(step, action) {
  cleanupAll() // R121 — only the files this run created
  console.log('========================================')
  console.log('GRUBANO STAGING BACKUP')
  console.log('RESULT: FAIL')
  console.log('FAILED STEP: ' + step)
  console.log('DATABASE CHANGED: NO')
  console.log('SAFE TO CONTINUE: NO')
  console.log('ACTION: ' + (action || 'RETURN THIS OUTPUT TO CLAUDE CODE'))
  console.log('========================================')
  process.exit(1)
}

async function main(opts = {}) {
  loadEnv()
  MYSQLDUMP = process.env.MYSQLDUMP_BIN || 'mysqldump'
  BACKUP_DIR = process.env.GRUBANO_BACKUP_DIR || path.join(os.homedir(), 'grubano-backups')
  // ── 1. env ───────────────────────────────────────────────────────────────
  const DSN = process.env.DATABASE_URL
  if (!DSN) return fail('1 env: DATABASE_URL absent', 'run inside ~/app.grubano.com (reads .env.local)')
  let url
  try { url = new URL(DSN) } catch { return fail('1 env: DATABASE_URL unparseable') }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''))
  console.log(`[db-backup] TARGET=${TARGET.toUpperCase()}`, '|', maskDsn(DSN), '| label:', LABEL)

  /* ── 2. PROVE THE TARGET — the SAME predicates as phase1-staging-migrate.js, applied in
     whichever direction was asked for. Both branches are refusals: neither can be satisfied by
     ambiguity, and the environment must positively identify itself. */
  const nextUrl = (process.env.NEXTAUTH_URL || '').toLowerCase()
  const dbLooksStaging = /_staging$/.test(dbName)
  const urlLooksStaging = nextUrl.includes('app.grubano.com') || nextUrl.includes('business.grubano.com') || nextUrl.includes('localhost')
  const dbLooksProd = dbName === 'deyi0010_grubano' || (/grubano$/.test(dbName) && !dbLooksStaging)
  const urlLooksProd = /(^|\/\/)grubano\.com/.test(nextUrl) && !nextUrl.includes('app.grubano.com') && !nextUrl.includes('business.grubano.com')
  if (TARGET === 'staging') {
    if (dbLooksProd || urlLooksProd) return fail(`2 staging-proof: target looks like PRODUCTION (${urlLooksProd ? 'NEXTAUTH_URL=grubano.com' : 'db=' + dbName})`, 'run on STAGING only, or pass --production with the attestation')
    if (!dbLooksStaging && !urlLooksStaging) return fail(`2 staging-proof: cannot confirm STAGING (db=${dbName}, url=${nextUrl || 'unset'})`, 'confirm staging env')
  } else {
    /* PRODUCTION. The attestation is checked FIRST, before anything about the environment is
       reported, so `--production` typed on a staging shell says what is missing rather than
       leaking a comparison. Then the mirror image of the staging guard: production must be
       POSITIVELY identified, and anything that looks like staging is refused — a `--production`
       run that would have dumped staging is a false backup, and a false backup is worse than
       none because it is the one someone restores from. */
    if (process.env.GRUBANO_BACKUP_CONFIRM !== PROD_CONFIRM_SENTENCE) {
      return fail('2 production-proof: GRUBANO_BACKUP_CONFIRM is not the exact attestation sentence', 'set GRUBANO_BACKUP_CONFIRM="' + PROD_CONFIRM_SENTENCE + '"')
    }
    if (dbLooksStaging || urlLooksStaging) return fail(`2 production-proof: --production was asked for but the target looks like STAGING (db=${dbName}, url=${nextUrl || 'unset'})`, 'drop --production, or point at production')
    if (!dbLooksProd && !urlLooksProd) return fail(`2 production-proof: cannot confirm PRODUCTION (db=${dbName}, url=${nextUrl || 'unset'})`, 'confirm the production env')
  }

  // ── 3. live manifest (READ ONLY) via the server Prisma client ────────────
  let PrismaClient
  try { ({ PrismaClient } = require('@prisma/client')) } catch { return fail('3 prisma: @prisma/client not found', 'run inside ~/app.grubano.com') }
  const prisma = new PrismaClient()
  let tables = []
  const live = new Map()
  let expectedBytes = 0
  try {
    const rows = await prisma.$queryRawUnsafe(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = ? ORDER BY TABLE_NAME', dbName, 'BASE TABLE')
    tables = rows.map((r) => String(r.t)).filter((t) => t !== '_prisma_migrations')
    if (tables.length < 10) { await prisma.$disconnect(); return fail(`3 manifest: only ${tables.length} base tables found in ${dbName}`, 'wrong database?') }
    for (const t of tables) {
      const r = await prisma.$queryRawUnsafe('SELECT COUNT(*) AS n FROM `' + t.replace(/`/g, '') + '`')
      live.set(t, Number(r?.[0]?.n ?? 0))
    }
    // R121 — expected dump size = live data + index bytes (information_schema estimate, READ ONLY); failure => 0 => the floor alone applies
    try {
      const sz = await prisma.$queryRawUnsafe('SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS b FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', dbName)
      expectedBytes = Number(sz?.[0]?.b ?? 0)
    } catch { expectedBytes = 0 }
  } catch (e) {
    await prisma.$disconnect()
    return fail('3 manifest: live COUNT(*) failed (' + String(e.message || e).split('\n')[0].slice(0, 120) + ')')
  }
  await prisma.$disconnect()
  const totalRows = [...live.values()].reduce((a, b) => a + b, 0)

  // ── 4. mysqldump → .sql (0600 cnf, deleted in finally) ───────────────────
  // R107 — a NEW directory is created 0700; an EXISTING one is never chmodded (it could be $HOME or an
  // app root): it must already be a private, owned, real directory, otherwise refuse.
  try { ensurePrivateDir(BACKUP_DIR) } catch (e) {
    return fail('4 backup: backup directory not private (' + String(e.message || e).split('\n')[0].slice(0, 160) + ')', 'use a DEDICATED backup directory and chmod 700 it yourself')
  }
  // R121 — disk-space guard BEFORE any file exists: a full disk must never leave a half-written dump behind.
  const space = assertDiskSpace(BACKUP_DIR, expectedBytes, { statfs: opts.statfs, floorBytes: opts.floorBytes })
  if (!space.ok) return fail('4 backup: ' + space.reason, 'free disk space (or use another dedicated backup directory), then retry')
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+/, '')
  // PROD-3 — the TARGET is in the filename: a production dump must never be mistaken for a
  // staging one in ~/grubano-backups, least of all by whoever is choosing what to restore.
  const sqlPath = path.join(BACKUP_DIR, `${TARGET}-${LABEL}-${stamp}.sql`)
  const gzPath = sqlPath + '.gz'
  if (fs.existsSync(gzPath) || fs.existsSync(sqlPath)) return fail('4 backup: target file already exists (never overwritten): ' + gzPath, 'retry in a second')
  const cnfPath = path.join(BACKUP_DIR, `.my-${stamp}.cnf`)
  claim(cnfPath)
  try {
    writePrivateFile(cnfPath,
      `[client]\nhost=${url.hostname}\nport=${url.port || 3306}\nuser=${decodeURIComponent(url.username)}\npassword="${decodeURIComponent(url.password)}"\n`,
    )
  } catch (e) {
    // R107 — EEXIST = another run owns that path: never delete it. Anything else: our own partial file.
    if (isExists(e)) return fail('4 backup: target file already exists (never overwritten): ' + cnfPath, 'retry in a second')
    cleanup(cnfPath)
    return fail('4 backup: credential file not created privately (' + String(e.message || e).split('\n')[0].slice(0, 120) + ')')
  }
  let sqlFd = null
  claim(sqlPath)
  try {
    sqlFd = openPrivateFile(sqlPath)
  } catch (e) {
    cleanup(cnfPath) // ours (created above)
    if (isExists(e)) return fail('4 backup: target file already exists (never overwritten): ' + sqlPath, 'retry in a second')
    cleanup(sqlPath)
    return fail('4 backup: dump file not created privately (' + String(e.message || e).split('\n')[0].slice(0, 120) + ')')
  }
  try {
    execFileSync(MYSQLDUMP, ['--defaults-extra-file=' + cnfPath, '--single-transaction', '--quick', '--routines', '--triggers', '--default-character-set=utf8mb4', dbName],
      { stdio: ['ignore', sqlFd, 'pipe'], maxBuffer: 1024 * 1024 * 1024 })
  } catch (e) {
    if (sqlFd !== null) { try { fs.closeSync(sqlFd) } catch {} sqlFd = null }
    cleanup(cnfPath); cleanup(sqlPath)
    return fail('4 backup: mysqldump failed (' + String(e.message || e).split('\n')[0].slice(0, 120) + ')', 'check mysqldump availability / credentials')
  } finally {
    if (sqlFd !== null) { try { fs.closeSync(sqlFd) } catch {} }
    cleanup(cnfPath)
  }

  // ── 5. verify the dump ───────────────────────────────────────────────────
  const sqlText = fs.readFileSync(sqlPath, 'utf8')
  const sizeBytes = Buffer.byteLength(sqlText)
  const insertCount = (sqlText.match(/^INSERT INTO /gm) || []).length
  // R117 — the completion trailer must sit in the LAST 256 BYTES (it is the final line of a complete dump): the same
  // text mid-dump (a comment, a row value) must not vouch for a truncated dump. Same rule as r99-staging-migrate.js.
  const completed = /-- Dump\s+completed/.test(Buffer.from(sqlText).subarray(-256).toString('latin1'))
  if (sizeBytes < 512) { cleanup(sqlPath); return fail(`5 verify: dump trivially small (${sizeBytes} bytes, < 512)`) }
  if (!completed) { cleanup(sqlPath); return fail('5 verify: no "-- Dump completed" marker (truncated dump)') }
  if (totalRows > 0 && insertCount < 1) { cleanup(sqlPath); return fail(`5 verify: 0 INSERT statements but live database has ${totalRows} rows`) }
  // MANIFEST: every schema table has a CREATE TABLE; every non-empty table has ≥ 1 INSERT.
  const missingCreate = tables.filter((t) => !sqlText.includes('CREATE TABLE `' + t + '`'))
  const missingInsert = tables.filter((t) => live.get(t) > 0 && !new RegExp('^INSERT INTO `' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '` ', 'm').test(sqlText))
  if (missingCreate.length) { cleanup(sqlPath); return fail('5 manifest: CREATE TABLE missing in dump for ' + missingCreate.slice(0, 8).join(',') + (missingCreate.length > 8 ? '…' : '')) }
  if (missingInsert.length) { cleanup(sqlPath); return fail('5 manifest: non-empty table(s) without INSERT in dump: ' + missingInsert.slice(0, 8).join(',') + (missingInsert.length > 8 ? '…' : ''), 'dump privileges / truncated?') }
  // gzip via zlib + round-trip equality; sha256 of the .gz (what the founder downloads).
  const gz = zlib.gzipSync(Buffer.from(sqlText))
  claim(gzPath)
  try { writePrivateFile(gzPath, gz) } catch (e) {
    cleanup(sqlPath) // ours
    if (isExists(e)) return fail('5 verify: target file already exists (never overwritten): ' + gzPath, 'retry in a second')
    cleanup(gzPath)
    return fail('5 verify: .gz not created privately (' + String(e.message || e).split('\n')[0].slice(0, 120) + ')')
  }
  let gzOk = false
  try { gzOk = zlib.gunzipSync(fs.readFileSync(gzPath)).equals(Buffer.from(sqlText)) } catch { gzOk = false }
  if (!gzOk) { cleanup(sqlPath); cleanup(gzPath); return fail('5 verify: gzip integrity check failed') }
  cleanup(sqlPath) // keep only the .gz
  const gzBuf = fs.readFileSync(gzPath)
  const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex')
  const nonEmpty = tables.filter((t) => live.get(t) > 0)
  const manifest = `${tables.length} tables (all CREATE present) · ${nonEmpty.length} non-empty all with INSERT · ${totalRows} rows · ` +
    nonEmpty.map((t) => `${t}=${live.get(t)}`).join(' ')
  return pass({
    file: gzPath,
    size: `${gzBuf.length} bytes gz (${(gzBuf.length / 1024).toFixed(1)} KB) · ${sizeBytes} bytes sql`,
    sha256,
    dump: `completed marker OK · ${insertCount} INSERT statements · gzip round-trip OK`,
    manifest,
  })
}

module.exports = { main, assertDiskSpace, claim, cleanup, cleanupAll, isExists, DISK_FLOOR_BYTES }

if (require.main === module) main().catch((e) => fail('unexpected: ' + String(e && e.message || e).slice(0, 160)))
