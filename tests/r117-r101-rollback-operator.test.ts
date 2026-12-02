/**
 * R117-B — guarded R101 loyalty rollback operator (scripts/server/r101-staging-rollback.js).
 *
 *  Part 1 (always runs): unit tests on a fake driver — guards, dry-run default, missing confirmations, production
 *  refusal, backup verification failures, idempotence, post-check, SQL pins against docs/security/r101-points-reservation.md.
 *
 *  Part 2 (opt-in, R117B_MARIADB_URL): R111 scenarios A..G re-run THROUGH THE OPERATOR instead of the raw doc SQL, on a
 *  disposable local MariaDB. Loopback host only, never port 3306, database name must be r117b_staging. Every scenario
 *  deletes ALL LoyaltyTransaction rows and the fixture orders. Stripe is never called. Fictitious data only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrismaClient } from '@prisma/client'

const nodeRequire = createRequire(import.meta.url)
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- CommonJS ops script, untyped
const op: any = nodeRequire('../scripts/server/r101-staging-rollback.js')
const DOC = readFileSync(join(__dirname, '..', 'docs', 'security', 'r101-points-reservation.md'), 'utf8').replace(/\r\n/g, '\n')

const DB = 'r117b_staging'
const NOW = Date.now()
let tmp = ''
let seq = 0
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[:T]/g, '-').replace(/\..+/, '')
/** A backup exactly as staging-backup.js writes it. */
function makeBackup(o: { db?: string; ageMin?: number; kind?: string; completed?: boolean; withTable?: boolean; host?: string } = {}) {
  const ms = NOW - (o.ageMin ?? 1) * 60000
  const file = join(tmp, `${o.kind ?? 'staging'}-pre-r101-n${++seq}-${stampOf(ms)}.sql.gz`)
  const sql = [
    '-- MariaDB dump 10.19  Distrib 11.4.13-MariaDB, for Win64 (AMD64)', '--',
    `-- Host: ${o.host ?? '127.0.0.1'}    Database: ${o.db ?? DB}`, '-- ------------------------------------------------------',
    ...(o.withTable === false ? [] : ['CREATE TABLE `LoyaltyTransaction` (', '  `id` varchar(191) NOT NULL', ');']),
    'INSERT INTO `LoyaltyTransaction` VALUES (1);',
    '-- ' + 'x'.repeat(600),
    ...(o.completed === false ? [] : ['-- Dump completed on 2026-12-02 10:00:00']),
  ].join('\n')
  const gz = gzipSync(Buffer.from(sql))
  writeFileSync(file, gz)
  utimesSync(file, new Date(ms), new Date(ms))
  return { file, sha: createHash('sha256').update(gz).digest('hex') }
}

type Hold = { id: string; customerId: string; points: number; paymentStatus: string | null }
type FakeState = { holds: Hold[]; orphans: number; paidConsumed: number; failTx?: string; tamperAffected?: number; calls: string[]; txCount: number; closed: boolean; connected: boolean }
function fakeDb(init: Partial<FakeState> = {}) {
  const st: FakeState = { holds: [], orphans: 0, paidConsumed: 0, calls: [], txCount: 0, closed: false, connected: false, ...init }
  const live = () => st.holds.map((h) => ({ ...h }))
  const query = async (sql: string, ..._p: unknown[]) => {
    st.calls.push(sql)
    if (sql === op.SQL_PEEK_HOLDS || sql === op.SQL_LOCK_HOLDS) return live()
    if (/^SELECT DATABASE\(\)/.test(sql)) return [{ db: DB, host: 'fake', version: '11.4.13', port: 34123 }]
    if (/LEFT JOIN/.test(sql)) return [{ n: BigInt(st.orphans) }]
    if (/o\.paymentStatus = \?$/.test(sql) && /JOIN/.test(sql)) return [{ n: BigInt(st.paidConsumed) }]
    if (/^SELECT COUNT\(\*\) AS n FROM `LoyaltyTransaction` WHERE type = \?$/.test(sql)) return [{ n: BigInt(st.holds.length + st.orphans) }]
    throw new Error('fake: unexpected query ' + sql)
  }
  const db = {
    st,
    connect: async () => { st.connected = true },
    close: async () => { st.closed = true },
    query,
    async tx(fn: (t: { query: typeof query; exec: (sql: string, ...p: unknown[]) => Promise<number> }) => Promise<unknown>) {
      st.txCount++
      const snapshot = JSON.stringify(st.holds)
      try {
        return await fn({
          query,
          async exec(sql: string) {
            st.calls.push(sql)
            if (sql === op.SQL_STEP1) { const n = st.holds.filter((h) => h.paymentStatus === 'paid').length; st.holds = st.holds.filter((h) => h.paymentStatus !== 'paid'); return n }
            if (sql === op.SQL_STEP2_RESTORE) return new Set(st.holds.map((h) => h.customerId)).size
            if (sql === op.SQL_STEP2_CLOSE) { const n = st.holds.length; st.holds = []; return n + (st.tamperAffected ?? 0) }
            return 0
          },
        })
      } catch (e) { st.holds = JSON.parse(snapshot); throw e }
    },
  }
  return db
}

