/**
 * R106 — REAL-concurrency proof of the R99 staging migration operator (scripts/server/r99-staging-migrate.js)
 * on a DISPOSABLE MariaDB (opt-in: R106_MARIADB_URL, e.g. mysql://root:pw@127.0.0.1:34114).
 *
 * The operator is driven exactly as an operator would: as a REAL child process, with a REAL backup produced by
 * scripts/server/staging-backup.js, while separate real connections (one Prisma client per writer, connection_limit=1)
 * write to the same database. The test creates/drops its own conc*_staging databases. Fictitious data only.
 *
 * Environment:
 *   R106_MARIADB_URL     server URL (host MUST be 127.0.0.1/localhost and port MUST NOT be 3306)       [required]
 *   R106_SCHEMA_DUMP     path to a pre-R99 schema dump (fictitious data) loaded into each fresh DB      [required]
 *   R106_MARIADB_BIN_DIR directory holding mariadb(.exe) + mariadb-dump(.exe) (default: from PATH)
 *   R106_BACKUP_DIR      where staging-backup.js writes (default: a fresh tmp dir); files made here are removed afterwards
 *
 * Scenarios record timings/outcomes to the console as `[R106] ...` lines.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PrismaClient } from '@prisma/client'

const URL_RAW = process.env.R106_MARIADB_URL
const run = describe.skipIf(!URL_RAW)

const ROOT = path.resolve(__dirname, '..')
const OPERATOR = path.join(ROOT, 'scripts', 'server', 'r99-staging-migrate.js')
const BACKUP_JS = path.join(ROOT, 'scripts', 'server', 'staging-backup.js')
const CONFIRM = 'I AUTHORIZE THE R99 STAGING MIGRATION'
const RB_CONFIRM = 'I AUTHORIZE THE R99 STAGING ROLLBACK'
const T = 120_000

const log = (...a: unknown[]) => console.log('[R106]', ...a)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const jsonSafe = (_k: string, v: unknown) => (typeof v === 'bigint' ? Number(v) : v)

/* ───────────────────────────────── server / process helpers ───────────────────────────────── */
let SRV: { host: string; port: string; user: string; pw: string } = { host: '', port: '', user: '', pw: '' }
const dbUrl = (db: string, extra = '') => `mysql://${SRV.user}:${encodeURIComponent(SRV.pw)}@${SRV.host}:${SRV.port}/${db}${extra}`
const binDir = process.env.R106_MARIADB_BIN_DIR || ''
const exe = (n: string) => (binDir ? path.join(binDir, n + (process.platform === 'win32' ? '.exe' : '')) : n)
const guardDb = (db: string) => { if (!/^conc[a-z0-9]*_staging$/.test(db)) throw new Error('refusing to touch database ' + db) }

function cli(db: string | null, sqlText: string, input?: Buffer) {
  const args = ['-h', SRV.host, '-P', SRV.port, '-u', SRV.user, '--default-character-set=utf8mb4']
  if (db) args.push(db)
  if (!input) args.push('-e', sqlText)
  const r = spawnSync(exe('mariadb'), args, { env: { ...process.env, MYSQL_PWD: SRV.pw }, input, maxBuffer: 256 * 1024 * 1024 })
  if (r.status !== 0) throw new Error('mariadb cli failed: ' + String(r.stderr || r.error))
  return String(r.stdout)
}

const created = new Set<string>()
const clients: PrismaClient[] = []
const tmpDirs: string[] = []
const madeBackups: string[] = []
let BACKUP_DIR = ''
let seq = 0

function client(db: string, connLimit = 1) {
  const c = new PrismaClient({ datasources: { db: { url: dbUrl(db, `?connection_limit=${connLimit}&pool_timeout=120`) } }, log: [] })
  clients.push(c)
  return c
}
async function freshDb(tag: string, seedRows = 0) {
  const db = `conc${tag}${Date.now().toString(36)}${seq++}_staging`.toLowerCase()
  guardDb(db)
  cli(null, `DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
  created.add(db)
  cli(db, '', fs.readFileSync(process.env.R106_SCHEMA_DUMP as string))
  if (seedRows) {
    const c = client(db)
    for (let i = 0; i < seedRows; i++) await insertSi(c, `seed-${i}`, 100)
    await c.$disconnect()
  }
  return db
}
function dropDb(db: string) { guardDb(db); cli(null, `DROP DATABASE IF EXISTS \`${db}\``) }

function takeBackup(db: string, label: string) {
  const r = spawnSync(process.execPath, [BACKUP_JS, '--label', label], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: dbUrl(db), NEXTAUTH_URL: 'http://localhost:3000', GRUBANO_BACKUP_DIR: BACKUP_DIR, MYSQLDUMP_BIN: exe('mariadb-dump') },
  })
  const file = /BACKUP FILE: (.+)/.exec(r.stdout)?.[1]?.trim()
  const sha = /SHA256: ([0-9a-f]{64})/.exec(r.stdout)?.[1]
  if (r.status !== 0 || !file || !sha) throw new Error('staging-backup.js failed: ' + r.stdout + r.stderr)
  madeBackups.push(file)
  return { file, sha }
}

