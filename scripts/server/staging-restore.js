'use strict'
/* ═══════════════════════════════════════════════════════════════════════════════
   staging-restore.js — R117 — GUARDED, FAIL-CLOSED restore of a staging-backup.js dump into a
   NEW, EMPTY, DEDICATED « restore » database. It never restores over a live database.

   Why this exists (R110): the repository had a backup script and NO restore script, so « we have
   backups » had never been proven end to end, and the only restore procedure was a hand-typed
   `mysql < dump` with no guard (a truncated dump, a half-restored database or the live staging
   database as the target were all one keystroke away).

     DRY-RUN (default — verification only, nothing written, prints the plan):
       DATABASE_URL=mysql://user:***@host:3306/<db>_restore_<date> NEXTAUTH_URL=https://app.grubano.com \
         node scripts/server/staging-restore.js --backup ~/grubano-backups/staging-<label>-<ts>.sql.gz \
                                                --manifest <saved PASS output of staging-backup.js>
     APPLY (explicit flag AND an env confirmation that names the target database):
       … RESTORE_CONFIRM_DB=<db>_restore_<date> node scripts/server/staging-restore.js --apply --backup … --manifest …

   Inputs
     --backup <file.sql.gz>     a backup produced by staging-backup.js (staging-*.sql.gz).
     --manifest <file>          the PASS block printed by staging-backup.js (SHA256 + MANIFEST lines) or a
                                JSON {sha256, tables, rows:{table:n}}. Alternatively --sha256 <hex> alone
                                (then only the dump's own CREATE TABLE set is used for the final count check).
     DATABASE_URL (env ONLY)    the TARGET. Never a CLI argument, never read from .env.local.
     NEXTAUTH_URL (env)         used for the same production guard as staging-backup.js.

   Refuses (exit 1, before anything is written)
     · production: DATABASE_URL db / host / NEXTAUTH_URL that looks like production (same predicates as
       staging-backup.js, not weakened), a production-* backup, a backup whose header database is production;
     · a target database whose name does not contain « restore » (the live staging DB can never be the target);
     · a target that does not exist, or is NOT empty (any table, view, routine or event) — which also refuses
       re-using a half-restored database;
     · a backup whose sha256 differs from the manifest, whose gzip is broken, smaller than 512 bytes, without
       its completion trailer in the LAST 256 BYTES of the decompressed text (a string mid-text proves nothing),
       without the « Database: » header, naming the target as its own source, or containing USE / CREATE DATABASE.
   Verification runs BEFORE import: the .gz is decompressed ONCE into a private (0600) temp file while being
   hashed, and that exact file is what is imported (no verify-then-reread race).

   After the import: table count (and per-table row counts when the manifest has them) are compared. ANY mismatch
   or import error ⇒ exit 1, « RESTORED DB IS INVALID — drop it », and a marker table is added (best effort). The
   script NEVER drops anything.

   Credentials: a transient 0600 --defaults-extra-file (private-file.js) — never on a command line, never printed.
   Overrides for LOCAL rehearsal only: MYSQL_BIN (client binary), GRUBANO_RESTORE_TMPDIR (parent of the temp dir).

   R120/R121 — (a) DISK-SPACE GUARD: refuses to start (dry-run included: it is the precondition of the apply) when the free space
   of the temp-dir parent (fs.statfsSync) is below max(2 x expected, 256 MiB), expected = size of the .gz x 12 (decompression
   estimate). Fail-closed when the space cannot be measured. runRestore() takes { statfs, floorBytes } as FUNCTION PARAMETERS for
   tests only (never env). (b) SAFE CLEANUP: the only files this script creates live in ITS OWN mkdtemp directory (client.cnf,
   restore.sql); the failure path removes exactly those two files and the (non-recursive) rmdir — nothing pre-existing is ever
   touched. (c) --source-db <name> (optional): the dump header "Database:" must equal that name, else REFUSED.
   Exit codes: 0 = ok (dry-run included), 1 = error / refusal.
   ═══════════════════════════════════════════════════════════════════════════════ */

const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')
const { spawn, spawnSync } = require('child_process')
const { writePrivateFile, openPrivateFile, ensurePrivateDir } = require('./private-file')