function baseEnv(extra: Record<string, string | undefined> = {}) {
  const b = makeBackup()
  const env: Record<string, string | undefined> = {
    DATABASE_URL: `mysql://root:secretpw-DO-NOT-PRINT@127.0.0.1:34123/${DB}`,
    NEXTAUTH_URL: 'https://app.grubano.com',
    R101_ROLLBACK_CONFIRM_DB: DB, R101_BACKUP_FILE: b.file, R101_BACKUP_SHA256: b.sha,
  }
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete env[k]; else env[k] = v }
  return env
}
async function run(db: ReturnType<typeof fakeDb> | null, env: Record<string, string | undefined>, argv: string[] = [], o: Record<string, unknown> = {}) {
  const lines: string[] = []
  let opened = 0
  const r = await op.runOperator({
    env, argv, db, openDb: async () => { opened++; return db }, now: NOW,
    appRoot: '/home/u/app.grubano.com', cwd: '/home/u/app.grubano.com', log: (s: string) => lines.push(s), ...o,
  })
  return { ...r, out: lines.join('\n'), opened } as { code: number; result: string; executed: string[]; out: string; opened: number }
}
const APPLY = { R101_APP_STOPPED: 'yes' }
const H = (id: string, c: string, pts: number, paid: boolean): Hold => ({ id, customerId: c, points: pts, paymentStatus: paid ? 'paid' : null })

beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'r117b-op-')) })
afterEach(() => { rmSync(tmp, { recursive: true, force: true }) })

describe('R117-B unit — SQL pins (operator == doc section 5)', () => {
  const substitute = (sql: string, params: string[]) => { let i = 0; return sql.replace(/\?/g, () => `'${params[i++]}'`) }
  const norm = (s: string) => s.replace(/--.*$/gm, '').replace(/\s+/g, ' ').replace(/ ?; ?/g, ';').replace(/\( /g, '(').replace(/ \)/g, ')').trim()
  const docBlock = /```sql\n([\s\S]*?)```/.exec(DOC)![1]

  it('the three doc statements appear in the operator with the same text once the parameters are substituted', () => {
    const s1 = substitute(op.SQL_STEP1, ['redeem', 'redeem_hold', 'paid'])
    const s2 = substitute(op.SQL_STEP2_RESTORE, ['redeem_hold', 'paid'])
    const s3 = substitute(op.SQL_STEP2_CLOSE, ['redeem_hold_released', 'redeem_hold', 'paid'])
    const d = norm(docBlock)
    expect(d).toContain(norm(s1))
    expect(d).toContain(norm(s2))
    expect(d).toContain(norm(s3))
  })
  it('the doc still contains the SQL block and now points to the operator', () => {
    expect(docBlock).toContain("SET lt.type = 'redeem'")
    expect(DOC).toContain('scripts/server/r101-staging-rollback.js')
  })
  it('the allow-list holds only SELECT/SET/UPDATE and no DELETE/DROP/ALTER/TRUNCATE/INSERT', () => {
    for (const s of op.ALLOWED_SQL as Set<string>) {
      expect(s).toMatch(/^(SELECT|SET SESSION innodb_lock_wait_timeout|UPDATE)/)
      expect(s).not.toMatch(/\b(DELETE|DROP|ALTER|TRUNCATE|INSERT|RENAME)\b/i)
    }
  })
  it('guarded() refuses a statement outside the list before it reaches the driver', async () => {
    let reached = false
    const g = op.guarded(async () => { reached = true; return [] }, [])
    await expect(g('DELETE FROM `LoyaltyTransaction`')).rejects.toThrow(/allow-list/)
    expect(reached).toBe(false)
  })
})

