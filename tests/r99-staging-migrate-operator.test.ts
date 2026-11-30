// tests/r99-staging-migrate-operator.test.ts — R105: scripts/server/r99-staging-migrate.js + r99-regen-client.js.
//
// The operator's logic is exercised in-process against a faithful in-memory fake of the information_schema
// reads it performs (the same driver surface the Prisma-based entry point wires). Every refusal must happen
// BEFORE any DDL: the fake records every statement it is asked to execute and each refusal test asserts that
// list is EMPTY. The real-database proof (disposable MariaDB 12.3 on 127.0.0.1:33999) lives in the R105 proof
// report, not here — this file never opens a database connection (child processes below refuse before any).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const op = require('../scripts/server/r99-staging-migrate.js')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const regen = require('../scripts/server/r99-regen-client.js')

const DB = 'grubtest_staging'
const ROOT = path.join(process.cwd())
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8').split(String.fromCharCode(13, 10)).join(String.fromCharCode(10))

type Row = Record<string, unknown>
interface Variant { quote?: boolean; ts?: string; intType?: string; nullDef?: string | null; collation?: string; charset?: string; unsignedInts?: boolean; wrongDef?: boolean; prec?: number }
/** information_schema rows for the expected StripePaymentException shape, as different servers report them. */
function speColumnRows(v: Variant = {}): Row[] {
  return op.SPE_COLUMNS.map((c: Row) => {
    let def: string | null = v.nullDef === undefined ? null : v.nullDef
    if (c.def !== undefined) {
      if (c.type === 'varchar') def = v.wrongDef ? "'closed'" : v.quote === false ? 'open' : "'open'"
      else if (c.type === 'int') def = '1'
      else def = v.ts ?? 'current_timestamp(3)'
    } else if (!c.nullable) def = null
    return {
      COLUMN_NAME: c.name, DATA_TYPE: c.type, IS_NULLABLE: c.nullable ? 'YES' : 'NO', COLUMN_DEFAULT: def,
      COLUMN_TYPE: c.type === 'int' ? (v.intType ?? 'int(11)') + (v.unsignedInts ? ' unsigned' : '') : c.type === 'varchar' ? 'varchar(191)' : 'datetime(3)',
      CHARACTER_MAXIMUM_LENGTH: c.len === undefined ? null : BigInt(c.len as number),
      DATETIME_PRECISION: c.prec === undefined ? null : BigInt(v.prec ?? (c.prec as number)),
      CHARACTER_SET_NAME: c.type === 'varchar' ? (v.charset ?? 'utf8mb4') : null,
      COLLATION_NAME: c.type === 'varchar' ? (v.collation ?? 'utf8mb4_unicode_ci') : null,
    }
  })
}
function speIndexRows(): Row[] {
  const out: Row[] = []
  for (const [name, e] of Object.entries(op.SPE_INDEXES) as [string, { unique: boolean; cols: string[] }][]) {
    e.cols.forEach((c, i) => out.push({ INDEX_NAME: name, NON_UNIQUE: e.unique ? 0 : 1, SEQ_IN_INDEX: i + 1, COLUMN_NAME: c }))
  }
  return out
}
const SI_COL: Row = { COLUMN_NAME: 'stripeCheckoutAmountCents', DATA_TYPE: 'int', COLUMN_TYPE: 'int(11)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null }

interface FakeState {
  liveDb: string
  hasSiTable: boolean
  siCol: Row | null
  speExists: boolean
  speCols: Row[]
  speIdx: Row[]
  speRows: Row[]
  amounts: Row[]
  counts: Record<string, number>
  baks: string[]
  bakCounts?: Record<string, number>
  bakCountOverride?: number
  failOn?: string
  failConnect?: boolean
  failMsg?: string
  lockWait?: number | null
  onAmountsExported?: () => void
  onSpeExported?: () => void
  onRenamed?: (bak: string) => void
}
function fakeDb(init: Partial<FakeState> = {}) {
  const st: FakeState = {
    liveDb: DB, hasSiTable: true, siCol: null, speExists: false, speCols: [], speIdx: [], speRows: [], amounts: [],
    counts: { ServiceInvoice: 3, Order: 5 }, baks: [], ...init,
  }
  const ddl: string[] = []
  const executed: string[] = []
  const queries: string[] = []
  return {
    st, ddl, queries, executed,
    async connect() { if (st.failConnect) throw new Error("Authentication failed against database server at `127.0.0.1`, the provided database credentials for `u` are not valid") },
    async query(sql: string, ...p: unknown[]) {
      queries.push(sql)
      { const m = /^SET SESSION lock_wait_timeout = (\d+)$/.exec(sql); if (m) { st.lockWait = Number(m[1]); return [] } }
      if (/@@SESSION\.lock_wait_timeout/.test(sql)) return [{ v: BigInt(st.lockWait ?? 86400) }]
      if (/SELECT DATABASE\(\)/.test(sql)) return [{ db: st.liveDb, host: 'fakehost', version: '11.4.2-MariaDB', port: 33999 }]
      if (/information_schema\.TABLES/.test(sql) && /TABLE_NAME = \?/.test(sql)) return st.baks.filter((b) => b.toLowerCase() === String(p[1]).toLowerCase()).map((b) => ({ TABLE_NAME: b }))
      if (/information_schema\.TABLES/.test(sql)) {
        return [...(st.hasSiTable ? ['ServiceInvoice'] : []), ...(st.speExists ? ['StripePaymentException'] : [])].map((t) => ({ TABLE_NAME: t }))
      }
      if (/information_schema\.COLUMNS/.test(sql) && p.includes('ServiceInvoice')) return st.siCol ? [st.siCol] : []
      if (/information_schema\.COLUMNS/.test(sql)) return st.speCols
      if (/information_schema\.STATISTICS/.test(sql)) return st.speIdx
      if (/COUNT\(\*\) AS n, COALESCE\(SUM/.test(sql)) {
        return [{ n: BigInt(st.amounts.length), s: BigInt(st.amounts.reduce((a, r) => a + Number(r.stripeCheckoutAmountCents), 0)) }]
      }
      if (/COUNT\(\*\) AS n FROM `StripePaymentException`/.test(sql)) return [{ n: BigInt(st.speRows.length) }]
      if (/COUNT\(\*\) AS n FROM `ServiceInvoice` WHERE/.test(sql)) return [{ n: BigInt(st.amounts.length) }]
      { const m = /^SELECT COUNT\(\*\) AS n FROM `(StripePaymentException_r99bak_\d{14})`$/.exec(sql); if (m) return [{ n: BigInt(st.bakCountOverride ?? st.bakCounts?.[m[1]] ?? 0) }] }
      if (/COUNT\(\*\) AS n FROM `(\w+)`/.test(sql)) return [{ n: BigInt(st.counts[/FROM `(\w+)`/.exec(sql)![1]] ?? 0) }]
      if (/FROM `StripePaymentException` ORDER BY `firstSeenAt`/.test(sql)) { const r = [...st.speRows]; st.onSpeExported?.(); return r }
      if (/SELECT `id`, `stripeCheckoutAmountCents`/.test(sql)) { const r = [...st.amounts]; st.onAmountsExported?.(); return r }
      throw new Error('fake: unexpected query ' + sql)
    },
    async exec(rawSql: string) {
      executed.push(rawSql)
      const sql = rawSql.replace(/ WAIT \d+/, '') // canonical statement (the WAIT clause is asserted on `executed`)
      ddl.push(sql)
      if (st.failOn && sql.includes(st.failOn)) throw new Error(st.failMsg ?? 'simulated DDL failure')
      if (sql === op.SQL_ADD_COLUMN) st.siCol = SI_COL
      else if (sql === op.SQL_CREATE_TABLE) { st.speExists = true; st.speCols = speColumnRows(); st.speIdx = speIndexRows() }
      else if (/^RENAME TABLE `StripePaymentException` TO `(StripePaymentException_r99bak_\d{14})`$/.test(sql)) {
        { const nm = /TO `([^`]+)`/.exec(sql)![1]; (st.bakCounts ||= {})[nm] = st.speRows.length; st.onRenamed?.(nm) }
        st.baks.push(/TO `([^`]+)`/.exec(sql)![1]); st.speExists = false; st.speCols = []; st.speIdx = []; st.speRows = []
      } else if (sql === op.SQL_DROP_COLUMN) { st.siCol = null; st.amounts = [] }
      return 0
    },
  }
}
const appliedState = (): Partial<FakeState> => ({ siCol: SI_COL, speExists: true, speCols: speColumnRows(), speIdx: speIndexRows() })

let tmp: string
const NOW = Date.now()
let seq = 0
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[:T]/g, '-').replace(/\..+/, '')
/** A backup exactly as staging-backup.js writes it. Returns { file, sha }. */
function makeBackup(o: { db?: string; ageMin?: number; label?: string; kind?: string; body?: string; completed?: boolean; withSi?: boolean; host?: string; trailerEarly?: boolean; padKB?: number } = {}) {
  const ms = NOW - (o.ageMin ?? 1) * 60000
  const file = path.join(tmp, `${o.kind ?? 'staging'}-${o.label ?? 'pre-r99'}-n${++seq}-${stampOf(ms)}.sql.gz`) // unique per call: two backups of the same second must never overwrite each other
  const sql = o.body ?? [
    '-- MariaDB dump 10.19  Distrib 12.3.0-MariaDB, for Win64 (AMD64)', '--',
    `-- Host: ${o.host ?? '127.0.0.1'}    Database: ${o.db ?? DB}`, '-- ------------------------------------------------------',
    ...(o.padKB ? ['-- ' + 'p'.repeat(o.padKB * 1024)] : []),
    ...(o.withSi === false ? [] : ['CREATE TABLE `ServiceInvoice` (', '  `id` varchar(191) NOT NULL', ');']),
    'INSERT INTO `ServiceInvoice` VALUES (1);',
    ...(o.trailerEarly ? ['-- Dump completed on 2026-11-30 10:00:00'] : []),
    '-- ' + 'x'.repeat(600),
    ...(o.completed === false || o.trailerEarly ? [] : ['-- Dump completed on 2026-11-30 10:00:00']),
  ].join('\n')
  const gz = zlib.gzipSync(Buffer.from(sql))
  fs.writeFileSync(file, gz)
  fs.utimesSync(file, new Date(ms), new Date(ms))
  return { file, sha: crypto.createHash('sha256').update(gz).digest('hex') }
}

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r99-op-')) })
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

function baseEnv(extra: Record<string, string | undefined> = {}) {
  const b = makeBackup()
  const env: Record<string, string | undefined> = {
    DATABASE_URL: `mysql://root:secretpw@127.0.0.1:33999/${DB}`,
    NEXTAUTH_URL: 'https://app.grubano.com',
    R99_EXPECT_DB: DB, R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha,
  }
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete env[k]; else env[k] = v }
  return env
}
async function run(db: ReturnType<typeof fakeDb>, env: Record<string, string | undefined>, argv: string[] = [], o: Row = {}) {
  const lines: string[] = []
  const r = await op.runOperator({ env, argv, db, now: NOW, appRoot: '/home/u/app.grubano.com', cwd: '/home/u/app.grubano.com', log: (s: string) => lines.push(s), ...o })
  return { ...r, out: lines.join('\n') } as { code: number; result: string; ddl: string[]; out: string }
}
const CONFIRM = { R99_CONFIRM: op.CONFIRM_SENTENCE }
const RB = { R99_ROLLBACK_CONFIRM: op.ROLLBACK_CONFIRM_SENTENCE, R99_APP_STOPPED: 'yes' }
const RENAME = /^RENAME TABLE `StripePaymentException` TO `StripePaymentException_r99bak_\d{14}`$/