type OpResult = { code: number | null; out: string; ms: number; startedAt: number; endedAt: number }
type OpHandle = { child: ChildProcess; done: Promise<OpResult>; startedAt: number }
function startOperator(db: string, bk: { file: string; sha: string } | null, extra: Record<string, string> = {}, args: string[] = []): OpHandle {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('R99_')) delete env[k]
  Object.assign(env, { DATABASE_URL: dbUrl(db), NEXTAUTH_URL: 'http://localhost:3000', R99_EXPECT_DB: db }, bk ? { R99_BACKUP_FILE: bk.file, R99_BACKUP_SHA256: bk.sha } : {}, extra)
  const startedAt = Date.now()
  const child = spawn(process.execPath, [OPERATOR, ...args], { cwd: ROOT, env })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  const done = new Promise<OpResult>((resolve, reject) => {
    const guard = setTimeout(() => child.kill('SIGKILL'), 100_000)
    child.on('close', (code) => { clearTimeout(guard); const endedAt = Date.now(); if (out.includes(SRV.pw)) { reject(new Error('operator output leaked the DB password')); return } resolve({ code, out, ms: endedAt - startedAt, startedAt, endedAt }) })
  })
  return { child, done, startedAt }
}
const applyOp = (db: string, bk: { file: string; sha: string }) => startOperator(db, bk, { R99_CONFIRM: CONFIRM })
function rollbackOp(db: string, bk: { file: string; sha: string }, exportPath: string) {
  return startOperator(db, bk, { R99_CONFIRM: CONFIRM, R99_ROLLBACK_CONFIRM: RB_CONFIRM, R99_APP_STOPPED: 'yes', R99_ROLLBACK_EXPORT: exportPath }, ['--rollback'])
}
const tailOf = (r: OpResult, n = 8) => r.out.split(/\r?\n/).filter(Boolean).slice(-n).join(' | ')
const resultLine = (r: OpResult) => /RESULT: (.*)/.exec(r.out)?.[1] ?? '(none)'
const newTmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r106-')); tmpDirs.push(d); return d }

async function q<TRow = Record<string, unknown>>(c: PrismaClient, sqlText: string, ...p: unknown[]) {
  return (await c.$queryRawUnsafe(sqlText, ...p)) as TRow[]
}
async function shape(c: PrismaClient, db: string) {
  const col = await q<{ n: bigint }>(c, "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND LOWER(TABLE_NAME)='serviceinvoice' AND COLUMN_NAME='stripecheckoutamountcents'", db)
  const tbl = await q<{ n: bigint }>(c, "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND LOWER(TABLE_NAME)='stripepaymentexception'", db)
  const uniq = await q<{ n: bigint }>(c, "SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND LOWER(TABLE_NAME)='stripepaymentexception' AND COLUMN_NAME='eventId' AND NON_UNIQUE=0", db)
  const idx = await q<{ n: bigint }>(c, "SELECT COUNT(DISTINCT INDEX_NAME) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND LOWER(TABLE_NAME)='stripepaymentexception'", db)
  const bak = await q<{ t: string }>(c, "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND LOWER(TABLE_NAME) LIKE 'stripepaymentexception\\_r99bak\\_%' ORDER BY TABLE_NAME", db)
  return { col: Number(col[0].n) === 1, table: Number(tbl[0].n) === 1, unique: Number(uniq[0].n) === 1, indexes: Number(idx[0].n), bak: bak.map((b) => b.t) }
}
const FULL = { col: true, table: true, unique: true, indexes: 6 }

/* ───────────────────────────────── writers ───────────────────────────────── */
/** Error class from a Prisma raw-query error: the MariaDB error number when present, else the Prisma code. */
function classify(e: unknown): { key: string; ambiguous: boolean; sample: string } {
  const err = e as { code?: string; message?: string }
  const msg = String(err?.message ?? e)
  const n = /Code: `(\d+)`/.exec(msg)?.[1]
  const prismaCode = err?.code
  const key = n ? `ER_${n}` : prismaCode || 'ERR'
  // the commit outcome is unknown only when the connection/pool failed around the statement (not when the server answered with an error number)
  const ambiguous = !n && /^P(1001|1002|1008|1017|2024)$/.test(String(prismaCode))
  return { key, ambiguous, sample: msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-2).join(' | ').slice(0, 220) }
}
type ErrBook = Record<string, { n: number; sample: string }>
const noteErr = (book: ErrBook, k: string, sample: string) => { (book[k] ||= { n: 0, sample }).n++ }
const errCount = (book: ErrBook, pred: (k: string) => boolean = () => true) => Object.entries(book).filter(([k]) => pred(k)).reduce((a, [, v]) => a + v.n, 0)
const errSummary = (book: ErrBook) => Object.fromEntries(Object.entries(book).map(([k, v]) => [k, v.n]))

/** FK checks are disabled per statement (fictitious parents): SET + INSERT travel in one batch on the writer's single connection. */
async function insertSi(c: PrismaClient, id: string, amount: number) {
  await c.$transaction([
    c.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS=0'),
    c.$executeRawUnsafe('INSERT INTO `ServiceInvoice` (`id`,`serviceMissionId`,`restaurantOperatorId`,`prestataireProfileId`,`number`,`amountCents`) VALUES (?,?,?,?,?,?)',
      id, id + '-m', 'fixture-op', 'fixture-pp', 'N-' + id, amount),
  ])
}