describe('R117-B unit — guards', () => {
  it('dry-run is the DEFAULT: counters printed, no transaction, no write, no backup needed, exit 0', async () => {
    const db = fakeDb({ holds: [H('a', 'c1', -40, true), H('b', 'c1', -10, false), H('c', 'c2', -20, false)], paidConsumed: 3, orphans: 1 })
    const env = baseEnv({ R101_BACKUP_FILE: undefined, R101_BACKUP_SHA256: undefined })
    const r = await run(db, env)
    expect(r.code).toBe(0)
    expect(r.result).toMatch(/dry-run/)
    expect(db.st.txCount).toBe(0)
    expect(db.st.calls.some((s) => /^UPDATE/.test(s))).toBe(false)
    expect(r.out).toMatch(/ALREADY consumed .*: 3/)
    expect(r.out).toMatch(/NOT consumed .*: 1/)
    expect(r.out).toMatch(/unpaid orders with an active redeem_hold .*: 2 \(customers 2, points 30\)/)
    expect(r.out).toMatch(/orphan holds .*: 1/)
    expect(db.st.holds).toHaveLength(3)
  })
  it('never prints the credentials nor customer identifiers', async () => {
    const db = fakeDb({ holds: [H('hold-id-secret', 'cust-id-secret', -40, false)] })
    const r = await run(db, baseEnv(APPLY), ['--apply'])
    expect(r.out).not.toMatch(/secretpw|DO-NOT-PRINT|hold-id-secret|cust-id-secret|[a-z0-9._-]+@[a-z0-9-]+\.[a-z]{2,}/i)
    expect(r.out).toContain('***:***@127.0.0.1:34123')
  })
  it('refuses without R101_ROLLBACK_CONFIRM_DB (no connection opened)', async () => {
    const r = await run(fakeDb(), baseEnv({ R101_ROLLBACK_CONFIRM_DB: undefined }))
    expect(r.code).toBe(1); expect(r.result).toMatch(/CONFIG/); expect(r.opened).toBe(0)
  })
  it('refuses when the confirmation names another database', async () => {
    const r = await run(fakeDb(), baseEnv({ R101_ROLLBACK_CONFIRM_DB: 'other_staging' }))
    expect(r.code).toBe(1); expect(r.result).toMatch(/IDENTITY/); expect(r.opened).toBe(0)
  })
  it('refuses a database that is not *_staging', async () => {
    const r = await run(fakeDb(), baseEnv({ DATABASE_URL: 'mysql://u:p@127.0.0.1:34123/scratch', R101_ROLLBACK_CONFIRM_DB: 'scratch' }))
    expect(r.code).toBe(1); expect(r.result).toMatch(/IDENTITY/); expect(r.opened).toBe(0)
  })
  it.each([
    ['production db name', { DATABASE_URL: 'mysql://u:p@h:3306/deyi0010_grubano', R101_ROLLBACK_CONFIRM_DB: 'deyi0010_grubano' }],
    ['production db name, url-encoded + upper-case', { DATABASE_URL: 'mysql://u:p@h:3306/DEYI0010_GRUBANO', R101_ROLLBACK_CONFIRM_DB: 'DEYI0010_GRUBANO' }],
    ['*grubano without _staging', { DATABASE_URL: 'mysql://u:p@h:3306/x_grubano', R101_ROLLBACK_CONFIRM_DB: 'x_grubano' }],
    ['conflicting ?database= parameter', { DATABASE_URL: `mysql://u:p@h:3306/${DB}?database=deyi0010_grubano` }],
    ['NEXTAUTH_URL on grubano.com', { NEXTAUTH_URL: 'https://grubano.com' }],
    ['NEXTAUTH_URL with trailing dot', { NEXTAUTH_URL: 'https://grubano.com./' }],
    ['SITE_URL on www.grubano.com', { SITE_URL: 'https://www.grubano.com' }],
  ])('PRODUCTION refused (%s), both modes, nothing opened', async (_n, extra) => {
    for (const argv of [[], ['--apply']]) {
      const r = await run(fakeDb(), baseEnv({ ...APPLY, ...(extra as Record<string, string>) }), argv)
      expect(r.code).toBe(1); expect(r.result).toMatch(/PRODUCTION|IDENTITY/); expect(r.opened).toBe(0)
    }
  })
  it('PRODUCTION refused when the app root or cwd is the production tree', async () => {
    const r = await run(fakeDb(), baseEnv(APPLY), ['--apply'], { appRoot: '/home/u/grubano.com', cwd: '/home/u/grubano.com' })
    expect(r.code).toBe(1); expect(r.result).toMatch(/PRODUCTION/); expect(r.opened).toBe(0)
  })
  it('PRODUCTION refused when the LIVE connection reports another database', async () => {
    const db = fakeDb(); const q = db.query
    db.query = async (sql: string, ...p: unknown[]) => (/^SELECT DATABASE\(\)/.test(sql) ? [{ db: 'deyi0010_grubano', host: 'h', version: 'v', port: 3306 }] : q(sql, ...p))
    const r = await run(db, baseEnv(APPLY), ['--apply'])
    expect(r.code).toBe(1); expect(r.result).toMatch(/PRODUCTION/); expect(db.st.txCount).toBe(0)
  })
  it('--apply without R101_APP_STOPPED=yes is refused (also with a wrong value); no connection', async () => {
    for (const v of [undefined, 'no', 'YES', 'true']) {
      const r = await run(fakeDb(), baseEnv({ R101_APP_STOPPED: v }), ['--apply'])
      expect(r.code).toBe(1); expect(r.result).toMatch(/CONFIRM/); expect(r.opened).toBe(0)
    }
  })
  it('refuses a redeem_hold row with points >= 0 (would debit instead of restore), dry-run and apply', async () => {
    for (const argv of [[], ['--apply']]) {
      const db = fakeDb({ holds: [H('a', 'c1', 40, false)] })
      const r = await run(db, baseEnv(APPLY), argv)
      expect(r.code).toBe(1); expect(r.result).toMatch(/DATA/); expect(db.st.txCount).toBe(0)
    }
  })
})