describe('SQL pins — operator ≡ docs ≡ prisma schema', () => {
  it('the compiled forward SQL is verbatim the SQL of docs/security/r99-stripe-durable-trace.md §2', () => {
    const doc = read('docs/security/r99-stripe-durable-trace.md')
    const block = /```sql\n(ALTER TABLE `ServiceInvoice` ADD COLUMN IF NOT EXISTS[\s\S]*?)```/.exec(doc)![1]
    const norm = (s: string) => s.replace(/;\s*$/gm, '').replace(/\s+/g, ' ').trim()
    expect(norm(block)).toBe(norm(op.SQL_ADD_COLUMN + '\n' + op.SQL_CREATE_TABLE))
    expect(op.SQL_DROP_COLUMN).toBe('ALTER TABLE `ServiceInvoice` DROP COLUMN `stripeCheckoutAmountCents`')
    expect(doc).toContain(op.SQL_DROP_COLUMN)
  })

  it('the expected shape equals model StripePaymentException (fields, optionality, defaults, unique, 4 indexes)', () => {
    const schema = read('prisma/schema.prisma')
    const body = /model StripePaymentException \{([\s\S]*?)\n\}/.exec(schema)![1]
    const fields = body.split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter((l) => /^[a-zA-Z]+\s+\S+/.test(l) && !l.startsWith('@@'))
    const parsed = fields.map((l) => { const [n, t, ...rest] = l.split(/\s+/); return { n, t, rest: rest.join(' ') } })
    expect(parsed.map((f) => f.n)).toEqual(op.SPE_COLUMNS.map((c: Row) => c.name))
    for (const f of parsed) {
      const c = op.SPE_COLUMNS.find((x: Row) => x.name === f.n)
      expect(f.t.endsWith('?')).toBe(c.nullable)
      const base = f.t.replace('?', '')
      expect(({ String: 'varchar', Int: 'int', DateTime: 'datetime' } as Record<string, string>)[base]).toBe(c.type)
    }
    expect(body).toMatch(/eventId\s+String\s+@unique/)
    expect(body).toMatch(/state\s+String\s+@default\("open"\)/)
    expect(body).toMatch(/attempts\s+Int\s+@default\(1\)/)
    const idx = [...body.matchAll(/@@index\(\[([^\]]+)\]\)/g)].map((m) => m[1].replace(/\s/g, ''))
    expect(idx).toEqual(['state,firstSeenAt', 'sessionId', 'paymentIntentId', 'targetType,targetId'])
    expect(Object.keys(op.SPE_INDEXES).filter((n) => n.endsWith('_idx')).map((n) => op.SPE_INDEXES[n].cols.join(','))).toEqual(idx)
    expect(schema).toMatch(/stripeCheckoutAmountCents Int\?/)
  })

  it('forward SQL is purely additive; the static allow-list is 3 statements + the dated RENAME pattern', () => {
    for (const s of [op.SQL_ADD_COLUMN, op.SQL_CREATE_TABLE]) expect(s).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|RENAME|MODIFY|CHANGE)\b/i)
    expect(op.ALLOWED_DDL.size).toBe(3)
    expect(op.sqlRenameTable('20261130181500')).toMatch(RENAME)
    expect([...op.ALLOWED_DDL].some((s: string) => /DROP TABLE/i.test(s))).toBe(false)
  })

  it('source never contains db push / accept-data-loss / a prod host / DROP TABLE / whole-file gunzipSync, and never prints a raw DSN', () => {
    const code = read('scripts/server/r99-staging-migrate.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(code).not.toMatch(/db push|accept-data-loss/)
    expect(code).not.toMatch(/o2switch|app\.grubano\.com|https?:\/\//)
    expect(code).not.toMatch(/DROP TABLE/)
    expect(code).not.toMatch(/gunzipSync|readFileSync\(env\.R99_BACKUP|readFileSync\(file, *\)/)
  })
})

describe('the allow-list is a real gate (it is attempted, not assumed)', () => {
  it('guardedExec refuses DROP TABLE / DELETE / a non-r99bak RENAME / an unrelated ALTER and never reaches the driver', async () => {
    const db = fakeDb(); const rec: string[] = []
    const x = op.guardedExec(db, rec)
    for (const s of ['DROP TABLE `StripePaymentException`', 'DELETE FROM `ServiceInvoice`', 'RENAME TABLE `StripePaymentException` TO `x`',
      'RENAME TABLE `ServiceInvoice` TO `StripePaymentException_r99bak_20261130181500`', 'ALTER TABLE `Order` DROP COLUMN `id`', op.SQL_ADD_COLUMN + '; DROP TABLE x']) {
      await expect(x(s)).rejects.toThrow(/allow-list/)
    }
    expect(db.ddl).toEqual([]); expect(rec).toEqual([])
    await x(op.SQL_ADD_COLUMN); await x(op.sqlRenameTable('20261130181500'))
    expect(db.ddl).toHaveLength(2)
  })
})

describe('refusals — each exits with its own code and issues ZERO DDL', () => {
  it('PRODUCTION db name (even with a staging expect/URL) → 11', async () => {
    const db = fakeDb({ liveDb: 'deyi0010_grubano' })
    const r = await run(db, baseEnv({ DATABASE_URL: 'mysql://u:p@127.0.0.1:33999/deyi0010_grubano', R99_EXPECT_DB: 'deyi0010_grubano' }))
    expect(r.code).toBe(op.EXIT.PROD)
    expect(r.ddl).toEqual([]); expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
  })
  const dsnTricks: [string, string, string][] = [
    ['URL-encoded name', 'mysql://u:p@127.0.0.1:33999/deyi0010%5Fgrubano', 'deyi0010_grubano'],
    ['UPPERCASE name', 'mysql://u:p@127.0.0.1:33999/DEYI0010_GRUBANO', 'DEYI0010_GRUBANO'],
    ['trailing slash', 'mysql://u:p@127.0.0.1:33999/deyi0010_grubano/', 'deyi0010_grubano/'],
    ['?database= parameter on a staging path', `mysql://u:p@127.0.0.1:33999/${DB}?database=deyi0010_grubano`, DB],
    ['?db= parameter (encoded, upper)', `mysql://u:p@127.0.0.1:33999/${DB}?db=DEYI0010%5FGRUBANO`, DB],
  ]
  for (const [name, dsn, expectDb] of dsnTricks) {
    it(`DSN trick — ${name} → exactly 11, no query, no DDL`, async () => {
      const db = fakeDb()
      const r = await run(db, baseEnv({ DATABASE_URL: dsn, R99_EXPECT_DB: expectDb }))
      expect(r.code).toBe(op.EXIT.PROD); expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
    })
  }
  it('a ?database= parameter naming ANOTHER staging db is an identity error (12), not silently accepted', async () => {
    const db = fakeDb()
    const r = await run(db, baseEnv({ DATABASE_URL: `mysql://u:p@127.0.0.1:33999/${DB}?database=other_staging` }))
    expect(r.code).toBe(op.EXIT.IDENTITY); expect(db.queries).toEqual([])
  })
  it('NEXTAUTH_URL / SITE_URL on grubano.com → 11 (app.grubano.com stays allowed)', async () => {
    for (const k of ['NEXTAUTH_URL', 'SITE_URL']) {
      const db = fakeDb()
      const r = await run(db, baseEnv({ [k]: 'https://grubano.com' }))
      expect(r.code).toBe(op.EXIT.PROD); expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
    }
    const ok = await run(fakeDb(), baseEnv({ SITE_URL: 'https://app.grubano.com' }))
    expect(ok.code).toBe(0)
  })
  it('production URL variants: trailing dot, uppercase, www, no scheme, port, path → 11', async () => {
    for (const u of ['https://grubano.com.', 'https://GRUBANO.COM/', 'https://www.grubano.com/x', 'grubano.com', 'https://grubano.com:443', 'https://grubano.com../']) {
      const db = fakeDb()
      const r = await run(db, baseEnv({ NEXTAUTH_URL: u }))
      expect(r.code, u).toBe(op.EXIT.PROD); expect(db.queries).toEqual([])
    }
    for (const u of ['https://app.grubano.com.', 'https://business.grubano.com', 'http://localhost:3000']) {
      expect(op.productionReason({ dbName: DB, env: { NEXTAUTH_URL: u }, appRoot: '', cwd: '' }), u).toBeNull()
    }
  })
  it('app root or cwd under …/grubano.com → 11', async () => {
    const db = fakeDb()
    const r = await run(db, baseEnv(), [], { appRoot: '/home/u/grubano.com' })
    expect(r.code).toBe(op.EXIT.PROD)
    const r2 = await run(db, baseEnv(), [], { cwd: 'C:\\x\\grubano.com\\scripts' })
    expect(r2.code).toBe(op.EXIT.PROD)
    expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
  })
  it('db name not matching /_staging$/ → 12', async () => {
    const db = fakeDb({ liveDb: 'grub_dev' })
    const r = await run(db, baseEnv({ DATABASE_URL: 'mysql://u:p@127.0.0.1:33999/grub_dev', R99_EXPECT_DB: 'grub_dev' }))
    expect(r.code).toBe(op.EXIT.IDENTITY); expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
  })
  it('missing R99_EXPECT_DB → 10; wrong R99_EXPECT_DB → 12', async () => {
    const a = fakeDb(); const ra = await run(a, baseEnv({ R99_EXPECT_DB: undefined }))
    expect(ra.code).toBe(op.EXIT.CONFIG)
    const b = fakeDb(); const rb = await run(b, baseEnv({ R99_EXPECT_DB: 'other_staging' }))
    expect(rb.code).toBe(op.EXIT.IDENTITY)
    expect(a.ddl).toEqual([]); expect(b.ddl).toEqual([]); expect(a.queries.concat(b.queries)).toEqual([])
  })
  it('live SELECT DATABASE() ≠ DSN name → 12 before any DDL (even with the confirm sentence)', async () => {
    const db = fakeDb({ liveDb: 'someone_else_staging' })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.IDENTITY); expect(db.ddl).toEqual([])
    expect(r.out).toMatch(/DATABASE\(\)=someone_else_staging/)
  })
  it('live SELECT DATABASE() = production name (DSN says staging) → EXACTLY 11', async () => {
    const db = fakeDb({ liveDb: 'deyi0010_grubano' })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(11); expect(db.ddl).toEqual([])
  })
  it('connection / authentication failure at $connect() → exactly 10 (CONFIG), never UNEXPECTED', async () => {
    const db = fakeDb({ failConnect: true })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(10); expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
    expect(r.out).not.toMatch(/secretpw/)
  })
  it('prints host / version / port and never the DSN password', async () => {
    const r = await run(fakeDb(), baseEnv())
    expect(r.out).toMatch(/host=fakehost port=33999 version=11\.4\.2-MariaDB/)
    expect(r.out).not.toMatch(/secretpw/)
  })

  const backupCases: [string, () => Record<string, string | undefined>][] = [
    ['missing file', () => ({ R99_BACKUP_FILE: undefined })],
    ['non-existent file', () => ({ R99_BACKUP_FILE: path.join(tmp, 'staging-x-2026-11-30-10-00-00.sql.gz') })],
    ['missing sha', () => ({ R99_BACKUP_SHA256: undefined })],
    ['wrong sha (corrupt)', () => ({ R99_BACKUP_SHA256: 'a'.repeat(64) })],
    ['stale (> 60 min)', () => { const b = makeBackup({ ageMin: 61 }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['foreign database', () => { const b = makeBackup({ db: 'other_staging' }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['production-named backup', () => { const b = makeBackup({ kind: 'production' }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['no completed trailer', () => { const b = makeBackup({ completed: false }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['trailer present but NOT in the last 256 bytes', () => { const b = makeBackup({ trailerEarly: true }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['no ServiceInvoice table', () => { const b = makeBackup({ withSi: false }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['dump taken from another HOST', () => { const b = makeBackup({ host: 'db2.example.net' }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha } }],
    ['host override that is not exactly the header host', () => { const b = makeBackup({ host: 'db2.example.net' }); return { R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha, R99_BACKUP_HOST_OVERRIDE: 'db2.example' } }],
    ['not gzip', () => { const f = path.join(tmp, `staging-pre-${stampOf(NOW - 60000)}.sql.gz`); fs.writeFileSync(f, 'plain'); return { R99_BACKUP_FILE: f, R99_BACKUP_SHA256: crypto.createHash('sha256').update('plain').digest('hex') } }],
    ['foreign file name', () => { const f = path.join(tmp, 'dump.sql.gz'); fs.writeFileSync(f, 'x'); return { R99_BACKUP_FILE: f, R99_BACKUP_SHA256: 'b'.repeat(64) } }],
  ]
  for (const [name, mut] of backupCases) {
    it(`backup refused — ${name} → 13, zero DDL, even with the confirm sentence`, async () => {
      const db = fakeDb()
      const r = await run(db, baseEnv({ ...CONFIRM, ...mut() }))
      expect(r.code).toBe(op.EXIT.BACKUP)
      expect(r.ddl).toEqual([]); expect(db.ddl).toEqual([])
    })
  }
  it('PARTIAL state (column present, table absent) with NO backup → exactly 13, nothing issued', async () => {
    const db = fakeDb({ siCol: SI_COL })
    const r = await run(db, baseEnv({ ...CONFIRM, R99_BACKUP_FILE: undefined, R99_BACKUP_SHA256: undefined }))
    expect(r.code).toBe(13); expect(db.ddl).toEqual([])
  })

  it('unknown shape: table exists with a missing column → 14, nothing altered', async () => {
    const cols = speColumnRows().filter((c) => c.COLUMN_NAME !== 'attempts')
    const db = fakeDb({ siCol: SI_COL, speExists: true, speCols: cols, speIdx: speIndexRows() })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.SHAPE); expect(db.ddl).toEqual([]); expect(r.out).toMatch(/attempts missing/)
  })
  it('unknown shape: unique eventId missing / extra index / wrong type / wrong nullability → 14', async () => {
    const noUnique = speIndexRows().map((r) => (r.INDEX_NAME === 'StripePaymentException_eventId_key' ? { ...r, NON_UNIQUE: 1 } : r))
    const extraIdx = [...speIndexRows(), { INDEX_NAME: 'rogue', NON_UNIQUE: 1, SEQ_IN_INDEX: 1, COLUMN_NAME: 'reason' }]
    const wrongType = speColumnRows().map((c) => (c.COLUMN_NAME === 'amountTotal' ? { ...c, DATA_TYPE: 'bigint' } : c))
    const wrongNull = speColumnRows().map((c) => (c.COLUMN_NAME === 'eventId' ? { ...c, IS_NULLABLE: 'YES' } : c))
    for (const patch of [{ speIdx: noUnique }, { speIdx: extraIdx }, { speCols: wrongType }, { speCols: wrongNull }]) {
      const db = fakeDb({ ...appliedState(), ...patch })
      const r = await run(db, baseEnv(CONFIRM))
      expect(r.code).toBe(op.EXIT.SHAPE); expect(db.ddl).toEqual([])
    }
  })
  it('unknown shape: the column exists but NOT NULL / with a default / wrong type / unsigned → 14', async () => {
    for (const col of [{ ...SI_COL, IS_NULLABLE: 'NO' }, { ...SI_COL, COLUMN_DEFAULT: '0' }, { ...SI_COL, DATA_TYPE: 'bigint' }, { ...SI_COL, COLUMN_TYPE: 'int(10) unsigned' }]) {
      const db = fakeDb({ siCol: col })
      const r = await run(db, baseEnv(CONFIRM))
      expect(r.code).toBe(op.EXIT.SHAPE); expect(db.ddl).toEqual([])
    }
  })
  it('ServiceInvoice table absent (wrong database / pre-R97) → 14', async () => {
    const db = fakeDb({ hasSiTable: false })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.SHAPE); expect(db.ddl).toEqual([])
  })
})

describe('P2 — shape invariants hold across information_schema variants (table-driven)', () => {
  const variants: [string, Variant, Partial<Row>][] = [
    ['MariaDB 12.x (quoted defaults, int(11), current_timestamp(3))', {}, {}],
    ['MariaDB 11.4 (quoted defaults, NULL string for nullable columns)', { nullDef: 'NULL' }, { COLUMN_DEFAULT: 'NULL' }],
    ['MariaDB 10.x pre-10.2.7 (bare defaults, int(11))', { quote: false }, {}],
    ['MySQL 8 (bare defaults, CURRENT_TIMESTAMP(3), plain int, 0900 collation)', { quote: false, ts: 'CURRENT_TIMESTAMP(3)', intType: 'int', collation: 'utf8mb4_0900_ai_ci' }, { COLUMN_TYPE: 'int' }],
    ['uppercase CURRENT_TIMESTAMP(3) with quoted literals', { ts: 'CURRENT_TIMESTAMP(3)' }, {}],
    ['now(3) spelling of the default', { ts: 'now(3)' }, {}],
  ]
  for (const [name, v, siPatch] of variants) {
    it(`accepted: ${name}`, async () => {
      const si = { ...SI_COL, ...siPatch }
      const cls = op.classify({ si: { table: true, col: si }, spe: { exists: true, cols: speColumnRows(v), idx: speIndexRows() } })
      expect(cls.problems).toEqual([]); expect(cls.si).toBe('ok'); expect(cls.spe).toBe('ok')
      const db = fakeDb({ siCol: si, speExists: true, speCols: speColumnRows(v), speIdx: speIndexRows() })
      const r = await run(db, baseEnv(CONFIRM))
      expect(r.code).toBe(0); expect(r.result).toMatch(/no-op/); expect(db.ddl).toEqual([])
    })
  }
  it('a collation difference is a WARNING only (never blocks, still logged)', async () => {
    const db = fakeDb({ siCol: SI_COL, speExists: true, speCols: speColumnRows({ collation: 'utf8mb4_uca1400_ai_ci' }), speIdx: speIndexRows() })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(r.out).toMatch(/WARNING: .*collation is utf8mb4_uca1400_ai_ci/)
  })
  it('an index named differently but with the right (uniqueness, columns) is accepted with a warning', () => {
    const idx = speIndexRows().map((r) => (r.INDEX_NAME === 'StripePaymentException_eventId_key' ? { ...r, INDEX_NAME: 'eventId' } : r))
    const a = op.speAnalyze({ cols: speColumnRows(), idx })
    expect(a.problems).toEqual([]); expect(a.warnings.join(' ')).toMatch(/named eventId/)
  })
  const rejected: [string, Variant][] = [
    ['unsigned int', { unsignedInts: true }], ['wrong default literal', { wrongDef: true }], ['utf8mb3 charset', { charset: 'utf8mb3' }], ['datetime(0) precision', { prec: 0 }],
  ]
  for (const [name, v] of rejected) {
    it(`rejected (real invariant, not text): ${name}`, () => {
      expect(op.speAnalyze({ cols: speColumnRows(v), idx: speIndexRows() }).problems.length).toBeGreaterThan(0)
    })
  }
  it('rejected: unique index on eventId absent / a unique index on a non-unique column', () => {
    const a = op.speAnalyze({ cols: speColumnRows(), idx: speIndexRows().map((r) => (r.INDEX_NAME === 'StripePaymentException_eventId_key' ? { ...r, NON_UNIQUE: 1 } : r)) })
    expect(a.problems.join(' ')).toMatch(/unique index on \(eventId\) missing/)
    const b = op.speAnalyze({ cols: speColumnRows(), idx: speIndexRows().map((r) => (r.INDEX_NAME === 'StripePaymentException_sessionId_idx' ? { ...r, NON_UNIQUE: 0 } : r)) })
    expect(b.problems.length).toBeGreaterThan(0)
  })
  it('post-verify mismatch prints a precise DIFF and ACTUAL lines (exit 17, never a restore hint)', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); if (sql === op.SQL_CREATE_TABLE) db.st.speCols = speColumnRows({ unsignedInts: true }); return r }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.VERIFY)
    expect(r.out).toMatch(/DIFF: StripePaymentException: amountTotal is int\(11\) unsigned \(must be signed\)/)
    expect(r.out).toMatch(/ACTUAL StripePaymentException\.amountTotal: int\(11\) unsigned/)
    expect(r.out).toMatch(/do NOT restore the backup; re-run in dry-run to inspect/)
  })
})

describe('forward — dry-run default, apply, idempotence, failure convergence', () => {
  it('no confirm ⇒ DRY-RUN, exit 0, nothing written, plan printed', async () => {
    const db = fakeDb()
    const r = await run(db, baseEnv())
    expect(r.code).toBe(0); expect(r.result).toMatch(/DRY-RUN/)
    expect(db.ddl).toEqual([]); expect(r.out).toMatch(/WOULD ISSUE 2 statement/)
  })
  it('a wrong confirm sentence is a dry-run too', async () => {
    const db = fakeDb()
    const r = await run(db, baseEnv({ R99_CONFIRM: 'yes' }))
    expect(r.result).toMatch(/DRY-RUN/); expect(db.ddl).toEqual([])
  })
  it('confirmed apply issues exactly the 2 statements, verifies the shape, preserves the ServiceInvoice count → PASS', async () => {
    const db = fakeDb()
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(r.result).toMatch(/APPLIED/)
    expect(db.ddl).toEqual([op.SQL_ADD_COLUMN, op.SQL_CREATE_TABLE])
    expect(r.out).toMatch(/ServiceInvoice ROW COUNT: UNCHANGED/)
  })
  it('SECOND RUN is a no-op: zero DDL, says so, no backup needed', async () => {
    const db = fakeDb()
    await run(db, baseEnv(CONFIRM))
    const before = db.ddl.length
    const r = await run(db, baseEnv({ ...CONFIRM, R99_BACKUP_FILE: undefined, R99_BACKUP_SHA256: undefined }))
    expect(r.code).toBe(0); expect(r.result).toMatch(/ALREADY_APPLIED_AND_VERIFIED — no-op/)
    expect(db.ddl.length).toBe(before); expect(r.out).toMatch(/DDL ISSUED: 0/)
  })
  it('partial state (column present, table absent) issues ONLY the missing CREATE TABLE', async () => {
    const db = fakeDb({ siCol: SI_COL })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(db.ddl).toEqual([op.SQL_CREATE_TABLE])
  })
  it('DDL failure ⇒ exit 16 (with a no-restore hint), and a re-run converges issuing only what is missing', async () => {
    const db = fakeDb(); db.st.failOn = 'CREATE TABLE'
    const r1 = await run(db, baseEnv(CONFIRM))
    expect(r1.code).toBe(op.EXIT.DDL)
    expect(r1.out).toMatch(/do NOT restore the backup; re-run in dry-run to inspect/); expect(r1.out).not.toMatch(/restore from/)
    expect(db.st.siCol).not.toBeNull(); expect(db.st.speExists).toBe(false)
    db.st.failOn = undefined; db.ddl.length = 0
    const r2 = await run(db, baseEnv(CONFIRM))
    expect(r2.code).toBe(0); expect(db.ddl).toEqual([op.SQL_CREATE_TABLE])
  })
  it('post-verify failure (the table comes back with a different shape) ⇒ exit 17', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); if (sql === op.SQL_CREATE_TABLE) db.st.speIdx = db.st.speIdx.filter((x) => x.INDEX_NAME !== 'StripePaymentException_sessionId_idx'); return r }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.VERIFY)
  })
  it('R106 — a ServiceInvoice count DECREASE ⇒ exit 17 whose message never suggests a restore', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); db.st.counts.ServiceInvoice = 2; return r }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.VERIFY)
    expect(r.out).toMatch(/DECREASED 3→2/)
    expect(r.out).toMatch(/do NOT restore the backup; re-run in dry-run to inspect/)
    expect(r.out).not.toMatch(/restore from/)
  })
  it('R106 — GROWTH of ServiceInvoice during the apply (live app) ⇒ exit 0, PASS (APPLIED, WITH WARNINGS), WARN printed, DATABASE CHANGED stays YES', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); db.st.counts.ServiceInvoice = 9; return r }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(r.result).toBe('PASS (APPLIED, WITH WARNINGS)')
    expect(r.out).toMatch(/WARN: 6 ServiceInvoice row\(s\) written during the apply \(live app; 3→9\)/)
    expect(r.out).toMatch(/ROW COUNT: 3→9/)
    expect(db.ddl).toEqual([op.SQL_ADD_COLUMN, op.SQL_CREATE_TABLE])
  })
  it('R106 — a NON-EMPTY new StripePaymentException is a WARN (writer live ⇒ schema-before-code order violated) once the shape verified', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); if (sql === op.SQL_CREATE_TABLE) db.st.speRows = [{ id: 'x' }, { id: 'y' }]; return r }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(r.result).toBe('PASS (APPLIED, WITH WARNINGS)')
    expect(r.out).toMatch(/WARN: the new StripePaymentException already holds 2 row\(s\): a writer \(the R99 CODE\?\) is live, which contradicts the schema-BEFORE-code order/)
  })
  it('R106 — a non-empty new table does NOT mask a shape failure (still exit 17)', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); if (sql === op.SQL_CREATE_TABLE) { db.st.speRows = [{ id: 'x' }]; db.st.speIdx = db.st.speIdx.filter((x) => x.INDEX_NAME !== 'StripePaymentException_eventId_key') } return r }
    expect((await run(db, baseEnv(CONFIRM))).code).toBe(op.EXIT.VERIFY)
  })
  it('R106 — LOCK WAIT: the session timeout is set (default 30, override 1..600) BEFORE any DDL and re-verified before each statement', async () => {
    const db = fakeDb()
    const seen: (number | null | undefined)[] = []
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { seen.push(db.st.lockWait); return orig(sql) }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(seen).toEqual([30, 30]); expect(r.out).toMatch(/session lock_wait_timeout = 30s/)
    const db2 = fakeDb(); const s2: (number | null | undefined)[] = []
    const o2 = db2.exec.bind(db2); db2.exec = async (sql: string) => { s2.push(db2.st.lockWait); return o2(sql) }
    expect((await run(db2, baseEnv({ ...CONFIRM, R99_LOCK_WAIT_TIMEOUT: '3' }))).code).toBe(0); expect(s2).toEqual([3, 3])
    const db3 = fakeDb(); await run(db3, baseEnv()); expect(db3.st.lockWait).toBeUndefined() // dry-run never touches the session
  })
  it('R106 — a connection that silently lost the session timeout is REFUSED before the DDL (no DDL without the timeout)', async () => {
    const db = fakeDb()
    const q0 = db.query.bind(db)
    db.query = async (sql: string, ...p: unknown[]) => (/@@SESSION\.lock_wait_timeout/.test(sql) ? [{ v: BigInt(86400) }] : q0(sql, ...p))
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.DDL); expect(db.ddl).toEqual([]); expect(r.out).toMatch(/connection changed/)
  })
  it('R106 — bad R99_LOCK_WAIT_TIMEOUT (0, 601, abc, 1.5, -3, 1e2, 30s) ⇒ exit 10, nothing connected or issued', async () => {
    for (const bad of ['0', '601', 'abc', '1.5', '-3', '1e2', '30s']) {
      const db = fakeDb()
      const r = await run(db, baseEnv({ ...CONFIRM, R99_LOCK_WAIT_TIMEOUT: bad }))
      expect(r.code, bad).toBe(op.EXIT.CONFIG); expect(db.ddl).toEqual([]); expect(db.queries).toEqual([])
    }
    for (const ok of ['1', '600', '45']) expect((await run(fakeDb(), baseEnv({ ...CONFIRM, R99_LOCK_WAIT_TIMEOUT: ok }))).code).toBe(0)
  })
  it('R106 — error 1205 on the FIRST statement ⇒ exit 16, 0 applied, says which statement, safe-to-re-run + PROCESSLIST hint; a re-run converges', async () => {
    const db = fakeDb(); db.st.failOn = 'ADD COLUMN'; db.st.failMsg = 'Invalid raw query. Raw query failed. Code: `1205`. Message: `Lock wait timeout exceeded; try restarting transaction`'
    const r = await run(db, baseEnv({ ...CONFIRM, R99_LOCK_WAIT_TIMEOUT: '7' }))
    expect(r.code).toBe(op.EXIT.DDL)
    expect(r.out).toMatch(/LOCK WAIT TIMEOUT after 7s on statement 1\/2 \(ALTER TABLE/)
    expect(r.out).toMatch(/0 statement\(s\) applied/); expect(r.out).toMatch(/safe to re-run once the blocking transaction ends/); expect(r.out).toMatch(/PROCESSLIST/)
    expect(r.out).toMatch(/DATABASE CHANGED: NO/); expect(db.st.siCol).toBeNull(); expect(db.st.speExists).toBe(false)
    db.st.failOn = undefined; db.ddl.length = 0
    const r2 = await run(db, baseEnv(CONFIRM))
    expect(r2.code).toBe(0); expect(db.ddl).toEqual([op.SQL_ADD_COLUMN, op.SQL_CREATE_TABLE])
  })
  it('R106 — error 1205 on the SECOND statement ⇒ exit 16, 1 applied (partial reported)', async () => {
    const db = fakeDb(); db.st.failOn = 'CREATE TABLE'; db.st.failMsg = 'Lock wait timeout exceeded; try restarting transaction'
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.DDL); expect(r.out).toMatch(/statement 2\/2/); expect(r.out).toMatch(/1 statement\(s\) applied/); expect(r.out).toMatch(/DATABASE CHANGED: YES \(partial: 1\/2/)
  })
  it('P2 — a LIVE APP writing other tables (Order count moves) does NOT fail the run', async () => {
    const db = fakeDb()
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { const r = await orig(sql); db.st.counts.Order = 99; db.st.counts.Operator = 7; return r }
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(0); expect(r.result).toMatch(/APPLIED/)
  })
  it('streams the backup: a CREATE TABLE ServiceInvoice found past the 64 KB head is still seen, a 3 MB dump verifies', async () => {
    const b = makeBackup({ padKB: 3 * 1024 })
    const db = fakeDb()
    const r = await run(db, baseEnv({ ...CONFIRM, R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha }))
    expect(r.code).toBe(0); expect(db.ddl).toHaveLength(2)
  })
  it('backup host: localhost ≡ 127.0.0.1 when the DSN is local; the exact override accepts a foreign host', async () => {
    const a = makeBackup({ host: 'localhost' })
    expect((await run(fakeDb(), baseEnv({ R99_BACKUP_FILE: a.file, R99_BACKUP_SHA256: a.sha }))).code).toBe(0)
    const b = makeBackup({ host: 'db2.example.net' })
    const ok = await run(fakeDb(), baseEnv({ R99_BACKUP_FILE: b.file, R99_BACKUP_SHA256: b.sha, R99_BACKUP_HOST_OVERRIDE: 'db2.example.net' }))
    expect(ok.code).toBe(0)
    // a non-local DSN host is NOT equivalent to localhost
    const c = makeBackup({ host: 'localhost' })
    const r = await run(fakeDb(), baseEnv({ DATABASE_URL: `mysql://u:p@db1.example.net:3306/${DB}`, R99_BACKUP_FILE: c.file, R99_BACKUP_SHA256: c.sha }))
    expect(r.code).toBe(op.EXIT.BACKUP)
  })
})