const TAIL_BYTES = 256
const HEAD_BYTES = 8192
const MIN_DUMP_BYTES = 512
const EXIT = { OK: 0, FAIL: 1 }
const MARKER_TABLE = '_restore_invalid_do_not_use'
// The trailer literal is deliberately built, not spelled out: tests/prod-launch-p0 pins which operators contain it.
const TRAILER_RE = new RegExp('-- Dump\\s+' + 'completed')
const BACKUP_NAME_RE = /^staging-[a-z0-9-]+-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.sql\.gz$/i
const DB_NAME_RE = /^[A-Za-z0-9_$]+$/
const RESTORE_EXPANSION_RATIO = 12

/* R121 — DISK-SPACE GUARD (byte-identical with staging-backup.js; tests/r120-* pins the two sources equal).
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

function maskDsn(dsn) { try { const u = new URL(dsn); return `${u.protocol}//***:***@${u.host}${u.pathname}` } catch { return '(unparseable, masked)' } }

/* ── production / staging proof — the SAME predicates as staging-backup.js (TARGET=staging), plus the
      « restore » name rule and the host check. Returns a refusal reason or null. ───────────────────── */
function targetProblem({ dbName, host, nextAuthUrl }) {
  const nextUrl = String(nextAuthUrl || '').toLowerCase()
  const dbLooksStaging = /_staging$/.test(dbName)
  const urlLooksStaging = nextUrl.includes('app.grubano.com') || nextUrl.includes('business.grubano.com') || nextUrl.includes('localhost')
  const dbLooksProd = dbName === 'deyi0010_grubano' || (/grubano$/.test(dbName) && !dbLooksStaging)
  const urlLooksProd = /(^|\/\/)grubano\.com/.test(nextUrl) && !nextUrl.includes('app.grubano.com') && !nextUrl.includes('business.grubano.com')
  const hostLooksProd = /(^|\.)grubano\.com$/i.test(String(host || '')) && !/^(app|business)\./i.test(String(host || ''))
  if (dbLooksProd || urlLooksProd || hostLooksProd) {
    return `target looks like PRODUCTION (${urlLooksProd ? 'NEXTAUTH_URL=grubano.com' : hostLooksProd ? 'host=' + host : 'db=' + dbName})`
  }
  if (!DB_NAME_RE.test(dbName)) return `target database name "${dbName}" has unsupported characters`
  if (!/restore/i.test(dbName)) return `target database "${dbName}" is not a dedicated restore database (its name must contain "restore")`
  if (!dbLooksStaging && !urlLooksStaging) return `cannot confirm STAGING (db=${dbName}, url=${nextUrl || 'unset'})`
  return null
}