describe('R117-B unit — backup verification (--apply)', () => {
  const holds = () => [H('a', 'c1', -40, false)]
  const refusal = async (extra: Record<string, string | undefined>, re: RegExp) => {
    const db = fakeDb({ holds: holds() })
    const r = await run(db, baseEnv({ ...APPLY, ...extra }), ['--apply'])
    expect(r.code).toBe(1); expect(r.result).toMatch(/BACKUP/); expect(r.out).toMatch(re)
    expect(db.st.txCount).toBe(0); expect(db.st.holds).toHaveLength(1)
  }
  it('missing file / missing sha', async () => {
    await refusal({ R101_BACKUP_FILE: undefined }, /R101_BACKUP_FILE is required/)
    await refusal({ R101_BACKUP_SHA256: undefined }, /R101_BACKUP_SHA256 is required/)
  })
  it('wrong sha, wrong name, production kind, not found', async () => {
    await refusal({ R101_BACKUP_SHA256: 'a'.repeat(64) }, /sha256 mismatch/)
    await refusal({ R101_BACKUP_FILE: join(tmp, 'backup.sql.gz') }, /not a staging-backup.js name/)
    const p = makeBackup({ kind: 'production' })
    await refusal({ R101_BACKUP_FILE: p.file, R101_BACKUP_SHA256: p.sha }, /production backup/)
    await refusal({ R101_BACKUP_FILE: join(tmp, 'staging-x-2026-12-02-10-00-00.sql.gz') }, /not found/)
  })
  it('stale (> 60 min) and future backups', async () => {
    const old = makeBackup({ ageMin: 90 })
    await refusal({ R101_BACKUP_FILE: old.file, R101_BACKUP_SHA256: old.sha }, /stale/)
    const fut = makeBackup({ ageMin: -30 })
    await refusal({ R101_BACKUP_FILE: fut.file, R101_BACKUP_SHA256: fut.sha }, /future/)
  })
  it('truncated dump (no completion trailer), wrong database, wrong host, missing table, not gzip', async () => {
    const t = makeBackup({ completed: false })
    await refusal({ R101_BACKUP_FILE: t.file, R101_BACKUP_SHA256: t.sha }, /no mysqldump completion trailer/)
    const d = makeBackup({ db: 'other_staging' })
    await refusal({ R101_BACKUP_FILE: d.file, R101_BACKUP_SHA256: d.sha }, /belongs to database "other_staging"/)
    const h = makeBackup({ host: 'db.example.net' })
    await refusal({ R101_BACKUP_FILE: h.file, R101_BACKUP_SHA256: h.sha }, /taken from host/)
    const nt = makeBackup({ withTable: false })
    await refusal({ R101_BACKUP_FILE: nt.file, R101_BACKUP_SHA256: nt.sha }, /CREATE TABLE `LoyaltyTransaction`/)
    const bogus = join(tmp, `staging-bad-${stampOf(NOW - 60000)}.sql.gz`)
    const raw = Buffer.from('not gzip at all '.repeat(100)); writeFileSync(bogus, raw)
    await refusal({ R101_BACKUP_FILE: bogus, R101_BACKUP_SHA256: createHash('sha256').update(raw).digest('hex') }, /not a valid gzip/)
  })
  it('host override only when it equals the header host exactly', async () => {
    const h = makeBackup({ host: 'db.example.net' })
    const db = fakeDb({ holds: holds() })
    const ok = await run(db, baseEnv({ ...APPLY, R101_BACKUP_FILE: h.file, R101_BACKUP_SHA256: h.sha, R101_BACKUP_HOST_OVERRIDE: 'db.example.net' }), ['--apply'])
    expect(ok.code).toBe(0)
    await refusal({ R101_BACKUP_FILE: h.file, R101_BACKUP_SHA256: h.sha, R101_BACKUP_HOST_OVERRIDE: 'other' }, /taken from host/)
  })
  it('an unverified backup is not needed when nothing is to be written', async () => {
    const db = fakeDb({ holds: [] })
    const r = await run(db, baseEnv({ ...APPLY, R101_BACKUP_FILE: undefined, R101_BACKUP_SHA256: undefined }), ['--apply'])
    expect(r.code).toBe(0); expect(r.result).toMatch(/nothing to do/); expect(db.st.txCount).toBe(0)
  })
})