describe('rollback — last resort: attested offline, RENAME not DROP, recount before DROP COLUMN', () => {
  it('dry-run by default; changes nothing and states the offline requirement', async () => {
    const db = fakeDb(appliedState())
    const r = await run(db, baseEnv(), ['--rollback'])
    expect(r.code).toBe(0); expect(r.result).toMatch(/DRY-RUN/); expect(db.ddl).toEqual([])
    expect(r.out).toMatch(/R99_APP_STOPPED=yes/); expect(r.out).toMatch(/RENAME TABLE `StripePaymentException` WAIT 30 TO `StripePaymentException_r99bak_\d{14}`/)
    expect(r.out).not.toMatch(/DROP TABLE/)
  })
  it('P2 — REFUSES (exit 10) a confirmed rollback without R99_APP_STOPPED=yes; "true"/"1"/"YES" do not count', async () => {
    for (const v of [undefined, 'true', '1', 'YES', 'no']) {
      const db = fakeDb(appliedState())
      const r = await run(db, baseEnv({ R99_ROLLBACK_CONFIRM: op.ROLLBACK_CONFIRM_SENTENCE, R99_APP_STOPPED: v }), ['--rollback'])
      expect(r.code, String(v)).toBe(10); expect(db.ddl).toEqual([]); expect(db.st.speExists).toBe(true)
    }
  })
  it('REFUSES (15) with rows and no export path, even confirmed and attested — nothing changed', async () => {
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a', eventId: 'evt_1' }] })
    const r = await run(db, baseEnv(RB), ['--rollback'])
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toEqual([]); expect(db.st.speExists).toBe(true)
  })
  it('REFUSES (15) when only the column holds values and there is no export', async () => {
    const db = fakeDb({ ...appliedState(), amounts: [{ id: 'si1', stripeCheckoutAmountCents: 1200 }] })
    const r = await run(db, baseEnv(RB), ['--rollback'])
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toEqual([])
  })
  it('refuses a stale / foreign backup (13) and an unknown shape (14) in rollback too', async () => {
    const stale = makeBackup({ ageMin: 90 })
    const a = fakeDb(appliedState())
    expect((await run(a, baseEnv({ ...RB, R99_BACKUP_FILE: stale.file, R99_BACKUP_SHA256: stale.sha }), ['--rollback'])).code).toBe(op.EXIT.BACKUP)
    const b = fakeDb({ ...appliedState(), speCols: speColumnRows().slice(1) })
    expect((await run(b, baseEnv(RB), ['--rollback'])).code).toBe(op.EXIT.SHAPE)
    expect(a.ddl).toEqual([]); expect(b.ddl).toEqual([])
  })
  it('P2 — with rows + export: export written + read back FIRST; then RENAME, then DROP COLUMN last (never DROP TABLE); the data is KEPT', async () => {
    const exp = path.join(tmp, 'r99-export.json')
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a', eventId: 'evt_1', amountTotal: 500, firstSeenAt: '2026-11-30 10:00:00.000' }], amounts: [{ id: 'si1', stripeCheckoutAmountCents: 1200 }] })
    const orig = db.exec.bind(db)
    db.exec = async (sql: string) => { expect(fs.existsSync(exp)).toBe(true); return orig(sql) } // export precedes every DDL
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp }), ['--rollback'])
    expect(r.code).toBe(0); expect(r.result).toMatch(/ROLLED BACK/)
    expect(db.ddl).toHaveLength(2); expect(db.ddl[0]).toMatch(RENAME); expect(db.ddl[1]).toBe(op.SQL_DROP_COLUMN) // non-destructive RENAME first, DROP COLUMN LAST
    expect(db.ddl.join('\n')).not.toMatch(/DROP TABLE/)
    expect(db.st.baks).toHaveLength(1); expect(db.st.baks[0]).toMatch(/^StripePaymentException_r99bak_\d{14}$/)
    expect(r.out).toMatch(/TABLE KEPT AS: StripePaymentException_r99bak_\d{14}/)
    const j = JSON.parse(fs.readFileSync(exp, 'utf8'))
    expect(j.stripePaymentException).toHaveLength(1); expect(j.serviceInvoiceCheckoutAmounts[0].stripeCheckoutAmountCents).toBe(1200)
  })
  it('P2-1 — RACE: a writer changes the column after the export ⇒ exit 15 AFTER the non-destructive RENAME: column NOT dropped, no data deleted, honest message', async () => {
    const exp = path.join(tmp, 'r99-export.json')
    const db = fakeDb({ ...appliedState(), amounts: [{ id: 'si1', stripeCheckoutAmountCents: 1200 }] })
    db.st.onAmountsExported = () => { db.st.amounts.push({ id: 'si2', stripeCheckoutAmountCents: 700 }) }
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp }), ['--rollback'])
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toHaveLength(1); expect(db.ddl[0]).toMatch(RENAME)
    expect(db.st.siCol).not.toBeNull(); expect(db.st.amounts).toHaveLength(2) // the column and its values are intact
    expect(db.st.baks).toHaveLength(1)
    expect(r.out).toMatch(/changed since the export/)
    expect(r.out).toMatch(/table already renamed to StripePaymentException_r99bak_\d{14}, column NOT dropped, no data deleted; re-run rollback with a NEW R99_ROLLBACK_EXPORT path to finish/)
    expect(r.out).toMatch(/DATABASE CHANGED: YES \(partial: table renamed to StripePaymentException_r99bak_\d{14}, nothing deleted\)/)
    expect(r.out).not.toMatch(/nothing dropped or renamed/)
  })
  it('R106 — RACE: a writer inserts a StripePaymentException row after the export ⇒ exit 15 BEFORE any DDL (column not dropped, table not renamed)', async () => {
    const exp = path.join(tmp, 'r99-export.json')
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a', eventId: 'evt_1', firstSeenAt: '2026-11-30 10:00:00.000' }] })
    db.st.onSpeExported = () => { db.st.speRows.push({ id: 'b', eventId: 'evt_2' }) }
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp }), ['--rollback'])
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toEqual([]); expect(db.st.speExists).toBe(true); expect(db.st.siCol).not.toBeNull(); expect(db.st.baks).toEqual([])
    expect(r.out).toMatch(/row count changed since the export \(1→2\): a writer is still active — nothing dropped or renamed/)
  })
  it('P2-1 — the re-run CONVERGES after an exit 15 that followed the RENAME: only the column is left; it is re-exported to the NEW path, then dropped last', async () => {
    const exp1 = path.join(tmp, 'r99-export-1.json')
    const exp2 = path.join(tmp, 'r99-export-2.json')
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a', eventId: 'evt_1' }], amounts: [{ id: 's', stripeCheckoutAmountCents: 5 }] })
    let once = true
    db.st.onAmountsExported = () => { if (once) { once = false; db.st.amounts.push({ id: 'late', stripeCheckoutAmountCents: 9 }) } }
    const r1 = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp1 }), ['--rollback'])
    expect(r1.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.st.baks).toHaveLength(1); expect(db.st.siCol).not.toBeNull()
    const bak = db.st.baks[0]
    db.ddl.length = 0
    // the first export path is now taken (never overwritten) ⇒ the SAME path is refused; a NEW path converges
    const same = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp1 }), ['--rollback'])
    expect(same.code).toBe(op.EXIT.ROLLBACK_DATA); expect(same.out).toMatch(/export file already exists/); expect(db.ddl).toEqual([])
    const r2 = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp2 }), ['--rollback'])
    expect(r2.code).toBe(0); expect(r2.result).toMatch(/ROLLED BACK/)
    expect(db.ddl).toEqual([op.SQL_DROP_COLUMN])            // the table is absent and its backup present: ONLY the column is left
    expect(db.st.baks).toEqual([bak]); expect(db.st.siCol).toBeNull()
    const j = JSON.parse(fs.readFileSync(exp2, 'utf8'))
    expect(j.stripePaymentException).toHaveLength(0); expect(j.serviceInvoiceCheckoutAmounts).toHaveLength(2) // the values are evidenced in the new export
    expect((await run(db, baseEnv({ ...RB }), ['--rollback'])).result).toMatch(/NOTHING TO ROLL BACK/)
  })
  it('R106 — rollback DDL runs under the lock-wait timeout (WAIT n in the statement) too; 1205 ⇒ exit 16 with nothing applied', async () => {
    const exp = path.join(tmp, 'r99-export.json')
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a', eventId: 'evt_1' }], amounts: [{ id: 's', stripeCheckoutAmountCents: 5 }] })
    db.st.failOn = 'RENAME TABLE'; db.st.failMsg = 'Code: `1205`. Message: `Lock wait timeout exceeded`'
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp, R99_LOCK_WAIT_TIMEOUT: '4' }), ['--rollback'])
    expect(db.st.lockWait).toBe(4); expect(r.code).toBe(op.EXIT.DDL); expect(r.out).toMatch(/LOCK WAIT TIMEOUT after 4s on statement 1\/2/); expect(db.st.baks).toEqual([])
    expect(db.executed[0]).toMatch(/^RENAME TABLE `StripePaymentException` WAIT 4 TO `StripePaymentException_r99bak_\d{14}`$/)
  })
  it('P2 — RACE (same count, different value) is caught too (sum compared)', async () => {
    const exp = path.join(tmp, 'r99-export.json')
    const db = fakeDb({ ...appliedState(), amounts: [{ id: 'si1', stripeCheckoutAmountCents: 1200 }] })
    db.st.onAmountsExported = () => { db.st.amounts[0] = { id: 'si1', stripeCheckoutAmountCents: 1300 } }
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp }), ['--rollback'])
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toHaveLength(1); expect(db.ddl[0]).toMatch(RENAME); expect(db.st.siCol).not.toBeNull()
  })
  it('P3 — export path must be absolute, outside the app root and outside any public dir → exit 10, nothing exported or changed', async () => {
    const pubDir = path.join(tmp, 'public'); fs.mkdirSync(pubDir)
    const cases: [string, Record<string, unknown>][] = [
      [path.join(pubDir, 'e.json'), {}],
      ['relative/e.json', {}],
      [path.join(tmp, 'inside-root.json'), { appRoot: tmp }],
    ]
    for (const [p, extra] of cases) {
      const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }] })
      const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: p }), ['--rollback'], extra)
      expect(r.code, p).toBe(10); expect(db.ddl).toEqual([]); expect(fs.existsSync(p)).toBe(false)
    }
    expect(op.exportPathProblem(path.join(tmp, 'ok.json'), '/home/u/app.grubano.com')).toBeNull()
  })
  it('export path refusals: existing file, non-.json, missing directory → 15, nothing changed', async () => {
    const existing = path.join(tmp, 'e.json'); fs.writeFileSync(existing, '{}')
    for (const p of [existing, path.join(tmp, 'e.txt'), path.join(tmp, 'nodir', 'e.json')]) {
      const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }] })
      const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: p }), ['--rollback'])
      expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toEqual([])
    }
  })
  it('P3 — an export that cannot be written (EACCES) ⇒ exit 15 with nothing changed (not an UNEXPECTED 18)', async () => {
    const exp = path.join(tmp, 'ro.json')
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }] })
    const noWrite = { ...fs, writeFileSync: () => { throw new Error('EACCES: permission denied') } }
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: exp }), ['--rollback'], { fsImpl: noWrite })
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA); expect(db.ddl).toEqual([]); expect(r.out).toMatch(/could not be written/)
  })
  it('empty objects roll back (RENAME) without export; second rollback is a no-op', async () => {
    const db = fakeDb(appliedState())
    const r1 = await run(db, baseEnv(RB), ['--rollback'])
    expect(r1.code).toBe(0); expect(db.ddl[0]).toMatch(RENAME); expect(db.ddl[1]).toBe(op.SQL_DROP_COLUMN)
    const n = db.ddl.length
    const r2 = await run(db, baseEnv(RB), ['--rollback'])
    expect(r2.result).toMatch(/NOTHING TO ROLL BACK/); expect(db.ddl.length).toBe(n)
  })
  it('P2 — RE-APPLY with a StripePaymentException_r99bak_ table present: a FRESH table is created, the backup table is NOT an unknown shape and stays untouched', async () => {
    const db = fakeDb(appliedState())
    await run(db, baseEnv(RB), ['--rollback'])
    const bak = db.st.baks[0]
    db.queries.length = 0 // only the FORWARD run below must never look at the kept table (the rollback itself counts it once, by design)
    const r3 = await run(db, baseEnv(CONFIRM))
    expect(r3.code).toBe(0); expect(r3.result).toMatch(/APPLIED/)
    expect(db.ddl.slice(-2)).toEqual([op.SQL_ADD_COLUMN, op.SQL_CREATE_TABLE])
    expect(db.st.baks).toEqual([bak]) // untouched
    expect(db.queries.some((q) => /r99bak/i.test(q))).toBe(false) // never introspected as a candidate shape
    // and a second rollback after the re-apply keeps BOTH backups (distinct stamp)
    const r4 = await run(db, baseEnv(RB), ['--rollback'], { now: NOW + 5000 })
    expect(r4.code).toBe(0); expect(db.st.baks).toHaveLength(2); expect(new Set(db.st.baks).size).toBe(2)
  })
  it('production / identity guards apply to rollback exactly as to forward', async () => {
    const db = fakeDb(appliedState())
    const r = await run(db, baseEnv({ ...RB, NEXTAUTH_URL: 'https://grubano.com' }), ['--rollback'])
    expect(r.code).toBe(op.EXIT.PROD)
    const r2 = await run(db, baseEnv({ ...RB, R99_EXPECT_DB: 'zzz_staging' }), ['--rollback'])
    expect(r2.code).toBe(op.EXIT.IDENTITY); expect(db.ddl).toEqual([])
  })
})