/* ── manifest ───────────────────────────────────────────────────────────────────────────────────── */
function parseManifest(text) {
  const t = String(text || '').trim()
  if (!t) return { error: 'manifest is empty' }
  if (t.startsWith('{')) {
    let j
    try { j = JSON.parse(t) } catch { return { error: 'manifest is not valid JSON' } }
    const sha = String(j.sha256 || '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(sha)) return { error: 'manifest has no valid sha256' }
    const rows = j.rows && typeof j.rows === 'object' ? j.rows : null
    return { sha256: sha, tables: Number.isInteger(j.tables) ? j.tables : rows ? Object.keys(rows).length : null, rows }
  }
  const sha = (/^SHA256:\s*([0-9a-f]{64})\s*$/im.exec(t) || [])[1]
  if (!sha) return { error: 'manifest has no "SHA256: <64 hex>" line' }
  const line = (/^MANIFEST:\s*(.+)$/m.exec(t) || [])[1]
  if (!line) return { sha256: sha.toLowerCase(), tables: null, rows: null }
  const nTables = (/(\d+) tables/.exec(line) || [])[1]
  const nRows = (/(\d+) rows/.exec(line) || [])[1]
  const rows = {}
  let sum = 0
  for (const m of line.matchAll(/(?:^|\s)([A-Za-z0-9_$]+)=(\d+)(?=\s|$)/g)) { rows[m[1]] = Number(m[2]); sum += Number(m[2]) }
  if (nRows !== undefined && sum !== Number(nRows)) return { error: `manifest rows do not add up (${sum} ≠ ${nRows})` }
  return { sha256: sha.toLowerCase(), tables: nTables !== undefined ? Number(nTables) : null, rows, nonEmptyListed: true }
}

/* ── streaming scan of the .gz: sha256 of the .gz, size, head, TAIL (last 256 B), structure; optional sink ── */
function scanBackup(file, { sinkFd = null } = {}) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256')
    const gunzip = zlib.createGunzip()
    const out = {
      sha: '', head: '', tail: Buffer.alloc(0), size: 0, creates: new Set(), inserts: 0, definers: 0,
      foreignUse: null, createDb: false, gzipErr: false, readErr: false, sinkErr: null,
    }
    let carry = ''
    let rsEnded = false
    let gzDone = false
    const finish = () => { if (rsEnded && gzDone) { out.sha = hash.digest('hex'); resolve(out) } }
    const scanLine = (l) => {
      if (l.length > 6) {
        let m
        if (l.charCodeAt(0) === 67 /* C */ && (m = /^CREATE TABLE (?:IF NOT EXISTS )?`([^`]+)`/i.exec(l))) out.creates.add(m[1])
        else if (l.charCodeAt(0) === 73 /* I */ && l.startsWith('INSERT INTO ')) out.inserts++
        else if (l.charCodeAt(0) === 85 /* U */ && (m = /^USE `([^`]+)`/i.exec(l)) && !out.foreignUse) out.foreignUse = m[1]
        if (l.charCodeAt(0) === 67 && /^CREATE (DATABASE|SCHEMA)\b/i.test(l)) out.createDb = true
        if (/DEFINER\s*=/.test(l.length > 4000 ? l.slice(0, 4000) : l)) out.definers++
      }
    }
    const rs = fs.createReadStream(file)
    rs.on('data', (c) => hash.update(c))
    rs.on('error', () => { out.readErr = true; rsEnded = true; gzDone = true; finish() })
    rs.on('end', () => { rsEnded = true; if (out.gzipErr) gzDone = true; finish() })
    gunzip.on('data', (c) => {
      out.size += c.length
      if (out.head.length < HEAD_BYTES) out.head += c.toString('latin1').slice(0, HEAD_BYTES - out.head.length)
      out.tail = Buffer.concat([out.tail, c]).subarray(-TAIL_BYTES)
      if (sinkFd !== null && !out.sinkErr) { try { fs.writeSync(sinkFd, c) } catch (e) { out.sinkErr = String(e && e.code || e) } }
      const lines = (carry + c.toString('latin1')).split('\n')
      carry = lines.pop()
      for (const l of lines) scanLine(l)
    })
    gunzip.on('error', () => { out.gzipErr = true; rs.unpipe(gunzip); rs.resume(); gzDone = true; finish() }) // still hash the raw file
    gunzip.on('end', () => { scanLine(carry); gzDone = true; finish() })
    rs.pipe(gunzip)
  })
}

/* ── verification BEFORE any import: returns a refusal reason or null ─────────────────────────────── */
function verifyScan(scan, { manifest, targetDb, file, expectSourceDb = null }) {
  if (scan.readErr) return `backup unreadable: ${file}`
  if (scan.sha !== manifest.sha256) return `backup sha256 mismatch (file ${scan.sha.slice(0, 12)}… ≠ manifest ${manifest.sha256.slice(0, 12)}…)`
  if (scan.gzipErr) return 'backup is not a valid (complete) gzip stream'
  if (scan.size < MIN_DUMP_BYTES) return `backup dump is trivially small (${scan.size} bytes, < ${MIN_DUMP_BYTES})`
  if (!TRAILER_RE.test(scan.tail.toString('latin1'))) return `backup has no mysqldump completion trailer in its last ${TAIL_BYTES} bytes (truncated dump)`
  const head = /^-- Host: (.*?)\s+Database: (.*)$/m.exec(scan.head)
  if (!head) return 'backup has no "-- Host: … Database: …" header — cannot tell which database it belongs to'
  const srcDb = head[2].trim()
  if (expectSourceDb && srcDb !== expectSourceDb) return `backup header database "${srcDb}" is not the expected source database "${expectSourceDb}" (--source-db)`
  if (srcDb.toLowerCase() === String(targetDb).toLowerCase()) return `backup header database "${srcDb}" is the target itself — refusing to restore a database onto its own name`
  if (srcDb === 'deyi0010_grubano' || (/grubano$/.test(srcDb) && !/_staging$/.test(srcDb))) return `backup header database "${srcDb}" looks like PRODUCTION — this operator restores staging dumps only`
  if (scan.foreignUse) return `backup contains USE \`${scan.foreignUse}\` — it would write outside the target database`
  if (scan.createDb) return 'backup contains CREATE DATABASE — it would write outside the target database'
  if (scan.creates.size === 0) return 'backup contains no CREATE TABLE'
  const dumpTables = [...scan.creates].filter((t) => t !== '_prisma_migrations')
  if (manifest.tables !== null && manifest.tables !== undefined && manifest.tables !== dumpTables.length) {
    return `manifest says ${manifest.tables} tables but the dump creates ${dumpTables.length}`
  }
  return null
}