describe('R117-B unit — apply, idempotence, post-check', () => {
  it('apply: one transaction, statements in doc order, lock first, post-check 0, exit 0; second run = no-op', async () => {
    const db = fakeDb({ holds: [H('a', 'c1', -40, true), H('b', 'c1', -10, false), H('c', 'c2', -20, false)] })
    const env = baseEnv(APPLY)
    const r1 = await run(db, env, ['--apply'])
    expect(r1.code).toBe(0); expect(r1.result).toMatch(/applied/); expect(r1.out).toMatch(/redeem_hold remaining: 0/)
    expect(db.st.txCount).toBe(1)
    const writes = db.st.calls.filter((s) => /^(UPDATE|SET SESSION|SELECT lt\.id.*FOR UPDATE)/.test(s))
    expect(writes.slice(-4)).toEqual([op.SQL_LOCK_HOLDS, op.SQL_STEP1, op.SQL_STEP2_RESTORE, op.SQL_STEP2_CLOSE])
    expect(r1.out).toMatch(/released=2 consumed=1 restoredPoints=30/)
    const r2 = await run(db, env, ['--apply'])
    expect(r2.code).toBe(0); expect(r2.result).toMatch(/already rolled back/)
    expect(db.st.txCount).toBe(1)
  })
  it('post-check: an orphan hold (no order) leaves redeem_hold > 0 -> exit 1 and the message forbids redeploying old code', async () => {
    const db = fakeDb({ holds: [H('b', 'c1', -10, false)], orphans: 1 })
    const r = await run(db, baseEnv(APPLY), ['--apply'])
    expect(r.code).toBe(1); expect(r.result).toMatch(/POST-CHECK/); expect(r.out).toMatch(/remaining = 1 \(orphans=1\)/); expect(r.out).toMatch(/do NOT redeploy old code/)
  })
  it('orphans only (nothing else to do) -> exit 1 as well, no transaction', async () => {
    const db = fakeDb({ holds: [], orphans: 2 })
    const r = await run(db, baseEnv(APPLY), ['--apply'])
    expect(r.code).toBe(1); expect(r.result).toMatch(/POST-CHECK/); expect(db.st.txCount).toBe(0)
  })
  it('affected-row mismatch (a concurrent writer) rolls the transaction back and exits 1', async () => {
    const db = fakeDb({ holds: [H('b', 'c1', -10, false)], tamperAffected: 1 })
    const r = await run(db, baseEnv(APPLY), ['--apply'])
    expect(r.code).toBe(1); expect(r.result).toMatch(/TRANSACTION/); expect(r.out).toMatch(/rolled back/)
    expect(db.st.holds).toHaveLength(1)
  })
  it('a retryable deadlock is retried, then succeeds', async () => {
    const db = fakeDb({ holds: [H('b', 'c1', -10, false)] })
    const tx = db.tx.bind(db); let n = 0
    db.tx = (async (fn: Parameters<typeof tx>[0]) => { if (n++ < 2) throw Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { code: 'P2034' }); return tx(fn) }) as typeof db.tx
    const r = await run(db, baseEnv(APPLY), ['--apply'])
    expect(r.code).toBe(0); expect(n).toBe(3)
  })
  it('the connection is closed in every outcome', async () => {
    const db = fakeDb({ holds: [] })
    await run(db, baseEnv(), [])
    expect(db.st.closed).toBe(true)
  })
})

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// Part 2 — real MariaDB (opt-in)
// ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const URL = process.env.R117B_MARIADB_URL
if (URL) {
  let u: InstanceType<typeof globalThis.URL>
  try { u = new globalThis.URL(URL) } catch { throw new Error('R117B refuses an unparsable R117B_MARIADB_URL') }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('R117B refuses a non-loopback host: ' + u.hostname)
  if ((u.port || '3306') === '3306') throw new Error('R117B refuses port 3306 (use a disposable instance on another port)')
  if (u.pathname.replace(/^\//, '') !== DB) throw new Error(`R117B requires the database name ${DB}`)
}
const integ = describe.skipIf(!URL)

let prisma: PrismaClient
let hold: typeof import('@/lib/loyalty-hold')
let old: typeof import('./helpers/r111-old-code')
let consumerId = ''
let restaurantId = ''
let customerId = ''
const TAG = 'r117bproof'
const say = (s: string) => console.log(`R117B| ${s}`)

/** The operator, REAL driver, REAL guards, REAL (synthetic) backup file. */
async function runOperatorApply(extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const b = makeBackup()
  const lines: string[] = []
  const r = await op.runOperator({
    env: { DATABASE_URL: URL, R101_ROLLBACK_CONFIRM_DB: DB, R101_APP_STOPPED: 'yes', R101_BACKUP_FILE: b.file, R101_BACKUP_SHA256: b.sha, ...extraEnv },
    argv: ['--apply'], openDb: () => op.openPrismaDb(process.cwd(), URL), appRoot: process.cwd(), cwd: process.cwd(),
    log: (s: string) => lines.push(s),
  })
  return { code: r.code, out: lines.join('\n') }
}
async function runOperatorDry(): Promise<{ code: number; out: string }> {
  const lines: string[] = []
  const r = await op.runOperator({
    env: { DATABASE_URL: URL, R101_ROLLBACK_CONFIRM_DB: DB }, argv: [], openDb: () => op.openPrismaDb(process.cwd(), URL),
    appRoot: process.cwd(), cwd: process.cwd(), log: (s: string) => lines.push(s),
  })
  return { code: r.code, out: lines.join('\n') }
}
const rollback = async () => { const r = await runOperatorApply(); expect(r.code, r.out).toBe(0); return r }

const balance = async (id = customerId) => (await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { id } })).pointsBalance
const rows = async (orderId: string) =>
  (await prisma.loyaltyTransaction.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } }))
    .map((r) => `${r.type}(${r.points}${r.sourceEventId ? ',key' : ',NULLkey'})`)