type SiStats = { wid: number; inserted: string[]; ambiguousInserts: number; updatesOk: number; ambiguousUpdates: number; reads: number; errors: ErrBook; loops: number }
function startSiWriter(db: string, wid: number, opts: { amountCol?: boolean } = {}) {
  const c = client(db)
  const s: SiStats = { wid, inserted: [], ambiguousInserts: 0, updatesOk: 0, ambiguousUpdates: 0, reads: 0, errors: {}, loops: 0 }
  let stop = false
  const loop = (async () => {
    let n = 0
    while (!stop) {
      s.loops++
      const id = `w${wid}-${n++}`
      try { await insertSi(c, id, 100); s.inserted.push(id) } catch (e) { const k = classify(e); noteErr(s.errors, 'insert:' + k.key, k.sample); if (k.ambiguous) s.ambiguousInserts++ }
      if (s.inserted.length) {
        const target = s.inserted[Math.floor(Math.random() * s.inserted.length)]
        try {
          const af = await c.$executeRawUnsafe('UPDATE `ServiceInvoice` SET `amountCents` = `amountCents` + 1 WHERE `id` = ?', target)
          if (af === 1) s.updatesOk++
        } catch (e) { const k = classify(e); noteErr(s.errors, 'update:' + k.key, k.sample); if (k.ambiguous) s.ambiguousUpdates++ }
        try { await q(c, 'SELECT `id`,`amountCents` FROM `ServiceInvoice` WHERE `id` = ?', target); s.reads++ } catch (e) { const k = classify(e); noteErr(s.errors, 'read:' + k.key, k.sample) }
        if (opts.amountCol) { try { await c.$executeRawUnsafe('UPDATE `ServiceInvoice` SET `stripeCheckoutAmountCents` = 1 WHERE `id` = ?', target) } catch (e) { const k = classify(e); noteErr(s.errors, 'amountcol:' + k.key, k.sample) } }
      }
      await sleep(2)
    }
  })()
  return { stats: s, stop: async () => { stop = true; await loop; return s } }
}

type SpeStats = { wid: number; acked: Set<string>; ambiguous: Set<string>; dupSeen: number; dupHandled: Map<string, number>; errors: ErrBook; ackedAt: Map<string, number> }
const DUP_POOL = 10
/** Webhook-style writer: INSERT; on duplicate eventId (1062) bump attempts like the app's idempotent handler would. */
function startSpeWriter(db: string, wid: number, opts: { dupRatio?: number } = {}) {
  const c = client(db)
  const s: SpeStats = { wid, acked: new Set(), ambiguous: new Set(), dupSeen: 0, dupHandled: new Map(), errors: {}, ackedAt: new Map() }
  const dupRatio = opts.dupRatio ?? 0.25
  let stop = false
  const loop = (async () => {
    let n = 0
    while (!stop) {
      const eventId = Math.random() < dupRatio ? `evt_dup_${Math.floor(Math.random() * DUP_POOL)}` : `evt_w${wid}_${n++}`
      try {
        await c.$executeRawUnsafe('INSERT INTO `StripePaymentException` (`id`,`eventId`,`eventType`,`channel`,`targetType`,`reason`) VALUES (?,?,?,?,?,?)',
          `${wid}-${Math.random().toString(36).slice(2)}-${n}`, eventId, 'checkout.session.completed', 'fixture', 'service_invoice', 'amount_mismatch')
        s.acked.add(eventId); s.ackedAt.set(eventId, Date.now())
      } catch (e) {
        const k = classify(e)
        if (k.key === 'ER_1062') {
          s.dupSeen++
          try {
            const af = await c.$executeRawUnsafe('UPDATE `StripePaymentException` SET `attempts` = `attempts` + 1, `lastSeenAt` = CURRENT_TIMESTAMP(3) WHERE `eventId` = ?', eventId)
            if (af === 1) s.dupHandled.set(eventId, (s.dupHandled.get(eventId) || 0) + 1)
          } catch (e2) { const k2 = classify(e2); noteErr(s.errors, 'dupupdate:' + k2.key, k2.sample) }
        } else { noteErr(s.errors, 'insert:' + k.key, k.sample); if (k.ambiguous) s.ambiguous.add(eventId) }
      }
      await sleep(2)
    }
  })()
  return { stats: s, stop: async () => { stop = true; await loop; return s } }
}