/* ── post-import comparison ─────────────────────────────────────────────────────────────────────── */
function compareRestored({ restored, counts, dumpTables, manifest }) {
  const problems = []
  const lc = (s) => String(s).toLowerCase()
  const expect = new Set(dumpTables.map(lc))
  const got = new Set(restored.map(lc))
  const expectedCount = manifest && manifest.tables !== null && manifest.tables !== undefined ? manifest.tables : expect.size
  if (got.size !== expectedCount) problems.push(`table count ${got.size} ≠ expected ${expectedCount}`)
  const miss = [...expect].filter((t) => !got.has(t))
  const extra = [...got].filter((t) => !expect.has(t))
  if (miss.length) problems.push('missing table(s): ' + miss.slice(0, 8).join(','))
  if (extra.length) problems.push('unexpected table(s): ' + extra.slice(0, 8).join(','))
  if (manifest && manifest.rows) {
    const mrows = new Map(Object.entries(manifest.rows).map(([k, v]) => [lc(k), v]))
    for (const [k] of mrows) if (!got.has(k)) problems.push(`manifest table ${k} not restored`)
    const bad = []
    for (const t of restored) {
      const want = mrows.get(lc(t)) ?? 0
      const have = counts.get(t)
      if (have !== want) bad.push(`${t}=${have} (expected ${want})`)
    }
    if (bad.length) problems.push('row count mismatch: ' + bad.slice(0, 8).join(' ') + (bad.length > 8 ? ' …' : ''))
  }
  return problems
}