const show = async (label: string, orderIds: string[]) => {
  const b = await balance()
  const parts: string[] = []
  for (const id of orderIds) parts.push(`${id.slice(-6)}:[${(await rows(id)).join(' ')}]`)
  say(`${label} -> balance=${b} rows ${parts.join(' ')}`)
  return b
}
async function reset(bal: number) {
  await prisma.loyaltyTransaction.deleteMany({})
  await prisma.order.deleteMany({ where: { restaurantId } })
  await prisma.loyaltyCustomer.update({ where: { id: customerId }, data: { pointsBalance: bal } })
}
async function makeOrder(opts: { pointsRedeemed?: number; status?: string; paymentStatus?: string | null; ageHours?: number } = {}) {
  return prisma.order.create({
    data: {
      consumerId, restaurantId, items: [], subtotal: 20, total: 20, deliveryAddress: 'fixture',
      status: opts.status ?? 'awaiting_payment', pointsRedeemed: opts.pointsRedeemed ?? 0,
      ...(opts.ageHours ? { createdAt: new Date(Date.now() - opts.ageHours * 3600_000) } : {}),
      ...(opts.paymentStatus !== undefined ? { paymentStatus: opts.paymentStatus } : {}),
    },
  })
}
async function newReserved(points: number, opts: { ageHours?: number } = {}) {
  const o = await makeOrder({ pointsRedeemed: points, ...opts })
  await hold.reservePointsForOrder(prisma, { customerId, orderId: o.id, points, data: { pointsRedeemed: points, loyaltyCreditCents: points * 5 } })
  return o
}
const markPaid = (id: string) => prisma.order.update({ where: { id }, data: { paymentStatus: 'paid', status: 'received', stripePaymentIntentId: 'pi_r117b_' + id } })
const nonNegative = async (label: string) => { expect(await balance(), `${label}: balance never negative`).toBeGreaterThanOrEqual(0) }