/* ───────────────────────────────── the suite ───────────────────────────────── */
run('R106 — R99 staging migration operator under REAL concurrency (MariaDB, child processes)', () => {

  beforeAll(() => {
    const u = new URL(URL_RAW as string)
    SRV = { host: u.hostname, port: u.port || '3306', user: decodeURIComponent(u.username), pw: decodeURIComponent(u.password) }
    if (!['127.0.0.1', 'localhost'].includes(SRV.host)) throw new Error('R106 refuses a non-loopback host: ' + SRV.host)
    if (SRV.port === '3306') throw new Error('R106 refuses port 3306 (disposable servers only)')
    if (!process.env.R106_SCHEMA_DUMP || !fs.existsSync(process.env.R106_SCHEMA_DUMP)) throw new Error('R106_SCHEMA_DUMP must point to the pre-R99 schema dump')
    BACKUP_DIR = process.env.R106_BACKUP_DIR || newTmpDir()
    fs.mkdirSync(BACKUP_DIR, { recursive: true })
    const v = cli(null, 'SELECT VERSION()')
    log('server', SRV.host + ':' + SRV.port, v.replace(/\s+/g, ' ').trim(), '| lock_wait_timeout/innodb_lock_wait_timeout =', cli(null, 'SELECT @@lock_wait_timeout, @@innodb_lock_wait_timeout').replace(/\s+/g, ' ').trim())
  })
  afterAll(async () => {
    for (const c of clients) { try { await c.$disconnect() } catch { /* ignore */ } }
    for (const db of created) { try { dropDb(db) } catch (e) { log('cleanup: could not drop', db, String(e)) } }
    for (const f of madeBackups) { try { fs.unlinkSync(f) } catch { /* ignore */ } }
    for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } }
  })

  /* ───── 1 ───── */
  it('1. APPLY under load: 8 concurrent ServiceInvoice writers/readers while the operator applies', async () => {
    const db = await freshDb('a')
    const bk = takeBackup(db, 'c1')
    const c = client(db, 2)
    const writers = Array.from({ length: 8 }, (_, i) => startSiWriter(db, i))
    await sleep(2000)
    const op = await applyOp(db, bk).done
    await sleep(1500)
    const stats = await Promise.all(writers.map((w) => w.stop()))

    const inserted = stats.reduce((a, s) => a + s.inserted.length, 0)
    const ambI = stats.reduce((a, s) => a + s.ambiguousInserts, 0)
    const upd = stats.reduce((a, s) => a + s.updatesOk, 0)
    const ambU = stats.reduce((a, s) => a + s.ambiguousUpdates, 0)
    const reads = stats.reduce((a, s) => a + s.reads, 0)
    const errs: ErrBook = {}
    for (const s of stats) for (const [k, v] of Object.entries(s.errors)) { (errs[k] ||= { n: 0, sample: v.sample }).n += v.n }
    const rows = Number((await q<{ n: bigint }>(c, 'SELECT COUNT(*) AS n FROM `ServiceInvoice`'))[0].n)
    const sum = Number((await q<{ s: bigint }>(c, 'SELECT COALESCE(SUM(`amountCents`),0) AS s FROM `ServiceInvoice`'))[0].s)
    const sh = await shape(c, db)
    log('S1 operator', { exit: op.code, ms: op.ms, result: resultLine(op), tail: tailOf(op, 6) })
    log('S1 writers', { writers: stats.length, loops: stats.reduce((a, s) => a + s.loops, 0), insertsAcked: inserted, ambiguous: ambI + ambU, updatesOk: upd, reads, rowsInDb: rows, sumAmount: sum, expectedSum: inserted * 100 + upd, errors: errSummary(errs) }, sh)
    for (const [k, v] of Object.entries(errs)) log('S1 writer error sample', k, v.sample)

    // operator DDL landed (whatever the exit code) and the shape is exactly the contract
    expect(sh).toMatchObject(FULL)
    // no lost / phantom writes: every acked commit is in the table; unknown-outcome statements bound the slack
    expect(rows).toBeGreaterThanOrEqual(inserted)
    expect(rows).toBeLessThanOrEqual(inserted + ambI)
    expect(sum).toBeGreaterThanOrEqual(inserted * 100 + upd)
    expect(sum).toBeLessThanOrEqual((inserted + ambI) * 100 + upd + ambU)
    expect(inserted).toBeGreaterThan(50)
    // every writer error must be one we classify (reported above); a data-integrity error would be a defect
    expect(Object.keys(errs).filter((k) => /ER_(1062|1452|1054)/.test(k))).toEqual([])
    // R106 fix: growth of ServiceInvoice during the apply is a WARN, never a FAIL -> exactly 0
    expect(op.code).toBe(0)
    expect(resultLine(op)).toBe('PASS (APPLIED, WITH WARNINGS)')
    expect(op.out).toMatch(/WARN: \d+ ServiceInvoice row\(s\) written during the apply/)
    // a re-run converges to the same shape (dry no-op since everything is present) and exits 0
    const again = await applyOp(db, bk).done
    log('S1 re-run', { exit: again.code, result: resultLine(again) })
    expect(again.code).toBe(0)
    expect(resultLine(again)).toMatch(/ALREADY_APPLIED/)
  }, T)

  /* ───── 2 ───── */
  it('2. APPLY blocked by a long-open transaction holding a metadata lock on ServiceInvoice', async () => {
    // ---- 2a: lock released while the operator waits -> it must converge
    const db = await freshDb('b', 20)
    const bk = takeBackup(db, 'c2a')
    const admin2 = client(db, 3)
    const holder = client(db)
    let release!: () => void
    const released = new Promise<void>((r) => { release = r })
    let locked!: () => void
    const lockedP = new Promise<void>((r) => { locked = r })
    const holderTx = holder.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT COUNT(*) AS n FROM `ServiceInvoice`')
      locked(); await released
    }, { timeout: 110_000, maxWait: 20_000 })
    await lockedP
    const LW = 3 // R99_LOCK_WAIT_TIMEOUT (s): the operator must give up on its own while the lock stays held
    const op = startOperator(db, bk, { R99_CONFIRM: CONFIRM, R99_LOCK_WAIT_TIMEOUT: String(LW) })
    await sleep(1200)
    const pl = await q<Record<string, unknown>>(admin2, "SELECT ID, TIME, STATE, LEFT(INFO, 70) AS INFO FROM information_schema.PROCESSLIST WHERE DB = ? AND INFO LIKE 'ALTER%'", db)
    log('S2a 1.2s in: ALTER thread =', JSON.stringify(pl, jsonSafe))
    // a plain reader arriving behind the pending ALTER (MDL queue): it is freed as soon as the ALTER gives up
    const t0 = Date.now()
    const probe = q(admin2, 'SELECT COUNT(*) AS n FROM `ServiceInvoice`').then(() => Date.now() - t0)
    const res = await op.done
    const probeMs = await probe
    const midShape = await shape(admin2, db)
    log('S2a lock STILL held ->', { exit: res.code, ms: res.ms, result: resultLine(res), readerBehindAlterWaitedMs: probeMs, shape: midShape, tail: tailOf(res, 6) })
    const tRelease = Date.now()
    release(); await holderTx
    const re0 = await applyOp(db, bk).done                    // lock released -> converges (default 30 s timeout)
    log('S2a after release ->', { exit: re0.code, ms: re0.ms, result: resultLine(re0), sinceReleaseMs: re0.endedAt - tRelease })
    const finalShape = await shape(admin2, db)
    const re = await applyOp(db, bk).done
    log('S2a re-run ->', { exit: re.code, result: resultLine(re), shape: finalShape })

    expect(pl.length).toBeGreaterThanOrEqual(1)                // the ALTER really was queued behind the metadata lock
    expect(res.code).toBe(16)                                  // R106 fix: fails fast instead of waiting 24 h
    expect(res.ms).toBeGreaterThanOrEqual(LW * 1000 - 500); expect(res.ms).toBeLessThan((LW + 5) * 1000)
    expect(res.out).toMatch(/session lock_wait_timeout = 3s/)  // proof the SET reached the DDL connection: the timeout fired at ~3 s, not 30 s / 86400 s
    expect(res.out).toMatch(/LOCK WAIT TIMEOUT after 3s on statement 1\/2/); expect(res.out).toMatch(/0 statement\(s\) applied/); expect(res.out).toMatch(/safe to re-run/); expect(res.out).toMatch(/PROCESSLIST/)
    expect(res.out).toMatch(/DATABASE CHANGED: NO/)
    expect(midShape.col).toBe(false); expect(midShape.table).toBe(false) // nothing applied
    expect(probeMs).toBeLessThan((LW + 5) * 1000)              // the reader queued behind the ALTER was freed by the timeout
    expect(re0.code).toBe(0); expect(resultLine(re0)).toBe('PASS (APPLIED)')
    expect(finalShape).toMatchObject(FULL)
    expect(re.code).toBe(0)
    expect(resultLine(re)).toMatch(/ALREADY_APPLIED/)

    // ---- 2b: the operator is KILLED while its ALTER waits for the lock: is a server-side orphan ALTER left behind?
    const db2 = await freshDb('c', 20)
    const bk2 = takeBackup(db2, 'c2b')
    const a2 = client(db2, 3)
    const holder2 = client(db2)
    let release2!: () => void
    const released2 = new Promise<void>((r) => { release2 = r })
    let locked2!: () => void
    const lockedP2 = new Promise<void>((r) => { locked2 = r })
    const holderTx2 = holder2.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT COUNT(*) AS n FROM `ServiceInvoice`'); locked2(); await released2
    }, { timeout: 110_000, maxWait: 20_000 })
    await lockedP2
    const op2 = applyOp(db2, bk2)
    await sleep(6000)
    const before = await q<Record<string, unknown>>(a2, "SELECT ID, TIME, STATE FROM information_schema.PROCESSLIST WHERE DB = ? AND INFO LIKE 'ALTER%'", db2)
    op2.child.kill('SIGKILL')
    const killed = await op2.done
    await sleep(3000)
    const orphan = await q<Record<string, unknown>>(a2, "SELECT ID, TIME, STATE FROM information_schema.PROCESSLIST WHERE DB = ? AND INFO LIKE 'ALTER%'", db2)
    log('S2b operator killed (exit/signal', killed.code, ') | ALTER thread before kill:', JSON.stringify(before, jsonSafe), '| 3s AFTER kill:', JSON.stringify(orphan, jsonSafe))
    release2(); await holderTx2
    await sleep(3000)
    const afterRelease = await shape(a2, db2)
    log('S2b after the lock was released (orphan ALTER applied without any operator alive?):', afterRelease)
    const re2 = await applyOp(db2, bk2).done
    const fin2 = await shape(a2, db2)
    const re3 = await applyOp(db2, bk2).done
    log('S2b re-run ->', { exit: re2.code, result: resultLine(re2), shape: fin2 }, '| third run ->', { exit: re3.code, result: resultLine(re3) })
    expect(before.length).toBeGreaterThanOrEqual(1)
    // what actually happens to a waiting ALTER once its client is killed: the server drops the thread within 3 s (observed, asserted)
    expect(orphan).toEqual([])
    expect(afterRelease.col).toBe(false); expect(afterRelease.table).toBe(false) // and nothing was applied behind the operator's back
    expect(re2.code).toBe(0)
    expect(fin2).toMatchObject(FULL)
    expect(re3.code).toBe(0)
    expect(resultLine(re3)).toMatch(/ALREADY_APPLIED/)
  }, T)

  /* ───── 3 ───── */
  it('3. Two operator processes started simultaneously on the same database', async () => {
    const outcomes: string[] = []
    for (let round = 0; round < 3; round++) {
      const db = await freshDb('d', 20)
      const bkA = takeBackup(db, `c3a${round}`)
      const bkB = takeBackup(db, `c3b${round}`)
      const c = client(db, 2)
      const a = applyOp(db, bkA)
      const b = applyOp(db, bkB)
      const [ra, rb] = await Promise.all([a.done, b.done])
      const sh = await shape(c, db)
      const third = await applyOp(db, bkA).done
      const sh3 = await shape(c, db)
      const line = { round, A: { exit: ra.code, result: resultLine(ra), ms: ra.ms }, B: { exit: rb.code, result: resultLine(rb), ms: rb.ms }, shape: sh, third: { exit: third.code, result: resultLine(third) } }
      log('S3', JSON.stringify(line))
      for (const r of [ra, rb]) if (r.code !== 0) log('S3 non-zero operator output tail:', tailOf(r, 8))
      outcomes.push(`${ra.code}/${rb.code}`)
      expect(sh).toMatchObject(FULL)
      expect(sh3).toMatchObject(FULL)
      expect(third.code).toBe(0)
      expect(resultLine(third)).toMatch(/ALREADY_APPLIED/)
      // each operator ends with a documented code: PASS, or a clean DDL/VERIFY refusal (16/17) — never UNEXPECTED(18)/CONFIG
      // both processes must end in exit 0: IF NOT EXISTS DDL converges (3 rounds x 2 suites showed 0/0 every time); the live-row WARNs
      // of the apply cannot fire here (no writers). A 16/17 would be a real defect and must fail loudly with its message.
      for (const r of [ra, rb]) expect(r.code, tailOf(r, 6)).toBe(0)
      // result: APPLIED, or - when the other process had already finished its DDL before this one inspected the schema (observed in
      // 1 of 6 rounds: one process starts ~100 ms after the other) - the legitimate no-op ALREADY_APPLIED. Never anything else.
      for (const r of [ra, rb]) expect(resultLine(r)).toMatch(/^PASS \((APPLIED|ALREADY_APPLIED_AND_VERIFIED — no-op)\)$/)
      expect([ra, rb].some((r) => resultLine(r) === 'PASS (APPLIED)')).toBe(true)
    }
    log('S3 exit pairs over rounds:', outcomes.join(' , '))
  }, T)

  /* ───── 4 ───── */
  it('4. Webhook-style StripePaymentException writers (duplicate eventIds) racing the end of APPLY', async () => {
    const db = await freshDb('e', 20)
    const bk = takeBackup(db, 'c4')
    const c = client(db, 2)
    const writers = Array.from({ length: 6 }, (_, i) => startSpeWriter(db, i))
    await sleep(1500) // table absent: every insert fails with ER_1146 (never committed)
    const op = await applyOp(db, bk).done
    await sleep(2500)
    const stats = await Promise.all(writers.map((w) => w.stop()))
    const acked = new Set<string>(); const amb = new Set<string>()
    let dupSeen = 0; const dupHandled = new Map<string, number>()
    const errs: ErrBook = {}
    for (const s of stats) {
      for (const e of s.acked) { expect(acked.has(e)).toBe(false); acked.add(e) } // an eventId is acknowledged to at most ONE writer
      for (const e of s.ambiguous) amb.add(e)
      dupSeen += s.dupSeen
      for (const [k, v] of s.dupHandled) dupHandled.set(k, (dupHandled.get(k) || 0) + v)
      for (const [k, v] of Object.entries(s.errors)) { (errs[k] ||= { n: 0, sample: v.sample }).n += v.n }
    }
    const rows = await q<{ eventId: string; attempts: number }>(c, 'SELECT `eventId`, `attempts` FROM `StripePaymentException`')
    const dbSet = new Set(rows.map((r) => r.eventId))
    const dupAttempts = rows.reduce((a, r) => a + (Number(r.attempts) - 1), 0)
    const handledTotal = [...dupHandled.values()].reduce((a, b) => a + b, 0)
    const sh = await shape(c, db)
    log('S4 operator', { exit: op.code, ms: op.ms, result: resultLine(op), tail: tailOf(op, 5) })
    log('S4 writers', { writers: stats.length, rows: rows.length, distinctEventIds: dbSet.size, acked: acked.size, ambiguous: amb.size, duplicateKeyErrors: dupSeen, duplicateAttemptsRecorded: dupAttempts, dupUpdatesOk: handledTotal, errors: errSummary(errs) }, sh)
    for (const [k, v] of Object.entries(errs)) log('S4 writer error sample', k, v.sample)

    expect(sh).toMatchObject(FULL)
    expect(dbSet.size).toBe(rows.length)                                   // no duplicate eventId rows (unique key holds)
    for (const e of acked) expect(dbSet.has(e)).toBe(true)                 // no lost committed row
    for (const e of dbSet) expect(acked.has(e) || amb.has(e)).toBe(true)   // no phantom row
    expect(handledTotal).toBe(dupAttempts)                                 // no lost duplicate-handler update
    expect(acked.size).toBeGreaterThan(0)
    expect(dupSeen).toBeGreaterThan(0)
    expect(Object.keys(errs).filter((k) => !/ER_1146/.test(k))).toEqual([]) // only "table does not exist yet" before the CREATE
    expect(op.code).toBe(0)                                                // R106 fix: a non-empty new table is a WARN, not a FAIL
    // the result string must agree exactly with the warnings printed: WITH WARNINGS iff a WARN line is present (rows written before the verification)
    const warned = /WARN:/.test(op.out)
    expect(resultLine(op)).toBe(warned ? 'PASS (APPLIED, WITH WARNINGS)' : 'PASS (APPLIED)')
    log('S4 verification-time warnings:', { warned, firstAckBeforeOperatorEnd: [...stats.flatMap((s) => [...s.ackedAt.values()])].some((t) => t <= op.endedAt) })
    if (/StripePaymentException already holds/.test(op.out)) expect(op.out).toMatch(/schema-BEFORE-code order/)
    const again = await applyOp(db, bk).done
    expect(again.code).toBe(0)
    expect(resultLine(again)).toMatch(/ALREADY_APPLIED/)
  }, T)

  /* ───── 5 + 6 ───── */
  it('5. ROLLBACK under concurrent writes (R99_APP_STOPPED attestation deliberately violated) and 6. re-apply under load', async () => {
    const db = await freshDb('f', 40)
    const bk = takeBackup(db, 'c5')
    const c = client(db, 3)
    const ap = await applyOp(db, bk).done
    expect(ap.code).toBe(0)
    // seed evidence: 20 exception rows + checkout amounts on the 40 invoices
    await c.$executeRawUnsafe('UPDATE `ServiceInvoice` SET `stripeCheckoutAmountCents` = 500')
    for (let i = 0; i < 20; i++) await c.$executeRawUnsafe('INSERT INTO `StripePaymentException` (`id`,`eventId`,`eventType`,`channel`,`targetType`,`reason`) VALUES (?,?,?,?,?,?)', `seed-${i}`, `evt_seed_${i}`, 'x', 'fixture', 'service_invoice', 'seed')

    /* ---- 5a: SPE inserters + checkout-amount updaters (the amounts are covered by the recount-before-drop guard) ---- */
    const dirA = newTmpDir()
    const exportA = path.join(dirA, 'rollback-5a.json')
    const speA = Array.from({ length: 4 }, (_, i) => startSpeWriter(db, 100 + i, { dupRatio: 0 }))
    const amtA = Array.from({ length: 3 }, (_, i) => startAmountWriter(db, i))
    await sleep(1500)
    const rbA = await rollbackOp(db, bk, exportA).done
    await sleep(1500)
    const spesA = await Promise.all(speA.map((w) => w.stop()))
    const amtsA = await Promise.all(amtA.map((w) => w.stop()))
    const shA = await shape(c, db)
    log('S5a rollback under SPE inserts + amount updates', { exit: rbA.code, ms: rbA.ms, result: resultLine(rbA), tail: tailOf(rbA, 5) })
    log('S5a writers', { speAcked: spesA.reduce((a, s) => a + s.acked.size, 0), amountUpdatesOk: amtsA.reduce((a, s) => a + s.ok, 0), errors: errSummary(mergeErrs([...spesA, ...amtsA])) }, shA)
    for (const [k, v] of Object.entries(mergeErrs([...spesA, ...amtsA]))) log('S5a writer error sample', k, v.sample)
    // The column recount (and the exception-row recount) must refuse while writers are active: exit 15, NOTHING dropped or renamed.
    expect(rbA.code).toBe(15)
    expect(rbA.out).toMatch(/changed since the export|row count changed since the export/)
    expect(shA).toMatchObject({ col: true, table: true })
    expect(shA.bak).toEqual([])
    expect(fs.existsSync(exportA)).toBe(true)                            // evidence file exists (written before the guard)

    /* ---- 5b: SPE inserters ONLY (column quiet): the exception-row recount must refuse (15), nothing renamed ---- */
    const dirB = newTmpDir()
    const exportB = path.join(dirB, 'rollback-5b.json')
    const speB = Array.from({ length: 6 }, (_, i) => startSpeWriter(db, 200 + i, { dupRatio: 0 }))
    await sleep(1200)
    const rbB = await rollbackOp(db, bk, exportB).done
    await sleep(500)
    const spesB = await Promise.all(speB.map((w) => w.stop()))
    const shB = await shape(c, db)
    const ackedB = spesB.reduce((a, s) => a + s.acked.size, 0)
    log('S5b rollback with exception writers active', { exit: rbB.code, ms: rbB.ms, result: resultLine(rbB), shape: shB, acked: ackedB, errors: errSummary(mergeErrs(spesB)), tail: tailOf(rbB, 4) })
    expect(rbB.code).toBe(15)
    expect(rbB.out).toMatch(/StripePaymentException row count changed since the export \(\d+→\d+\): a writer is still active/)
    expect(shB).toMatchObject({ col: true, table: true })                  // nothing dropped
    expect(shB.bak).toEqual([])                                            // nothing renamed
    expect(Object.keys(mergeErrs(spesB))).toEqual([])                      // every write kept landing in the live table (no 1146: the table was never touched)
    const liveRows = Number((await q<{ n: bigint }>(c, 'SELECT COUNT(*) AS n FROM `StripePaymentException`'))[0].n)

    /* ---- 5c: writers STOPPED (the real procedure): exit 0, export rows == kept table rows ---- */
    const exportC = path.join(dirB, 'rollback-5c.json')
    const rbC = await rollbackOp(db, bk, exportC).done
    const shC = await shape(c, db)
    const bakTable = shC.bak[0] || ''
    const exp = JSON.parse(fs.readFileSync(exportC, 'utf8')) as { stripePaymentException: { eventId: string }[]; serviceInvoiceCheckoutAmounts: unknown[] }
    const bakCount = bakTable ? Number((await q<{ n: bigint }>(c, `SELECT COUNT(*) AS n FROM \`${bakTable}\``))[0].n) : -1
    log('S5c rollback, writers stopped', { exit: rbC.code, ms: rbC.ms, result: resultLine(rbC), shape: shC, liveRowsBefore: liveRows, exportRows: exp.stripePaymentException.length, keptTableRows: bakCount, exportAmounts: exp.serviceInvoiceCheckoutAmounts.length })
    expect(rbC.code).toBe(0)
    expect(resultLine(rbC)).toMatch(/ROLLED BACK/)
    expect(shC.col).toBe(false); expect(shC.table).toBe(false); expect(shC.bak.length).toBe(1)
    expect(exp.stripePaymentException.length).toBe(bakCount)               // the export is COMPLETE
    expect(bakCount).toBe(liveRows)                                        // and nothing was lost on the way
    expect(new Set(exp.stripePaymentException.map((r) => r.eventId)).size).toBe(bakCount)
    expect(exp.serviceInvoiceCheckoutAmounts.length).toBe(40)
    expect(bakTable).toBeTruthy()

    /* ---- 6: re-apply after the rollback, writers running (SPE webhooks + ServiceInvoice traffic) ---- */
    const bakSnap = async () => (await q<{ n: bigint; h: string }>(c, `SELECT COUNT(*) AS n, COALESCE(MD5(GROUP_CONCAT(CONCAT_WS('|', id, eventId, attempts) ORDER BY id)),'') AS h FROM \`${bakTable}\``))[0]
    const snap0 = await bakSnap()
    const speR = Array.from({ length: 4 }, (_, i) => startSpeWriter(db, 300 + i, { dupRatio: 0.2 }))
    const siR = Array.from({ length: 4 }, (_, i) => startSiWriter(db, 400 + i))
    await sleep(1200)
    const re = await applyOp(db, bk).done
    await sleep(1500)
    const spesR = await Promise.all(speR.map((w) => w.stop()))
    const sisR = await Promise.all(siR.map((w) => w.stop()))
    const shR = await shape(c, db)
    const snap1 = await bakSnap()
    const ackedR = new Set<string>(); for (const s of spesR) for (const e of s.acked) ackedR.add(e)
    const rowsNew = await q<{ eventId: string }>(c, 'SELECT `eventId` FROM `StripePaymentException`')
    const newSet = new Set(rowsNew.map((r) => r.eventId))
    const errsR = mergeErrs([...spesR, ...sisR])
    log('S6 re-apply under load', { exit: re.code, ms: re.ms, result: resultLine(re), tail: tailOf(re, 4), shape: shR, bakBefore: { n: Number(snap0.n), h: snap0.h.slice(0, 8) }, bakAfter: { n: Number(snap1.n), h: snap1.h.slice(0, 8) }, newTableRows: newSet.size, ackedInNew: ackedR.size, errors: errSummary(errsR) })
    for (const [k, v] of Object.entries(errsR)) log('S6 writer error sample', k, v.sample)
    expect(shR).toMatchObject({ col: true, table: true, unique: true })
    expect(shR.bak).toEqual([bakTable])                                              // the kept table is still there, alone
    expect(Number(snap1.n)).toBe(Number(snap0.n)); expect(snap1.h).toBe(snap0.h)     // untouched
    for (const e of ackedR) expect(newSet.has(e)).toBe(true)                         // no lost committed row in the fresh table
    expect(re.code).toBe(0)                                                          // R106 fix: live traffic during the re-apply = WARN, exit 0
    expect(resultLine(re)).toMatch(/^PASS \(APPLIED/)
    const finalRun = await applyOp(db, bk).done
    expect(finalRun.code).toBe(0)
    expect(resultLine(finalRun)).toMatch(/ALREADY_APPLIED/)

    /* ---- 5d (P2-1): only the checkout-amount column is written while the rollback runs. The order is exception recount -> RENAME (non-destructive)
       -> column recount -> DROP COLUMN last, so the refusal comes AFTER the RENAME: table kept, column NOT dropped, no data deleted; a re-run converges. ---- */
    await c.$executeRawUnsafe("UPDATE `ServiceInvoice` SET `stripeCheckoutAmountCents` = 500 WHERE `id` LIKE 'seed-%'")
    const keptBefore = (await shape(c, db)).bak
    const exportD1 = path.join(dirB, 'rollback-5d-1.json')
    const amtD = Array.from({ length: 3 }, (_, i) => startAmountWriter(db, 10 + i))
    await sleep(1000)
    const rbD1 = await rollbackOp(db, bk, exportD1).done
    await sleep(300)
    const midD = await shape(c, db)
    await Promise.all(amtD.map((w) => w.stop()))
    log('S5d rollback with amount writers active', { exit: rbD1.code, ms: rbD1.ms, result: resultLine(rbD1), shape: midD, tail: tailOf(rbD1, 5) })
    expect(rbD1.code).toBe(15)
    expect(rbD1.out).toMatch(/table already renamed to stripepaymentexception_r99bak_\d{14}|table already renamed to StripePaymentException_r99bak_\d{14}/)
    expect(rbD1.out).toMatch(/column NOT dropped, no data deleted; re-run rollback with a NEW R99_ROLLBACK_EXPORT path to finish/)
    expect(midD.col).toBe(true)                                              // the column (and its values) survived
    expect(midD.table).toBe(false)                                           // the table was renamed (non-destructive)
    expect(midD.bak.length).toBe(keptBefore.length + 1)                      // ... and kept
    const keptRows = Number((await q<{ n: bigint }>(c, `SELECT COUNT(*) AS n FROM \`${midD.bak.find((b) => !keptBefore.includes(b))}\``))[0].n)
    const amountsStill = Number((await q<{ n: bigint }>(c, 'SELECT COUNT(*) AS n FROM `ServiceInvoice` WHERE `stripeCheckoutAmountCents` IS NOT NULL'))[0].n)
    expect(amountsStill).toBe(40)
    // converge: writers are stopped; a NEW export path; only the column is left to export + drop
    const exportD2 = path.join(dirB, 'rollback-5d-2.json')
    const rbD2 = await rollbackOp(db, bk, exportD2).done
    const shD = await shape(c, db)
    const expD2 = JSON.parse(fs.readFileSync(exportD2, 'utf8')) as { stripePaymentException: unknown[]; serviceInvoiceCheckoutAmounts: unknown[] }
    log('S5d converging re-run (new export path)', { exit: rbD2.code, ms: rbD2.ms, result: resultLine(rbD2), shape: shD, exportedAmounts: expD2.serviceInvoiceCheckoutAmounts.length, keptTableRows: keptRows })
    expect(rbD2.code).toBe(0)
    expect(rbD2.out).toMatch(/DDL ISSUED: 1\b/)                              // exactly ONE statement: the DROP COLUMN
    expect(shD.col).toBe(false); expect(shD.table).toBe(false); expect(shD.bak.length).toBe(keptBefore.length + 1)
    expect(expD2.serviceInvoiceCheckoutAmounts.length).toBe(40); expect(expD2.stripePaymentException.length).toBe(0)
    expect(Number((await q<{ n: bigint }>(c, `SELECT COUNT(*) AS n FROM \`${shD.bak.find((b) => !keptBefore.includes(b))}\``))[0].n)).toBe(keptRows) // kept table untouched
  }, T * 2)
})

/* ── extra writer: updates the new column on seeded invoices (increments) ── */
function startAmountWriter(db: string, wid: number) {
  const c = client(db)
  const s = { wid, ok: 0, errors: {} as ErrBook }
  let stop = false
  const loop = (async () => {
    while (!stop) {
      try { const af = await c.$executeRawUnsafe('UPDATE `ServiceInvoice` SET `stripeCheckoutAmountCents` = `stripeCheckoutAmountCents` + 1 WHERE `id` = ?', `seed-${Math.floor(Math.random() * 40)}`); if (af === 1) s.ok++ } catch (e) { const k = classify(e); noteErr(s.errors, 'amount:' + k.key, k.sample) }
      await sleep(2)
    }
  })()
  return { stats: s, stop: async () => { stop = true; await loop; return s } }
}
function mergeErrs(list: { errors: ErrBook }[]) {
  const out: ErrBook = {}
  for (const s of list) for (const [k, v] of Object.entries(s.errors)) { (out[k] ||= { n: 0, sample: v.sample }).n += v.n }
  return out
}
void errCount