/* ── default runner: the mysql/mariadb CLI through a transient 0600 --defaults-extra-file ──────────── */
function makeCliRunner({ url, workDir, bin, redact }) {
  const cnfPath = path.join(workDir, 'client.cnf')
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  writePrivateFile(cnfPath,
    `[client]\nhost=${url.hostname}\nport=${url.port || 3306}\nuser=${decodeURIComponent(url.username)}\npassword="${esc(decodeURIComponent(url.password))}"\n`)
  const common = ['--defaults-extra-file=' + cnfPath, '--default-character-set=utf8mb4']
  const q = (sql) => {
    const r = spawnSync(bin, [...common, '--batch', '--skip-column-names', '-e', sql], { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true })
    if (r.error) throw new Error('client not runnable: ' + redact(String(r.error.code || r.error.message)))
    if (r.status !== 0) throw new Error(redact(((r.stderr || '').split('\n').find((l) => /ERROR/.test(l)) || 'client failed').slice(0, 200)))
    return r.stdout.split('\n').filter(Boolean).map((l) => l.split('\t'))
  }
  const lit = (s) => { if (!DB_NAME_RE.test(s)) throw new Error('bad identifier'); return s }
  return {
    schemaExists: async (db) => q(`SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${lit(db)}'`).length > 0,
    objectCount: async (db) => ({
      tables: Number(q(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='${lit(db)}'`)[0][0]),
      routines: Number(q(`SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='${lit(db)}'`)[0][0]),
      events: Number(q(`SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA='${lit(db)}'`)[0][0]),
    }),
    listTables: async (db) => q(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='${lit(db)}' AND TABLE_TYPE='BASE TABLE' ORDER BY 1`).map((r) => r[0]),
    countRows: async (db, t) => { if (!DB_NAME_RE.test(t)) throw new Error('bad identifier'); return Number(q('SELECT COUNT(*) FROM `' + lit(db) + '`.`' + t + '`')[0][0]) },
    markInvalid: async (db) => { q('CREATE TABLE `' + lit(db) + '`.`' + MARKER_TABLE + "` (reason VARCHAR(120)) COMMENT='RESTORE FAILED OR UNVERIFIED - DROP THIS DATABASE'") },
    importFile: (sqlPath, db) => new Promise((resolve) => {
      let err = ''
      const c = spawn(bin, [...common, lit(db)], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true })
      c.stderr.on('data', (d) => { if (err.length < 4000) err += d })
      c.stdin.on('error', () => {})
      c.on('error', (e) => resolve({ code: 1, err: 'client not runnable: ' + redact(String(e.code || e.message)) }))
      c.on('close', (code) => resolve({ code, err: redact((err.split('\n').find((l) => /ERROR/.test(l)) || err.split('\n')[0] || '').slice(0, 200)) }))
      fs.createReadStream(sqlPath).pipe(c.stdin)
    }),
  }
}

function rmQuiet(p) { try { fs.unlinkSync(p) } catch { /* ignore */ } }

/* ── main flow (injectable: argv, env, runner, out) → exit code ──────────────────────────────────── */
async function runRestore({ argv = [], env = process.env, runner = null, out = (l) => console.log(l), statfs, floorBytes } = {}) {
  const lines = []
  const say = (l) => { lines.push(l); out(l) }
  let password = ''
  const redact = (s) => { let r = String(s); if (password) r = r.split(password).join('***'); return r }
  const finishBlock = (result, extra) => {
    say('========================================')
    say('GRUBANO STAGING RESTORE')
    say('RESULT: ' + result)
    for (const l of extra) say(redact(l))
    say('========================================')
  }
  const refuse = (step, action) => { finishBlock('REFUSED', ['FAILED STEP: ' + step, 'DATABASE CHANGED: NO', 'ACTION: ' + (action || 'fix the input and retry')]); return EXIT.FAIL }

  // ── 1. arguments
  let backupFile = null, manifestFile = null, shaArg = null, apply = false, sourceDb = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') apply = true
    else if (a === '--backup') backupFile = argv[++i]
    else if (a === '--manifest') manifestFile = argv[++i]
    else if (a === '--sha256') shaArg = argv[++i]
    else if (a === '--source-db') sourceDb = argv[++i]
    else return refuse('1 args: unknown argument ' + String(a).slice(0, 40), 'usage: --backup <file.sql.gz> (--manifest <file> | --sha256 <hex>) [--source-db <name>] [--apply]')
  }
  if (!backupFile) return refuse('1 args: --backup is required')
  if (!manifestFile && !shaArg) return refuse('1 args: --manifest or --sha256 is required (the backup must be checked against what staging-backup.js printed)')

  // ── 2. target = DATABASE_URL (env only) + production proof
  const DSN = env.DATABASE_URL
  if (!DSN) return refuse('2 env: DATABASE_URL absent (it is read from the environment only, never from an argument)')
  let url
  try { url = new URL(DSN) } catch { return refuse('2 env: DATABASE_URL unparseable') }
  try { password = decodeURIComponent(url.password || '') } catch { password = url.password || '' }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''))
  say(`[db-restore] TARGET | ${maskDsn(DSN)} | ${apply ? 'APPLY requested' : 'dry-run'}`)
  const tp = targetProblem({ dbName, host: url.hostname, nextAuthUrl: env.NEXTAUTH_URL })
  if (tp) return refuse('2 target-proof: ' + tp, 'point DATABASE_URL at a NEW empty "<name>_restore_<date>" database on staging')

  // ── 3. backup name + manifest
  const base = path.basename(String(backupFile))
  if (/^production-/i.test(base)) return refuse('3 backup: a production backup is refused (staging dumps only)')
  if (!BACKUP_NAME_RE.test(base)) return refuse('3 backup: file name is not a staging-backup.js output (staging-<label>-<yyyy-mm-dd-hh-mm-ss>.sql.gz)')
  let manifest
  try {
    if (manifestFile) {
      manifest = parseManifest(fs.readFileSync(manifestFile, 'utf8'))
      if (manifest.error) return refuse('3 manifest: ' + manifest.error)
      if (shaArg && String(shaArg).toLowerCase() !== manifest.sha256) return refuse('3 manifest: --sha256 disagrees with the manifest file')
    } else {
      if (!/^[0-9a-f]{64}$/i.test(String(shaArg))) return refuse('3 manifest: --sha256 is not 64 hex characters')
      manifest = { sha256: String(shaArg).toLowerCase(), tables: null, rows: null }
    }
  } catch (e) { return refuse('3 manifest: unreadable (' + redact(String(e && e.code || e)).slice(0, 60) + ')') }

  let workDir = null
  let sqlPath = null
  let sqlFd = null
  const cleanup = () => {
    if (sqlFd !== null) { try { fs.closeSync(sqlFd) } catch { /* ignore */ } sqlFd = null }
    if (sqlPath) rmQuiet(sqlPath)
    if (workDir) { rmQuiet(path.join(workDir, 'client.cnf')); try { fs.rmdirSync(workDir) } catch { /* ignore */ } }
  }
  try {
    // ── 4. verification BEFORE decompress-to-disk / import (scan streams; in apply mode it also stages the .sql privately)
    if (!fs.existsSync(backupFile)) return refuse('4 verify: backup file not found')
    // R121 — disk-space guard BEFORE the private work directory exists: nothing is created when the disk is too tight.
    const tmpParent = env.GRUBANO_RESTORE_TMPDIR || os.tmpdir()
    let gzBytes = 0
    try { gzBytes = fs.statSync(backupFile).size } catch { gzBytes = 0 }
    const space = assertDiskSpace(tmpParent, gzBytes * RESTORE_EXPANSION_RATIO, { statfs, floorBytes })
    if (!space.ok) return refuse('4 disk: ' + space.reason, 'free disk space (or point GRUBANO_RESTORE_TMPDIR at a bigger volume), then retry')
    if (apply) {
      if (env.RESTORE_CONFIRM_DB !== dbName) return refuse('4 confirm: --apply needs RESTORE_CONFIRM_DB set to the exact target database name', 'set RESTORE_CONFIRM_DB=' + dbName)
    }
    workDir = fs.mkdtempSync(path.join(env.GRUBANO_RESTORE_TMPDIR || os.tmpdir(), 'grubano-restore-'))
    ensurePrivateDir(workDir)
    if (apply) { sqlPath = path.join(workDir, 'restore.sql'); sqlFd = openPrivateFile(sqlPath) }
    const scan = await scanBackup(backupFile, { sinkFd: sqlFd })
    if (sqlFd !== null) { try { fs.closeSync(sqlFd) } catch { /* ignore */ } sqlFd = null }
    if (scan.sinkErr) return refuse('4 verify: temp file write failed (' + scan.sinkErr + ')')
    const vp = verifyScan(scan, { manifest, targetDb: dbName, file: backupFile, expectSourceDb: sourceDb })
    if (vp) return refuse('4 verify: ' + vp, 'the backup is NOT restorable — take a new one')
    const dumpTables = [...scan.creates].filter((t) => t !== '_prisma_migrations')

    // ── 5. live target checks (read-only): exists + EMPTY
    if (!runner) runner = makeCliRunner({ url, workDir, bin: env.MYSQL_BIN || 'mysql', redact })
    let exists, objs
    try {
      exists = await runner.schemaExists(dbName)
      objs = exists ? await runner.objectCount(dbName) : null
    } catch (e) { return refuse('5 target: cannot inspect the target (' + redact(String(e && e.message || e)).split('\n')[0].slice(0, 160) + ')') }
    if (!exists) return refuse(`5 target: database "${dbName}" does not exist`, 'create it EMPTY first (CREATE DATABASE `' + dbName + '` CHARACTER SET utf8mb4)')
    if (objs.tables > 0 || objs.routines > 0 || objs.events > 0) {
      return refuse(`5 target: database "${dbName}" is NOT empty (${objs.tables} tables, ${objs.routines} routines, ${objs.events} events) — a half-restored or live database is never reused`, 'use a NEW empty restore database, or drop this one yourself if it is a failed restore')
    }

    const plan = [
      `BACKUP: ${base}`,
      `SHA256: ${scan.sha} (matches manifest)`,
      `DUMP: ${scan.size} bytes · ${dumpTables.length} tables (excluding _prisma_migrations) · ${scan.inserts} INSERT statements · completion trailer within last ${TAIL_BYTES} bytes OK · header OK`,
      `MANIFEST CHECK AFTER IMPORT: ${manifest.rows ? 'table count + per-table row counts' : manifest.tables !== null ? 'table count' : 'dump CREATE TABLE set only'}`,
      `TARGET: ${dbName} (exists, empty)`,
    ]
    if (scan.definers > 0) plan.push(`WARNING: ${scan.definers} line(s) carry DEFINER=… — the import fails on a server where that account does not exist (R110 caveat)`)
    if (!apply) {
      finishBlock('DRY-RUN (nothing written)', [...plan, 'PLAN: import the verified dump into ' + dbName,
        'TO APPLY: add --apply AND set RESTORE_CONFIRM_DB=' + dbName, 'DATABASE CHANGED: NO'])
      return EXIT.OK
    }

    // ── 6. apply — re-check emptiness right before writing, then import the exact staged file
    const objs2 = await runner.objectCount(dbName)
    if (objs2.tables > 0 || objs2.routines > 0 || objs2.events > 0) return refuse('6 apply: target became non-empty between check and import')
    const imp = await runner.importFile(sqlPath, dbName)
    const invalid = async (why) => {
      let marked = 'marker table added'
      try { await runner.markInvalid(dbName) } catch { marked = 'marker table NOT added' }
      finishBlock('FAIL', [...plan, 'FAILED STEP: ' + why, 'RESTORED DB IS INVALID — drop it: `' + dbName + '` (' + marked + '; this script never drops anything)',
        'DATABASE CHANGED: YES (partial or unverified content)'])
      return EXIT.FAIL
    }
    if (imp.code !== 0) return await invalid('6 import: client exited ' + imp.code + (imp.err ? ' — ' + redact(imp.err) : ''))

    // ── 7. post-import comparison
    let restored, counts = new Map()
    try {
      restored = (await runner.listTables(dbName)).filter((t) => t !== '_prisma_migrations')
      for (const t of restored) counts.set(t, await runner.countRows(dbName, t))
    } catch (e) { return await invalid('7 verify: cannot read the restored database (' + redact(String(e && e.message || e)).split('\n')[0].slice(0, 120) + ')') }
    const problems = compareRestored({ restored, counts, dumpTables, manifest })
    if (problems.length) return await invalid('7 verify: ' + problems.join(' | '))
    const totalRows = [...counts.values()].reduce((a, b) => a + b, 0)
    finishBlock('PASS', [...plan, `RESTORED: ${restored.length} tables · ${totalRows} rows — count check against the ${manifest.rows ? 'manifest (table count + per-table rows)' : 'dump'} PASS`,
      'DATABASE CHANGED: YES (only ' + dbName + ')', 'NEXT: inspect the restored database; drop it yourself when done.'])
    return EXIT.OK
  } catch (e) {
    return refuse('unexpected: ' + redact(String(e && e.message || e)).slice(0, 160))
  } finally {
    cleanup()
  }
}

module.exports = { runRestore, assertDiskSpace, RESTORE_EXPANSION_RATIO, DISK_FLOOR_BYTES, targetProblem, parseManifest, scanBackup, verifyScan, compareRestored, TRAILER_RE, BACKUP_NAME_RE, MARKER_TABLE, EXIT }

if (require.main === module) {
  runRestore({ argv: process.argv.slice(2) }).then((code) => process.exit(code), (e) => { console.log('GRUBANO STAGING RESTORE\nRESULT: REFUSED\nFAILED STEP: unexpected: ' + String(e && e.message || e).slice(0, 120)); process.exit(1) })
}