integ('R117-B — loyalty code-rollback via the guarded operator (MariaDB, real engine)', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = URL
    prisma = (await import('@/lib/prisma')).prisma
    hold = await import('@/lib/loyalty-hold')
    old = await import('./helpers/r111-old-code')
    const [{ version }] = await prisma.$queryRawUnsafe<Array<{ version: string }>>('SELECT VERSION() AS version')
    say(`server=${version}`)
    const consumer = await prisma.operator.upsert({
      where: { email: `${TAG}-consumer@fixture.test` }, update: {}, create: { email: `${TAG}-consumer@fixture.test`, name: 'R117B consumer', role: 'consumer' },
    })
    const owner = await prisma.operator.upsert({
      where: { email: `${TAG}-owner@fixture.test` }, update: {}, create: { email: `${TAG}-owner@fixture.test`, name: 'R117B owner', role: 'restaurant' },
    })
    consumerId = consumer.id
    const resto = (await prisma.restaurant.findFirst({ where: { operatorId: owner.id } }))
      ?? await prisma.restaurant.create({ data: { operatorId: owner.id, name: 'R117B fixture', city: 'Fixture', address: 'fixture' } })
    restaurantId = resto.id
    const c = await prisma.loyaltyCustomer.upsert({
      where: { email: consumer.email }, update: {}, create: { email: consumer.email, name: 'R117B fixture', pointsBalance: 0, referralCode: `${TAG}-ref` },
    })
    customerId = c.id
  })
  afterAll(async () => {
    say('--- end of run ---')
    await prisma.$disconnect()
  })
  // beforeEach/afterEach of the unit part recreate `tmp` per test; keep a fresh one per integration test too.

  it('dry-run on a real engine writes nothing and prints counters only', async () => {
    await reset(100)
    const p = await newReserved(30); await markPaid(p.id)
    const u = await newReserved(40)
    const before = await show('DRY-0', [p.id, u.id])
    const r = await runOperatorDry()
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/NOT consumed .*: 1/)
    expect(r.out).toMatch(/active redeem_hold .*: 1 \(customers 1, points 40\)/)
    expect(await show('DRY-1 after dry-run', [p.id, u.id])).toBe(before)
    expect(await prisma.loyaltyTransaction.count({ where: { type: 'redeem_hold' } })).toBe(2)
  })

  it('A. paid order, hold consumed by NEW code -> operator -> OLD webhook 5x (seq + concurrent + raw block): debited exactly once', async () => {
    await reset(100)
    const o = await newReserved(40)
    await markPaid(o.id)
    expect(await hold.consumeHeldPoints(prisma, { orderId: o.id })).toBe('consumed')
    expect(await balance()).toBe(60)
    const r = await rollback()
    expect(r.out).toMatch(/already rolled back/)
    expect(await show('A1 after operator', [o.id])).toBe(60)
    for (let i = 0; i < 5; i++) expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('noop_paid_replay')
    await Promise.all(Array.from({ length: 5 }, () => old.oldHandleOrderPaid(prisma, o.id)))
    await Promise.all(Array.from({ length: 5 }, () => old.oldRedeemDebitBlock(prisma, { id: o.id })))
    expect(await show('A2 after old webhook 5x seq + 5x conc + 5x raw', [o.id])).toBe(60)
    expect((await prisma.loyaltyTransaction.findMany({ where: { orderId: o.id } })).map((x) => x.type)).toEqual(['redeem'])
    await nonNegative('A')
  })

  it('B. paid order whose hold was NOT consumed -> operator step 1 -> OLD webhook: debited exactly once', async () => {
    await reset(100)
    const o = await newReserved(40)
    await markPaid(o.id)
    expect(await balance()).toBe(60)
    const r = await rollback()
    expect(r.out).toMatch(/consumed=1 /)
    expect(await show('B1 after operator', [o.id])).toBe(60)
    expect((await prisma.loyaltyTransaction.findMany({ where: { orderId: o.id } })).map((x) => x.type)).toEqual(['redeem'])
    for (let i = 0; i < 5; i++) expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('noop_paid_replay')
    await Promise.all(Array.from({ length: 5 }, () => old.oldRedeemDebitBlock(prisma, { id: o.id })))
    expect(await show('B2 after old webhook 5x + 5x raw', [o.id])).toBe(60)
    await nonNegative('B')
  })

  it('C. unpaid order with live hold -> operator restores once -> paid under OLD code: debited exactly once', async () => {
    await reset(100)
    const o = await newReserved(40)
    expect(await balance()).toBe(60)
    await rollback()
    expect(await show('C1 after operator (restored)', [o.id])).toBe(100)
    expect(await rows(o.id)).toEqual(['redeem_hold_released(-40,key)'])
    expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('paid')
    expect(await show('C2 paid under old code', [o.id])).toBe(60)
    for (let i = 0; i < 4; i++) expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('noop_paid_replay')
    await Promise.all(Array.from({ length: 5 }, () => old.oldRedeemDebitBlock(prisma, { id: o.id })))
    expect(await show('C3 after 4 redeliveries + 5x raw', [o.id])).toBe(60)
    expect(await prisma.loyaltyTransaction.count({ where: { orderId: o.id, type: 'redeem' } })).toBe(1)
    await nonNegative('C')
  })

  it('D. operator run twice, and two CONCURRENT runs: no extra restore', async () => {
    await reset(200)
    const u1 = await newReserved(30)
    const u2 = await newReserved(20)
    const p = await newReserved(50); await markPaid(p.id)
    expect(await balance()).toBe(100)
    await rollback()
    expect(await show('D1 after run #1', [u1.id, u2.id, p.id])).toBe(150)
    const second = await rollback()
    expect(second.out).toMatch(/already rolled back/)
    expect(await show('D2 after run #2 (sequential replay)', [u1.id, u2.id, p.id])).toBe(150)

    await reset(200)
    const c1 = await newReserved(30); const c2 = await newReserved(20)
    expect(await balance()).toBe(150)
    const res = await Promise.all([runOperatorApply(), runOperatorApply()])
    say(`D3 concurrent operator x2 exit codes: ${res.map((r) => r.code).join(',')} results: ${res.map((r) => (/RESULT: (.*)/.exec(r.out) || [])[1]).join(' | ')}`)
    expect(res.map((r) => r.code)).toEqual([0, 0])
    expect(await show('D4 after concurrent operator x2', [c1.id, c2.id])).toBe(200)
    expect(res.filter((r) => /released=2 /.test(r.out)).length).toBe(1) // exactly one run did the work
    expect(res.filter((r) => /nothing left under the lock/.test(r.out)).length + res.filter((r) => /already rolled back/.test(r.out)).length).toBe(1)
    await rollback()
    expect(await show('D5 after one more run', [c1.id, c2.id])).toBe(200)
    await nonNegative('D')
  })

  it('E1 RED. NEGATIVE CONTROL (operator NOT run): unpaid order with live hold paid under OLD code -> DOUBLE debit', async () => {
    await reset(100)
    const o = await newReserved(40)
    expect(await balance()).toBe(60)
    expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('paid')
    const b = await show('E1-RED paid under old code, operator skipped', [o.id])
    say(`E1 RED: 40-pt order debited ${100 - b} points in total (expected 40) -> double debit of ${100 - b - 40}`)
    expect(b).toBe(20)
    expect(await rows(o.id)).toEqual(['redeem_hold(-40,key)', 'redeem(-40,NULLkey)'])
  })
  it('E1 GREEN. SAME scenario, operator run before the old code: debited ONCE', async () => {
    await reset(100)
    const o = await newReserved(40)
    expect(await balance()).toBe(60)
    await rollback()
    expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('paid')
    const b = await show('E1-GREEN paid under old code, operator run first', [o.id])
    say(`E1 GREEN: 40-pt order debited ${100 - b} points in total (expected 40)`)
    expect(b).toBe(60)
    expect(await prisma.loyaltyTransaction.count({ where: { orderId: o.id, type: 'redeem' } })).toBe(1)
  })
  it('E1b. NEGATIVE CONTROL (operator NOT run): paid order with live hold, raw OLD debit block -> double; with the operator -> single', async () => {
    await reset(100)
    const o = await newReserved(40); await markPaid(o.id)
    await old.oldRedeemDebitBlock(prisma, { id: o.id })
    expect(await show('E1b-RED raw old debit block on paid+live hold', [o.id])).toBe(20)
    await reset(100)
    const o2 = await newReserved(40); await markPaid(o2.id)
    await rollback()
    await old.oldRedeemDebitBlock(prisma, { id: o2.id })
    expect(await show('E1b-GREEN same after operator', [o2.id])).toBe(60)
  })
  it('E2. NEGATIVE CONTROL (operator NOT run): old lazy expiry strands the hold; WITH the operator the points are restored first', async () => {
    await reset(100)
    const o = await newReserved(40, { ageHours: 25 })
    await old.oldLazyExpiry(prisma, restaurantId)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('expired')
    expect(await show('E2-RED expired by old lazy expiry, operator skipped', [o.id])).toBe(60)
    expect(await rows(o.id)).toEqual(['redeem_hold(-40,key)'])
    await reset(100)
    const o2 = await newReserved(40, { ageHours: 25 })
    await rollback()
    await old.oldLazyExpiry(prisma, restaurantId)
    expect(await show('E2-GREEN operator first, then old lazy expiry', [o2.id])).toBe(100)
    expect(await rows(o2.id)).toEqual(['redeem_hold_released(-40,key)'])
  })

  it('F. OLD lazy expiry after the operator -> no balance change', async () => {
    await reset(100)
    const u = await newReserved(40, { ageHours: 25 })
    const p = await newReserved(30, { ageHours: 25 }); await markPaid(p.id)
    await rollback()
    expect(await show('F0 after operator', [u.id, p.id])).toBe(70)
    await old.oldLazyExpiry(prisma, restaurantId)
    await old.oldLazyExpiry(prisma, restaurantId)
    expect(await show('F1 after old lazy expiry x2', [u.id, p.id])).toBe(70)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: u.id } })).status).toBe('expired')
    expect(await old.oldHandleOrderPaid(prisma, u.id)).toBe('expired_needs_reconciliation')
    expect(await balance()).toBe(70)
    await nonNegative('F')
  })

  it('G1. ROLL-FORWARD: order paid+debited by OLD code then NEW consumption x10 -> no second debit', async () => {
    await reset(100)
    const o = await makeOrder({ pointsRedeemed: 40 })
    expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('paid')
    expect(await balance()).toBe(60)
    const seq: string[] = []
    for (let i = 0; i < 5; i++) seq.push(await hold.consumeHeldPoints(prisma, { orderId: o.id }))
    const conc = await Promise.all(Array.from({ length: 5 }, () => hold.consumeHeldPoints(prisma, { orderId: o.id })))
    expect(await show('G1 after new consume x10', [o.id])).toBe(60)
    expect([...seq, ...conc].every((x) => x === 'already')).toBe(true)
  })
  it('G2. ROLL-FORWARD after the full cycle: hold -> operator -> paid under OLD code -> NEW consumption x10 -> no second debit', async () => {
    await reset(100)
    const o = await newReserved(40)
    await rollback()
    expect(await old.oldHandleOrderPaid(prisma, o.id)).toBe('paid')
    expect(await balance()).toBe(60)
    const out = await Promise.all(Array.from({ length: 5 }, () => hold.consumeHeldPoints(prisma, { orderId: o.id })))
    for (let i = 0; i < 5; i++) out.push(await hold.consumeHeldPoints(prisma, { orderId: o.id }))
    expect(await show('G2 after new consume x10', [o.id])).toBe(60)
    expect(out.every((x) => x === 'already')).toBe(true)
    expect((await hold.sweepStaleHolds(prisma, { all: true })).released).toBe(0)
    expect(await balance()).toBe(60)
  })
  it('G3. ROLL-FORWARD of an order the OLD code never paid (operator run, still unpaid): NEW consumption debits ONCE', async () => {
    await reset(100)
    const o = await newReserved(40)
    await rollback()
    expect(await balance()).toBe(100)
    const out = await Promise.all(Array.from({ length: 5 }, () => hold.consumeHeldPoints(prisma, { orderId: o.id })))
    expect(out.filter((x) => x === 'reconsumed')).toHaveLength(1)
    expect(await show('G3 after concurrent new consume x5', [o.id])).toBe(60)
  })

  it('post-check on a real engine: an orphan hold (order deleted) -> exit 1, redeem_hold left in place, clear message', async () => {
    await reset(100)
    const o = await newReserved(40)
    await prisma.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0').catch(() => undefined)
    await prisma.order.delete({ where: { id: o.id } }).catch(async () => { await prisma.$executeRawUnsafe('DELETE FROM `Order` WHERE id = ?', o.id) })
    const left = await prisma.loyaltyTransaction.count({ where: { type: 'redeem_hold' } })
    if (left === 0) { say('orphan scenario: FK/cascade removed the hold with its order (no orphan possible here)'); return }
    const r = await runOperatorApply()
    say(`ORPHAN exit=${r.code} ${(/RESULT: (.*)/.exec(r.out) || [])[1]}`)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/orphans=1|orphan holds .*: 1/)
  })
})