// ── real child processes: env loading + production refusal at the entry points (no DB is ever contacted) ──
const cleanEnv = (extra: Record<string, string> = {}) => {
  const e: NodeJS.ProcessEnv = { ...process.env }
  for (const k of ['DATABASE_URL', 'NEXTAUTH_URL', 'SITE_URL', 'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_APP_URL', 'R99_EXPECT_DB', 'R99_APP_ROOT', 'R99_VERIFY_FIELDS', 'R99_EXPECT_SHA']) delete e[k]
  return { ...e, ...extra }
}
const SCRIPT = path.join(process.cwd(), 'scripts', 'server', 'r99-staging-migrate.js')
const REGEN = path.join(process.cwd(), 'scripts', 'server', 'r99-regen-client.js')
const spawn = (script: string, cwd: string, env: NodeJS.ProcessEnv) => {
  const r = spawnSync(process.execPath, [script], { cwd, env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
}

describe('main() env loading — a production tree or a production .env.local is refused before any connection', () => {
  it('cwd …/grubano.com with a production .env.local (prod DB name + prod URL) → exactly 11', () => {
    const cwd = path.join(tmp, 'grubano.com'); fs.mkdirSync(cwd)
    fs.writeFileSync(path.join(cwd, '.env.local'), 'DATABASE_URL="mysql://u:p@127.0.0.1:1/deyi0010_grubano"\nNEXTAUTH_URL=https://grubano.com\n')
    const r = spawn(SCRIPT, cwd, cleanEnv({ R99_EXPECT_DB: DB, R99_APP_ROOT: path.join(tmp, 'app.grubano.com') }))
    expect(r.code).toBe(11); expect(r.out).toMatch(/PRODUCTION/)
  })
  it('cwd …/grubano.com with a STAGING-looking .env.local → still exactly 11 (the tree itself is production)', () => {
    const cwd = path.join(tmp, 'grubano.com'); fs.mkdirSync(cwd)
    fs.writeFileSync(path.join(cwd, '.env.local'), `DATABASE_URL=mysql://u:p@127.0.0.1:1/${DB}\nNEXTAUTH_URL=https://app.grubano.com\n`)
    const r = spawn(SCRIPT, cwd, cleanEnv({ R99_EXPECT_DB: DB, R99_APP_ROOT: path.join(tmp, 'app.grubano.com') }))
    expect(r.code).toBe(11)
  })
  it('a staging cwd but a production NEXTAUTH_URL in the loaded .env.local → exactly 11', () => {
    const cwd = path.join(tmp, 'app.grubano.com'); fs.mkdirSync(cwd)
    fs.writeFileSync(path.join(cwd, '.env.local'), `DATABASE_URL=mysql://u:p@127.0.0.1:1/${DB}\nNEXTAUTH_URL=https://grubano.com.\n`)
    const r = spawn(SCRIPT, cwd, cleanEnv({ R99_EXPECT_DB: DB, R99_APP_ROOT: cwd }))
    expect(r.code).toBe(11)
  })
})

describe('r99-regen-client — production refusal (11) and restart.txt confinement', () => {
  const stagingRoot = () => { const d = path.join(tmp, 'app.grubano.com'); fs.mkdirSync(d, { recursive: true }); return d }
  it('APP_ROOT under …/grubano.com → exactly 11, before any generate', () => {
    const root = path.join(tmp, 'grubano.com'); fs.mkdirSync(root)
    const r = spawn(REGEN, tmp, cleanEnv({ R99_APP_ROOT: root }))
    expect(r.code).toBe(11); expect(r.out).not.toMatch(/Generated Prisma Client/)
  })
  it('cwd under …/grubano.com → exactly 11', () => {
    const cwd = path.join(tmp, 'grubano.com'); fs.mkdirSync(cwd)
    const r = spawn(REGEN, cwd, cleanEnv({ R99_APP_ROOT: stagingRoot() }))
    expect(r.code).toBe(11)
  })
  const envCases: [string, string][] = [
    ['NEXTAUTH_URL', 'NEXTAUTH_URL=https://grubano.com'],
    ['SITE_URL', 'SITE_URL=https://www.grubano.com/'],
    ['DATABASE_URL db name', 'DATABASE_URL=mysql://u:p@127.0.0.1:1/deyi0010_grubano'],
    ['DATABASE_URL ?database=', 'DATABASE_URL=mysql://u:p@127.0.0.1:1/x_staging?database=deyi0010_grubano'],
  ]
  for (const [name, line] of envCases) {
    it(`the .env.local it loads points to production (${name}) → exactly 11`, () => {
      const root = stagingRoot()
      fs.writeFileSync(path.join(root, '.env.local'), line + '\n')
      const r = spawn(REGEN, root, cleanEnv({ R99_APP_ROOT: root }))
      expect(r.code).toBe(11)
    })
  }
  it('process env pointing to production (NEXTAUTH_URL) → exactly 11', () => {
    const r = spawn(REGEN, stagingRoot(), cleanEnv({ R99_APP_ROOT: stagingRoot(), NEXTAUTH_URL: 'https://grubano.com' }))
    expect(r.code).toBe(11)
  })
  it('CONTROL: a clean staging root passes the production check (it then stops at the missing schema, exit 1 — not 11)', () => {
    const r = spawn(REGEN, stagingRoot(), cleanEnv({ R99_APP_ROOT: stagingRoot() }))
    expect(r.code).toBe(1); expect(r.out).toMatch(/schema\.prisma not found/)
  })
  it('restart.txt is only ever targeted inside an app.grubano.com tree', () => {
    expect(regen.restartTarget('/home/u/app.grubano.com')).toBe(path.join(path.resolve('/home/u/app.grubano.com'), 'tmp', 'restart.txt'))
    expect(regen.restartTarget('/home/u/grubano.com')).toBeNull()
    expect(regen.restartTarget('C:\\Users\\x\\grubano-r102')).toBeNull()
    expect(regen.restartTarget('/home/u/app.grubano.com/../grubano.com')).toBeNull()
  })
  it('P3 — R99_VERIFY_FIELDS can only APPEND to the required list; a bare field defaults to ServiceInvoice, never Claim', () => {
    const extra = regen.parseVerifyFields('foo,StripePaymentException.reason')
    expect(extra).toEqual([{ model: 'ServiceInvoice', field: 'foo' }, { model: 'StripePaymentException', field: 'reason' }])
    const all = regen.verifyList('Order.nothing')
    for (const req of regen.REQUIRED) expect(all).toContainEqual(req)
    expect(all).toContainEqual({ model: 'Order', field: 'nothing' })
    expect(JSON.stringify(regen.verifyList(''))).not.toMatch(/Claim/)
    expect(regen.verifyList('')).toEqual(regen.REQUIRED)
  })
})

describe('r99-regen-client (fields)', () => {
  it('verifies the R99 fields on their own models and is not the D′ operator', () => {
    expect(regen.REQUIRED).toContainEqual({ model: 'ServiceInvoice', field: 'stripeCheckoutAmountCents' })
    expect(regen.REQUIRED.some((r: Row) => r.model === 'StripePaymentException' && r.field === 'eventId')).toBe(true)
    expect(regen.REQUIRED.some((r: Row) => r.model === 'Claim')).toBe(false)
  })
})

describe('runbook (docs) — rollback, npx fallback', () => {
  it('documents the RENAME rollback, the offline attestation, and the npx fallback caveat; never a DROP TABLE instruction', () => {
    const doc = read('docs/security/r99-stripe-durable-trace.md')
    expect(doc).toMatch(/R99_APP_STOPPED=yes/)
    expect(doc).toMatch(/RENAME TABLE `StripePaymentException` TO `StripePaymentException_r99bak_/)
    expect(doc).toMatch(/npx prisma@5\.22\.0/)
    expect(doc).toMatch(/réseau|network/i)
    expect(doc).not.toMatch(/^DROP TABLE `StripePaymentException`;/m)
  })
})

describe('R106 review — WAIT n in the statement, allow-list, lock-timeout detection, pinned URL', () => {
  it('P3-1 — apply sends ALTER … WAIT n ADD COLUMN (n = the validated value) and CREATE TABLE unchanged; canonical SQL (docs) is untouched', async () => {
    const db = fakeDb()
    const r = await run(db, baseEnv({ ...CONFIRM, R99_LOCK_WAIT_TIMEOUT: '12' }))
    expect(r.code).toBe(0)
    expect(db.executed).toEqual(['ALTER TABLE `ServiceInvoice` WAIT 12 ADD COLUMN IF NOT EXISTS `stripeCheckoutAmountCents` INTEGER NULL', op.SQL_CREATE_TABLE])
    expect(db.ddl).toEqual([op.SQL_ADD_COLUMN, op.SQL_CREATE_TABLE])
    const rb = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }], amounts: [{ id: 's', stripeCheckoutAmountCents: 1 }] })
    const r2 = await run(rb, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e.json') }), ['--rollback'])
    expect(r2.code).toBe(0)
    expect(rb.executed.map((x: string) => x.replace(/\d{14}/, 'STAMP'))).toEqual(['RENAME TABLE `StripePaymentException` WAIT 30 TO `StripePaymentException_r99bak_STAMP`', 'ALTER TABLE `ServiceInvoice` WAIT 30 DROP COLUMN `stripeCheckoutAmountCents`'])
  })
  it('P3-1 — the allow-list accepts exactly the WAIT forms (n 1..600) and nothing looser', () => {
    for (const n of [1, 30, 600]) for (const s of [op.SQL_ADD_COLUMN, op.SQL_DROP_COLUMN, op.sqlRenameTable('20261130181500')]) expect(op.isAllowedDdl(op.withWait(s, n))).toBe(true)
    const bad = [
      'ALTER TABLE `ServiceInvoice` WAIT 0 ADD COLUMN IF NOT EXISTS `stripeCheckoutAmountCents` INTEGER NULL',
      'ALTER TABLE `ServiceInvoice` WAIT 601 DROP COLUMN `stripeCheckoutAmountCents`',
      'ALTER TABLE `ServiceInvoice` WAIT -1 DROP COLUMN `stripeCheckoutAmountCents`',
      'ALTER TABLE `ServiceInvoice` WAIT 5 DROP COLUMN `id`',
      'ALTER TABLE `Order` WAIT 5 DROP COLUMN `stripeCheckoutAmountCents`',
      'ALTER TABLE `ServiceInvoice` WAIT 5 DROP COLUMN `stripeCheckoutAmountCents`; DROP TABLE x',
      'RENAME TABLE `StripePaymentException` WAIT 5 TO `x`',
      'RENAME TABLE `ServiceInvoice` WAIT 5 TO `StripePaymentException_r99bak_20261130181500`',
      'DROP TABLE `StripePaymentException` WAIT 5',
    ]
    for (const s of bad) expect(op.isAllowedDdl(s), s).toBe(false)
    expect(() => op.withWait(op.SQL_ADD_COLUMN, 0)).toThrow(); expect(() => op.withWait(op.SQL_ADD_COLUMN, 601)).toThrow(); expect(() => op.withWait(op.SQL_ADD_COLUMN, 1.5)).toThrow()
    expect(op.withWait(op.SQL_CREATE_TABLE, 30)).toBe(op.SQL_CREATE_TABLE)
  })
  it('P3-5 — a lock timeout is recognised by the driver code field / the server text, never by a stray 1205 in other text', async () => {
    const mk = (msg: string, meta?: unknown) => { const db = fakeDb(); db.st.failOn = 'ADD COLUMN'; db.st.failMsg = msg; return { db, meta } }
    const out = async (msg: string) => { const { db } = mk(msg); return run(db, baseEnv(CONFIRM)) }
    expect((await out('Raw query failed. Code: `1205`. Message: `Lock wait timeout exceeded; try restarting transaction`')).out).toMatch(/LOCK WAIT TIMEOUT/)
    expect((await out('Lock wait timeout exceeded; try restarting transaction')).out).toMatch(/LOCK WAIT TIMEOUT/)
    for (const notLock of ['Raw query failed. Code: `1062`. Message: `Duplicate entry 1205 for key x`', 'Data too long for column at row 1205', 'syntax error near 1205']) {
      const r = await out(notLock)
      expect(r.code, notLock).toBe(op.EXIT.DDL); expect(r.out, notLock).not.toMatch(/LOCK WAIT TIMEOUT/)
    }
  })
  it('P3-3 — a non-NULL new column right after ADD COLUMN: honest message (writer filled it, schema must precede code), no "backfill"', async () => {
    const db = fakeDb({ amounts: [{ id: 'x', stripeCheckoutAmountCents: 7 }] })
    const r = await run(db, baseEnv(CONFIRM))
    expect(r.code).toBe(op.EXIT.VERIFY)
    expect(r.out).toMatch(/a writer filled the new column — R99 code live before the schema\? The schema must precede the code/)
    expect(r.out).not.toMatch(/backfill/)
  })
  it('P3-6 — pinnedUrl keeps everything but connection_limit (existing limit replaced, query kept, encoded password + path preserved)', () => {
    expect(op.pinnedUrl('mysql://u:p@h:3307/db_staging')).toBe('mysql://u:p@h:3307/db_staging?connection_limit=1')
    expect(op.pinnedUrl('mysql://u:p@h:3307/db_staging?connection_limit=9')).toBe('mysql://u:p@h:3307/db_staging?connection_limit=1')
    const q = new URL(op.pinnedUrl('mysql://u:p@h:3307/db_staging?sslaccept=accept_invalid_certs&connection_limit=20&pool_timeout=7'))
    expect(q.searchParams.get('connection_limit')).toBe('1'); expect(q.searchParams.getAll('connection_limit')).toHaveLength(1)
    expect(q.searchParams.get('sslaccept')).toBe('accept_invalid_certs'); expect(q.searchParams.get('pool_timeout')).toBe('7')
    const enc = op.pinnedUrl('mysql://us%40er:p%40ss%20w%2Fd%25@h:3307/db%5Fstaging?connection_limit=3')
    expect(enc).toContain('us%40er:p%40ss%20w%2Fd%25@h:3307/db%5Fstaging')
    const u = new URL(enc); expect(decodeURIComponent(u.password)).toBe('p@ss w/d%'); expect(decodeURIComponent(u.username)).toBe('us@er'); expect(u.searchParams.get('connection_limit')).toBe('1')
    // a literal space in the password is encoded by the URL parser (still the same credential once decoded)
    expect(decodeURIComponent(new URL(op.pinnedUrl('mysql://u:a b@h:1/db_staging')).password)).toBe('a b')
  })
  it('P3-6 — the password (plain, encoded, decoded) never appears in any operator output, on success or refusal', async () => {
    const dsn = 'mysql://root:se%20cr%40t-PW9@127.0.0.1:33999/' + DB
    for (const extra of [CONFIRM, {}, { R99_EXPECT_DB: 'wrong_staging' }, { R99_LOCK_WAIT_TIMEOUT: 'x' }]) {
      const r = await run(fakeDb(), { ...baseEnv(extra), DATABASE_URL: dsn })
      for (const leak of ['se cr@t-PW9', 'se%20cr%40t-PW9', 'cr@t-PW9']) expect(r.out).not.toContain(leak)
    }
    const f = fakeDb(); f.st.failOn = 'ADD COLUMN'
    expect((await run(f, { ...baseEnv(CONFIRM), DATABASE_URL: dsn })).out).not.toContain('PW9')
  })
})

describe('R106 review (round 3) — dry-run text, re-run requirements, kept-table count', () => {
  it('P3-b — the rollback dry-run prints the statements EXACTLY as they will be sent (WAIT n) and the true order', async () => {
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }], amounts: [{ id: 's', stripeCheckoutAmountCents: 1 }] })
    const r = await run(db, baseEnv({ R99_ROLLBACK_EXPORT: path.join(tmp, 'e.json'), R99_LOCK_WAIT_TIMEOUT: '17' }), ['--rollback'])
    expect(r.code).toBe(0); expect(db.ddl).toEqual([])
    expect(r.out).toMatch(/under WAIT 17s \(order: recount rows → RENAME → recount column → DROP COLUMN\)/)
    const lines = r.out.split('\n')
    const iR = lines.findIndex((l: string) => /^\s+RENAME TABLE `StripePaymentException` WAIT 17 TO `StripePaymentException_r99bak_\d{14}`$/.test(l))
    const iD = lines.findIndex((l: string) => /^\s+ALTER TABLE `ServiceInvoice` WAIT 17 DROP COLUMN `stripeCheckoutAmountCents`$/.test(l))
    expect(iR).toBeGreaterThan(-1); expect(iD).toBeGreaterThan(iR)
    expect(r.out).not.toMatch(/re-count the column values, then/)
  })
  it('P3-b — the forward dry-run prints the WAIT form too', async () => {
    const r = await run(fakeDb(), baseEnv({ R99_LOCK_WAIT_TIMEOUT: '9' }))
    expect(r.out).toMatch(/ALTER TABLE `ServiceInvoice` WAIT 9 ADD COLUMN IF NOT EXISTS/)
  })
  it('P3-c — a DDL failing AFTER the RENAME (DROP COLUMN lock timeout) exit 16 states the re-run requirements; a failure BEFORE any DDL does not', async () => {
    const mk = () => fakeDb({ ...appliedState(), speRows: [{ id: 'a', eventId: 'e1' }], amounts: [{ id: 's', stripeCheckoutAmountCents: 5 }] })
    const db = mk(); db.st.failOn = 'DROP COLUMN'; db.st.failMsg = 'Code: `1205`. Message: `Lock wait timeout exceeded`'
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e1.json') }), ['--rollback'])
    expect(r.code).toBe(op.EXIT.DDL); expect(r.out).toMatch(/LOCK WAIT TIMEOUT after 30s on statement 2\/2/); expect(db.st.baks).toHaveLength(1)
    expect(r.out).toMatch(/RE-RUN REQUIREMENTS: a NEW R99_ROLLBACK_EXPORT path \(an existing export is never overwritten\) and a fresh staging-backup\.js backup if more than 60 minutes have passed/)
    const g = mk(); g.st.failOn = 'DROP COLUMN'; g.st.failMsg = 'some other DDL error'
    const r2 = await run(g, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e2.json') }), ['--rollback'])
    expect(r2.code).toBe(op.EXIT.DDL); expect(r2.out).toMatch(/RE-RUN REQUIREMENTS/)
    const h = mk(); h.st.failOn = 'RENAME TABLE'; h.st.failMsg = 'Code: `1205`. Message: `Lock wait timeout exceeded`'
    const r3 = await run(h, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e3.json') }), ['--rollback'])
    expect(r3.code).toBe(op.EXIT.DDL); expect(r3.out).not.toMatch(/RE-RUN REQUIREMENTS/) // nothing applied: the same inputs can simply be re-run
  })
  it('P3-c — the exit-15-after-RENAME message carries the same 60-minute backup note', async () => {
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }], amounts: [{ id: 's', stripeCheckoutAmountCents: 5 }] })
    db.st.onAmountsExported = () => { db.st.amounts.push({ id: 'late', stripeCheckoutAmountCents: 1 }) }
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e.json') }), ['--rollback'])
    expect(r.code).toBe(op.EXIT.ROLLBACK_DATA)
    expect(r.out).toMatch(/NEW R99_ROLLBACK_EXPORT path to finish .*take a fresh staging-backup\.js backup first if more than 60 minutes have passed/)
  })
  it('P3-d — rows written between the recount and the RENAME: WARN names the kept table, exit code unchanged (0)', async () => {
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }, { id: 'b' }] })
    db.st.onRenamed = () => { /* simulate: the kept table already holds 3 rows at RENAME time */ db.st.bakCountOverride = 3 }
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e.json') }), ['--rollback'])
    expect(r.code).toBe(0); expect(r.result).toBe('PASS (ROLLED BACK)')
    expect(r.out).toMatch(/WARN: StripePaymentException_r99bak_\d{14} holds 3 rows, export holds 2 \(rows written between recount and RENAME are in StripePaymentException_r99bak_\d{14}, not in the export\)/)
  })
  it('P3-d — no WARN when the kept table holds exactly the exported rows', async () => {
    const db = fakeDb({ ...appliedState(), speRows: [{ id: 'a' }, { id: 'b' }] })
    const r = await run(db, baseEnv({ ...RB, R99_ROLLBACK_EXPORT: path.join(tmp, 'e.json') }), ['--rollback'])
    expect(r.code).toBe(0); expect(r.out).not.toMatch(/WARN:/)
  })
})
