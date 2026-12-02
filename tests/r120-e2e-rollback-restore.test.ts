/**
 * R120 — END-TO-END certified rollback + restore rehearsal on a DISPOSABLE MariaDB (opt-in).
 *
 *   R120_MARIADB_URL=mysql://root:<pw>@127.0.0.1:34124/mysql
 *   R120_MARIADB_BIN=<dir with mariadb(.exe) and mariadb-dump(.exe)>
 *
 * Everything is REAL: the served schema cd44232e is pushed with prisma, the REAL scripts are run as child processes
 * (staging-backup.js, r99-staging-migrate.js, r101-staging-rollback.js, staging-restore.js), the candidate loyalty code
 * (lib/loyalty-hold) and the OLD served code (tests/helpers/r111-old-code.ts, verbatim blocks of cd44232e) hit the same engine.
 * No SQL mock. Stripe is never called. Fictitious data only (*@example.invalid, pi_TEST_*).
 *
 * SAFETY: loopback host, port exactly 34124, database names r120_* (staging DB = r120_staging, restore DBs r120_restore*).
 * assertDisposable() runs before EVERY destructive statement (DROP / DELETE / TRUNCATE) and refuses anything else.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { PrismaClient } from '@prisma/client'

const RAW = process.env.R120_MARIADB_URL
const BIN_DIR = process.env.R120_MARIADB_BIN || ''
const STAGING = 'r120_staging'
const RESTORE = 'r120_restore'
const RESTORE2 = 'r120_restore_trunc'
const ROOT = process.cwd()
const SCRIPTS = path.join(ROOT, 'scripts', 'server')

let admin: URL | null = null
if (RAW) {
  let u: URL
  try { u = new URL(RAW) } catch { throw new Error('R120 refuses an unparsable R120_MARIADB_URL') }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('R120 refuses a non-loopback host: ' + u.hostname)
  if ((u.port || '3306') === '3306') throw new Error('R120 refuses port 3306')
  if (u.hostname !== '127.0.0.1' || u.port !== '34124') throw new Error('R120 only runs against 127.0.0.1:34124')
  admin = u
}
const integ = describe.skipIf(!RAW)

/** Called before EVERY destructive statement. */
function assertDisposable(dbName: string): void {
  if (!admin || admin.hostname !== '127.0.0.1' || admin.port !== '34124') throw new Error('R120 destructive guard: not 127.0.0.1:34124')
  if (!/^r120_[a-z0-9_]+$/.test(dbName)) throw new Error('R120 destructive guard: database name must start with r120_: ' + dbName)
}
const urlFor = (db: string) => { const u = new URL(admin!.toString()); u.pathname = '/' + db; return u.toString() }
const say = (s: string) => console.log('R120| ' + s)

let tmp = ''
let sys: PrismaClient // bound to the `mysql` schema, used for DDL / information_schema / cross-database reads
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any // candidate app client (lib/prisma) bound to r120_staging
let hold: typeof import('@/lib/loyalty-hold')
let old: typeof import('./helpers/r111-old-code')

// ── helpers ───────────────────────────────────────────────────────────────────────────────────────
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const keep: Record<string, string> = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT', 'windir']) if (process.env[k]) keep[k] = process.env[k] as string
  return { ...keep, ...extra } as NodeJS.ProcessEnv
}
function node(script: string, env: Record<string, string>, args: string[] = []) {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd: ROOT, env: cleanEnv(env), encoding: 'utf8', timeout: 300_000 })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const pw = new URL(RAW!).password
  expect(out, 'no secret may reach a script output').not.toContain(decodeURIComponent(pw))
  say(`CLI ${script} ${args.join(' ')} -> exit ${r.status}`)
  return { code: r.status as number, out }
}
const bin = (n: string) => path.join(BIN_DIR, process.platform === 'win32' ? n + '.exe' : n)

const q = <T = Record<string, unknown>>(sql: string, ...p: unknown[]) => sys.$queryRawUnsafe<T[]>(sql, ...p)
async function destructive(dbName: string, sql: string) { assertDisposable(dbName); await sys.$executeRawUnsafe(sql) }
async function dropCreate(dbName: string) {
  assertDisposable(dbName)
  await destructive(dbName, 'DROP DATABASE IF EXISTS `' + dbName + '`')
  await destructive(dbName, 'CREATE DATABASE `' + dbName + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci')
}

type Snap = Record<string, { n: number; sum: string }>
async function snapshot(dbName: string): Promise<Snap> {
  const tables = (await q<{ t: string }>('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = ? ORDER BY 1', dbName, 'BASE TABLE')).map((r) => String(r.t))
  const out: Snap = {}
  for (const t of tables) {
    const n = Number((await q<{ n: bigint }>('SELECT COUNT(*) AS n FROM `' + dbName + '`.`' + t + '`'))[0].n)
    const cs = await q<Record<string, unknown>>('CHECKSUM TABLE `' + dbName + '`.`' + t + '`')
    out[t.toLowerCase()] = { n, sum: String(Object.values(cs[0]).pop()) }
  }
  return out
}
const diff = (a: Snap, b: Snap, ignore: string[] = []) => {
  const ig = new Set(ignore.map((s) => s.toLowerCase()))
  const bad: string[] = []
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (ig.has(k)) continue
    if (!a[k] || !b[k]) bad.push(`${k}: ${a[k] ? 'only before' : 'only after'}`)
    else if (a[k].n !== b[k].n || a[k].sum !== b[k].sum) bad.push(`${k}: ${a[k].n}/${a[k].sum} -> ${b[k].n}/${b[k].sum}`)
  }
  return bad
}
const totalRows = (s: Snap) => Object.values(s).reduce((a, b) => a + b.n, 0)

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
type Acct = 'A' | 'B'
const ids = { op: {} as Record<Acct, string>, consumer: {} as Record<Acct, string>, rest: {} as Record<Acct, string>, lc: {} as Record<Acct, string> }
const email = { consumer: { A: 'r120-consumer-a@example.invalid', B: 'r120-consumer-b@example.invalid' } as Record<Acct, string> }
const orderMeta = new Map<string, { consumer: Acct; rest: Acct }>() // the registry used by the cross-account invariants
const seedOrderIds: string[] = []

async function makeOrder(a: Acct, o: { status?: string; paymentStatus?: string | null; points?: number; ageHours?: number; pi?: string } = {}) {
  const row = await prisma.order.create({
    data: {
      consumerId: ids.consumer[a], restaurantId: ids.rest[a], items: [], subtotal: 20, total: 20, deliveryAddress: 'r120 fixture',
      status: o.status ?? 'awaiting_payment', pointsRedeemed: o.points ?? 0,
      ...(o.ageHours ? { createdAt: new Date(Date.now() - o.ageHours * 3600_000) } : {}),
      ...(o.paymentStatus !== undefined ? { paymentStatus: o.paymentStatus } : {}),
      ...(o.pi ? { stripePaymentIntentId: o.pi } : {}),
    },
  })
  orderMeta.set(row.id, { consumer: a, rest: a })
  return row
}
const balance = async (a: Acct) => (await prisma.loyaltyCustomer.findUniqueOrThrow({ where: { id: ids.lc[a] } })).pointsBalance as number
const countType = (type: string) => prisma.loyaltyTransaction.count({ where: { type } }) as Promise<number>
const typesOf = async (orderId: string) => (await prisma.loyaltyTransaction.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })).map((r: { type: string }) => r.type) as string[]
const reserve = (a: Acct, orderId: string, points: number) =>
  hold.reservePointsForOrder(prisma, { customerId: ids.lc[a], orderId, points, data: { pointsRedeemed: points, loyaltyCreditCents: points * 5 } })
const markPaid = (id: string) => prisma.order.update({ where: { id }, data: { paymentStatus: 'paid', status: 'received', stripePaymentIntentId: 'pi_TEST_r120_' + id } })

/** Ledger invariant: balance == sum of ALL ledger points except released holds (true for the new AND the old code). */
async function ledgerBalanceOk(db: string, a: Acct): Promise<{ ok: boolean; bal: number; sum: number }> {
  const bal = Number((await q<{ b: number }>('SELECT pointsBalance AS b FROM `' + db + '`.`LoyaltyCustomer` WHERE email = ?', email.consumer[a]))[0].b)
  const sum = Number((await q<{ s: unknown }>('SELECT COALESCE(SUM(lt.points),0) AS s FROM `' + db + '`.`LoyaltyTransaction` lt JOIN `' + db + '`.`LoyaltyCustomer` lc ON lc.id = lt.customerId WHERE lc.email = ? AND lt.type <> ?', email.consumer[a], 'redeem_hold_released'))[0].s)
  return { ok: bal === sum, bal, sum }
}
/** Cross-account invariants at DATA level: no ledger row, order or restaurant ever attributed to the other tenant. */
async function isolationProblems(db: string): Promise<string[]> {
  const bad: string[] = []
  // 1. ledger row -> order: the customer of the row is the consumer of the order
  const mis = await q<{ n: bigint }>(
    'SELECT COUNT(*) AS n FROM `' + db + '`.`LoyaltyTransaction` lt JOIN `' + db + '`.`Order` o ON o.id = lt.orderId JOIN `' + db + '`.`LoyaltyCustomer` lc ON lc.id = lt.customerId JOIN `' + db + '`.`Operator` c ON c.id = o.consumerId WHERE c.email <> lc.email')
  if (Number(mis[0].n) !== 0) bad.push(`${mis[0].n} ledger row(s) attributed to a customer who is not the order's consumer`)
  // 2. restaurant -> operator mapping
  const rs = await q<{ id: string; operatorId: string }>('SELECT id, operatorId FROM `' + db + '`.`Restaurant`')
  for (const a of ['A', 'B'] as Acct[]) { const r = rs.find((x) => x.id === ids.rest[a]); if (r && r.operatorId !== ids.op[a]) bad.push(`restaurant ${a} moved to another operator`) }
  // 3. every known order keeps its consumer + restaurant
  const os_ = await q<{ id: string; consumerId: string; restaurantId: string }>('SELECT id, consumerId, restaurantId FROM `' + db + '`.`Order`')
  for (const o of os_) {
    const m = orderMeta.get(o.id)
    if (!m) continue
    if (o.consumerId !== ids.consumer[m.consumer] || o.restaurantId !== ids.rest[m.rest]) bad.push(`order ${o.id.slice(-6)} moved between tenants`)
  }
  // 4. a consumer's order is only ever in that consumer's restaurant (fixture design: A<->A, B<->B)
  const cross = await q<{ n: bigint }>('SELECT COUNT(*) AS n FROM `' + db + '`.`Order` o JOIN `' + db + '`.`Restaurant` r ON r.id = o.restaurantId JOIN `' + db + '`.`Operator` c ON c.id = o.consumerId WHERE (c.email = ? AND r.operatorId <> ?) OR (c.email = ? AND r.operatorId <> ?)',
    email.consumer.A, ids.op.A, email.consumer.B, ids.op.B)
  if (Number(cross[0].n) !== 0) bad.push(`${cross[0].n} order(s) link a consumer to the other tenant's restaurant`)
  for (const a of ['A', 'B'] as Acct[]) { const l = await ledgerBalanceOk(db, a); if (!l.ok) bad.push(`ledger/balance mismatch for ${a}: balance ${l.bal} vs ledger ${l.sum}`) }
  return bad
}

// ── shared state of the sequential scenario ──────────────────────────────────────────────────────
let snap0: Snap = {}                                     // after seed, before backup (== state captured by the backup)
let backup1 = { file: '', sha: '', manifestFile: '' }    // pre-migration backup (step b)
let backup2 = { file: '', sha: '' }                      // pre-rollback backup
const hs: Record<string, string> = {}                    // named orders of the candidate activity
let expectBal: Record<Acct, number> = { A: 0, B: 0 }
let snapPreRollback: Snap = {}

function takeBackup(label: string) {
  const dir = path.join(tmp, 'backups')
  const r = node('staging-backup.js', {
    DATABASE_URL: urlFor(STAGING), NEXTAUTH_URL: 'http://localhost:3000', MYSQLDUMP_BIN: bin('mariadb-dump'), GRUBANO_BACKUP_DIR: dir,
  }, ['--label', label])
  expect(r.code, r.out).toBe(0)
  expect(r.out).toContain('RESULT: PASS')
  const file = /BACKUP FILE: (.+)/.exec(r.out)![1].trim()
  const sha = /SHA256: ([0-9a-f]{64})/.exec(r.out)![1]
  const manifestFile = path.join(tmp, `manifest-${label}.txt`)
  fs.writeFileSync(manifestFile, r.out)
  return { file, sha, manifestFile, out: r.out }
}
const r101env = (extra: Record<string, string> = {}) => ({ DATABASE_URL: urlFor(STAGING), NEXTAUTH_URL: 'http://localhost:3000', R101_ROLLBACK_CONFIRM_DB: STAGING, ...extra })
const r101apply = { R101_APP_STOPPED: 'yes' }

integ('R120 — certified rollback + restore rehearsal (MariaDB, real engine, real scripts)', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r120-e2e-'))
    sys = new PrismaClient({ datasources: { db: { url: urlFor('mysql') } } })
    const [{ version }] = await q<{ version: string }>('SELECT VERSION() AS version')
    say(`server=${version} (expected 11.4.13)`)
    for (const d of [STAGING, RESTORE, RESTORE2]) await dropCreate(d)
    // the SERVED schema cd44232e (what staging serves today), pushed with the pinned prisma, DATABASE_URL in env only
    const schemaDir = path.join(tmp, 'served', 'prisma'); fs.mkdirSync(schemaDir, { recursive: true })
    const show = spawnSync('git', ['show', 'cd44232e:prisma/schema.prisma'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
    if (show.status !== 0) throw new Error('cannot read cd44232e schema')
    fs.writeFileSync(path.join(schemaDir, 'schema.prisma'), show.stdout)
    const push = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--skip-generate', '--schema', path.join(schemaDir, 'schema.prisma')],
      { cwd: ROOT, env: cleanEnv({ DATABASE_URL: urlFor(STAGING) }), encoding: 'utf8', timeout: 300_000 })
    say(`prisma db push (cd44232e schema) -> exit ${push.status}`)
    if (push.status !== 0) throw new Error('db push failed: ' + String(push.stdout + push.stderr).replace(decodeURIComponent(new URL(RAW!).password), '***').slice(-400))
    process.env.DATABASE_URL = urlFor(STAGING)
    prisma = (await import('@/lib/prisma')).prisma
    hold = await import('@/lib/loyalty-hold')
    old = await import('./helpers/r111-old-code')

    // ── seed: two tenants (own operator + restaurant + consumer + loyalty customer) ──
    for (const a of ['A', 'B'] as Acct[]) {
      ids.op[a] = (await prisma.operator.create({ data: { email: `r120-owner-${a.toLowerCase()}@example.invalid`, name: `R120 owner ${a}`, role: 'restaurant' } })).id
      ids.consumer[a] = (await prisma.operator.create({ data: { email: email.consumer[a], name: `R120 consumer ${a}`, role: 'consumer' } })).id
      ids.rest[a] = (await prisma.restaurant.create({ data: { operatorId: ids.op[a], name: `R120 resto ${a}`, city: 'Fixture', address: 'fixture' } })).id
      ids.lc[a] = (await prisma.loyaltyCustomer.create({ data: { email: email.consumer[a], name: `R120 ${a}`, pointsBalance: a === 'A' ? 200 : 150, referralCode: `r120-ref-${a}` } })).id
      // history: earn rows (+ one historical consumed redeem) whose sum == the balance (ledger invariant holds from t0)
      const earn = a === 'A' ? 230 : 170
      for (let i = 0; i < 40; i++) await prisma.loyaltyTransaction.create({ data: { customerId: ids.lc[a], type: 'earn', points: Math.floor(earn / 40) + (i < earn % 40 ? 1 : 0) } })
      const paid = await makeOrder(a, { status: 'delivered', paymentStatus: 'paid', points: a === 'A' ? 30 : 20, pi: `pi_TEST_r120_seed_${a}` })
      await prisma.loyaltyTransaction.create({ data: { customerId: ids.lc[a], orderId: paid.id, type: 'redeem', points: a === 'A' ? -30 : -20 } })
      seedOrderIds.push(paid.id, (await makeOrder(a, { status: 'awaiting_payment' })).id)
    }
    for (const a of ['A', 'B'] as Acct[]) { const l = await ledgerBalanceOk(STAGING, a); if (!l.ok) throw new Error('seed ledger not consistent for ' + a) }
    snap0 = await snapshot(STAGING)
    say(`seed: ${Object.keys(snap0).length} tables, ${totalRows(snap0)} rows (served schema cd44232e)`)
  }, 600_000)

  afterAll(async () => {
    say('--- end of run ---')
    try { await prisma?.$disconnect() } catch { /* ignore */ }
    try { for (const d of [STAGING, RESTORE, RESTORE2]) await destructive(d, 'DROP DATABASE IF EXISTS `' + d + '`') } catch { /* ignore */ }
    try { await sys?.$disconnect() } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('a. the disposable engine is MariaDB 11.4.x and the served schema has no R99 object yet', async () => {
    const [{ version }] = await q<{ version: string }>('SELECT VERSION() AS version')
    expect(version).toMatch(/^11\.4\./)
    expect(Object.keys(snap0).length).toBe(77)
    expect(snap0['stripepaymentexception']).toBeUndefined()
    const col = await q('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', STAGING, 'ServiceInvoice', 'stripeCheckoutAmountCents')
    expect(col.length).toBe(0)
    expect(totalRows(snap0)).toBeGreaterThan(80)
  })

  it('b. REAL staging-backup.js: PASS, manifest = live counts, sha256 = file, 0 leftover', async () => {
    const b = takeBackup('pre-r99')
    backup1 = b
    expect(createHash('sha256').update(fs.readFileSync(b.file)).digest('hex')).toBe(b.sha)
    expect(b.out).toMatch(/77 tables \(all CREATE present\)/)
    const m = /MANIFEST: (.+)/.exec(b.out)![1]
    for (const [t, s] of Object.entries(snap0)) if (s.n > 0) expect(m, `manifest lists ${t}=${s.n}`).toContain(`${t}=${s.n}`)
    expect(m).toContain(`${totalRows(snap0)} rows`)
    expect(fs.readdirSync(path.dirname(b.file)).filter((f) => !f.endsWith('.sql.gz'))).toEqual([])
    expect(diff(snap0, await snapshot(STAGING))).toEqual([]) // the backup wrote nothing
    if (process.platform !== 'win32') { expect((fs.statSync(b.file).mode & 0o777).toString(8)).toBe('600'); expect((fs.statSync(path.dirname(b.file)).mode & 0o777).toString(8)).toBe('700') }
  })

  it('c. forward migration with the REAL r99-staging-migrate.js: dry-run writes nothing, --apply adds exactly the R99 objects, re-run is a no-op', async () => {
    const env = { DATABASE_URL: urlFor(STAGING), NEXTAUTH_URL: 'http://localhost:3000', R99_EXPECT_DB: STAGING, R99_BACKUP_FILE: backup1.file, R99_BACKUP_SHA256: backup1.sha }
    const dry = node('r99-staging-migrate.js', env)
    expect(dry.code, dry.out).toBe(0)
    expect(diff(snap0, await snapshot(STAGING))).toEqual([])
    const bad = node('r99-staging-migrate.js', { ...env, R99_BACKUP_SHA256: '0'.repeat(64), R99_CONFIRM: 'I AUTHORIZE THE R99 STAGING MIGRATION' })
    expect(bad.code).toBe(13)
    expect(diff(snap0, await snapshot(STAGING))).toEqual([])
    const apply = node('r99-staging-migrate.js', { ...env, R99_CONFIRM: 'I AUTHORIZE THE R99 STAGING MIGRATION' })
    expect(apply.code, apply.out).toBe(0)
    const after = await snapshot(STAGING)
    expect(after['stripepaymentexception']).toBeDefined()
    expect(after['stripepaymentexception'].n).toBe(0)
    expect(diff(snap0, after, ['stripepaymentexception'])).toEqual([]) // nothing else changed (ServiceInvoice rows intact)
    const col = await q('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', STAGING, 'ServiceInvoice', 'stripeCheckoutAmountCents')
    expect(col.length).toBe(1)
    const again = node('r99-staging-migrate.js', { ...env, R99_CONFIRM: 'I AUTHORIZE THE R99 STAGING MIGRATION' })
    expect(again.code, again.out).toBe(0)
    snap0 = await snapshot(STAGING) // the new baseline: served schema + R99 additive objects
  })

  it('d. candidate activity (new code): paid / unpaid / consumed holds for BOTH accounts + concurrent reservations', async () => {
    const A1 = await makeOrder('A'); await reserve('A', A1.id, 40); hs.A1_unpaid = A1.id
    const A2 = await makeOrder('A'); await reserve('A', A2.id, 30); await markPaid(A2.id); hs.A2_paid_held = A2.id
    const A3 = await makeOrder('A'); await reserve('A', A3.id, 20); await markPaid(A3.id)
    expect(await hold.consumeHeldPoints(prisma, { orderId: A3.id })).toBe('consumed'); hs.A3_paid_consumed = A3.id
    const A4 = await makeOrder('A', { ageHours: 30 }); await reserve('A', A4.id, 10); hs.A4_stale_unpaid = A4.id
    const B1 = await makeOrder('B'); await reserve('B', B1.id, 25); hs.B1_unpaid = B1.id
    const B2 = await makeOrder('B'); await reserve('B', B2.id, 35); await markPaid(B2.id); hs.B2_paid_held = B2.id
    // concurrent: B has 150-25-35 = 90 available; six concurrent reservations of 40 -> at most 2 can succeed
    const conc = await Promise.all(Array.from({ length: 6 }, async () => {
      const o = await makeOrder('B')
      try { await reserve('B', o.id, 40); return { id: o.id, ok: true } } catch (e) { return { id: o.id, ok: false, e: (e as Error).name } }
    }))
    const won = conc.filter((c) => c.ok)
    expect(won.length).toBeLessThanOrEqual(2)
    expect(won.length).toBeGreaterThanOrEqual(1)
    expect(conc.filter((c) => !c.ok).every((c) => c.e === 'HoldRefused')).toBe(true)
    hs.B_conc_ids = won.map((w) => w.id).join(',')
    expect(await balance('A')).toBe(230 - 30 - 40 - 30 - 20 - 10)
    expect(await balance('B')).toBeGreaterThanOrEqual(0)
    expect(await balance('B')).toBe(170 - 20 - 25 - 35 - 40 * won.length)
    expect(await countType('redeem_hold')).toBe(3 + 2 + won.length) // A1,A2,A4 + B1,B2 + concurrent winners (A3 already consumed)
    // expected after the rollback: paid holds stay debited, unpaid holds are returned
    expectBal = { A: 230 - 30 - 30 - 20, B: 170 - 20 - 35 }
    for (const a of ['A', 'B'] as Acct[]) expect((await ledgerBalanceOk(STAGING, a)).ok).toBe(true)
    expect(await isolationProblems(STAGING)).toEqual([])
    say(`activity: holds=${await countType('redeem_hold')} balances A=${await balance('A')} B=${await balance('B')} concurrentWinners=${won.length}/6`)
  })

  it('e1. rollback operator dry-run (real r101-staging-rollback.js, real backup): counts only, DB byte-identical', async () => {
    backup2 = takeBackup('pre-r101-rollback')
    snapPreRollback = await snapshot(STAGING)
    const r = node('r101-staging-rollback.js', r101env())
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('PASS (dry-run, nothing written)')
    expect(diff(snapPreRollback, await snapshot(STAGING))).toEqual([])
    expect(r.out).not.toMatch(/example\.invalid/)
  })

  it('h1. refusals leave the DB byte-identical: no backup / tampered backup / wrong sha / app not stopped / non-staging name', async () => {
    const before = await snapshot(STAGING)
    const base = r101env(r101apply)
    const cases: Array<[string, Record<string, string>]> = [
      ['no backup at all', { ...base }],
      ['backup sha missing', { ...base, R101_BACKUP_FILE: backup2.file }],
      ['wrong sha', { ...base, R101_BACKUP_FILE: backup2.file, R101_BACKUP_SHA256: '0'.repeat(64) }],
      ['app not stopped', { ...r101env(), R101_BACKUP_FILE: backup2.file, R101_BACKUP_SHA256: backup2.sha }],
    ]
    for (const [name, env] of cases) {
      const r = node('r101-staging-rollback.js', env, ['--apply'])
      expect(r.code, name + '\n' + r.out).toBe(1)
      expect(r.out).toContain('DATABASE CHANGED: NO')
      expect(diff(before, await snapshot(STAGING)), name).toEqual([])
    }
    // tampered archive: a byte flipped in a copy (same name pattern), sha of the ORIGINAL given
    const dir = path.join(tmp, 'tampered'); fs.mkdirSync(dir)
    const copy = path.join(dir, path.basename(backup2.file)); const buf = Buffer.from(fs.readFileSync(backup2.file)); buf[Math.floor(buf.length / 2)] ^= 0xff
    fs.writeFileSync(copy, buf); fs.utimesSync(copy, fs.statSync(backup2.file).atime, fs.statSync(backup2.file).mtime)
    const t = node('r101-staging-rollback.js', { ...base, R101_BACKUP_FILE: copy, R101_BACKUP_SHA256: backup2.sha }, ['--apply'])
    expect(t.code, t.out).toBe(1); expect(t.out).toMatch(/sha256 mismatch|gzip/i)
    expect(diff(before, await snapshot(STAGING)), 'tampered').toEqual([])
    // tampered archive with a consistent sha (attacker recomputed it): still refused when the content is no longer a complete dump
    const cutDir = path.join(tmp, 'cutdir'); fs.mkdirSync(cutDir); const cut = path.join(cutDir, path.basename(backup2.file)); const half = zlib.gzipSync(zlib.gunzipSync(fs.readFileSync(backup2.file)).subarray(0, 4000))
    fs.writeFileSync(cut, half); fs.utimesSync(cut, fs.statSync(backup2.file).atime, fs.statSync(backup2.file).mtime)
    const t2 = node('r101-staging-rollback.js', { ...base, R101_BACKUP_FILE: cut, R101_BACKUP_SHA256: createHash('sha256').update(half).digest('hex') }, ['--apply'])
    expect(t2.code, t2.out).toBe(1)
    expect(diff(before, await snapshot(STAGING)), 'tampered+sha').toEqual([])
    // not a *_staging database
    const ns = node('r101-staging-rollback.js', { DATABASE_URL: urlFor(RESTORE), NEXTAUTH_URL: 'http://localhost:3000', R101_ROLLBACK_CONFIRM_DB: RESTORE, ...r101apply, R101_BACKUP_FILE: backup2.file, R101_BACKUP_SHA256: backup2.sha }, ['--apply'])
    expect(ns.code, ns.out).toBe(1)
    expect(await countType('redeem_hold')).toBeGreaterThan(0) // nothing was rolled back by any refusal
  })

  it('e2. rollback --apply: redeem_hold = 0, paid holds consumed, unpaid holds returned, no negative balance', async () => {
    const before = await snapshot(STAGING)
    const r = node('r101-staging-rollback.js', r101env({ ...r101apply, R101_BACKUP_FILE: backup2.file, R101_BACKUP_SHA256: backup2.sha }), ['--apply'])
    expect(r.code, r.out).toBe(0)
    expect(await countType('redeem_hold')).toBe(0)
    expect(await balance('A')).toBe(expectBal.A)
    expect(await balance('B')).toBe(expectBal.B)
    expect(await balance('A')).toBeGreaterThanOrEqual(0); expect(await balance('B')).toBeGreaterThanOrEqual(0)
    expect(await typesOf(hs.A2_paid_held)).toEqual(['redeem'])
    expect(await typesOf(hs.A3_paid_consumed)).toEqual(['redeem'])
    expect(await typesOf(hs.A1_unpaid)).toEqual(['redeem_hold_released'])
    expect(await typesOf(hs.B2_paid_held)).toEqual(['redeem'])
    expect(await typesOf(hs.B1_unpaid)).toEqual(['redeem_hold_released'])
    for (const a of ['A', 'B'] as Acct[]) expect((await ledgerBalanceOk(STAGING, a)).ok).toBe(true)
    // f. data preservation: ONLY the two loyalty tables may have changed
    const after = await snapshot(STAGING)
    expect(diff(before, after, ['loyaltytransaction', 'loyaltycustomer'])).toEqual([])
    expect(after['stripepaymentexception']).toBeDefined() // the R99 schema rollback is NOT played
    expect(after['loyaltytransaction'].n).toBe(before['loyaltytransaction'].n) // rows re-typed, none created or deleted
    // idempotence: a second run finds nothing
    const again = node('r101-staging-rollback.js', r101env({ ...r101apply, R101_BACKUP_FILE: backup2.file, R101_BACKUP_SHA256: backup2.sha }), ['--apply'])
    expect(again.code, again.out).toBe(0)
    expect(diff(after, await snapshot(STAGING))).toEqual([])
    expect(await isolationProblems(STAGING)).toEqual([])
  })

  it('e3. OLD served code (cd44232e blocks) 5x concurrent: every order debited exactly once, never negative, never double', async () => {
    const paid = [hs.A2_paid_held, hs.A3_paid_consumed, hs.B2_paid_held]
    const before = { A: await balance('A'), B: await balance('B') }
    for (const id of paid) {
      await Promise.all(Array.from({ length: 5 }, () => old.oldHandleOrderPaid(prisma, id)))
      await Promise.all(Array.from({ length: 5 }, () => old.oldRedeemDebitBlock(prisma, { id })))
      expect(await typesOf(id), 'single debit row').toEqual(['redeem'])
    }
    expect({ A: await balance('A'), B: await balance('B') }).toEqual(before) // already-paid orders: no second debit
    // the returned (unpaid) orders get paid under the OLD code: the first confirmation debits once, concurrent replays do nothing more
    for (const [a, id] of [['A', hs.A1_unpaid], ['B', hs.B1_unpaid]] as Array<[Acct, string]>) {
      const b0 = await balance(a)
      const pts = (await prisma.order.findUniqueOrThrow({ where: { id } })).pointsRedeemed as number
      expect(await old.oldHandleOrderPaid(prisma, id)).toBe('paid')
      await Promise.all(Array.from({ length: 5 }, () => old.oldHandleOrderPaid(prisma, id)))
      await Promise.all(Array.from({ length: 5 }, () => old.oldRedeemDebitBlock(prisma, { id })))
      expect(await balance(a)).toBe(b0 - pts)
      expect((await typesOf(id)).sort()).toEqual(['redeem', 'redeem_hold_released'])
    }
    // old lazy expiry (cd44232e orders page) on the restaurant of A: the stale awaiting_payment order expires, no ledger movement
    const ledgerBefore = await countType('redeem_hold_released')
    const bA = await balance('A')
    await Promise.all(Array.from({ length: 5 }, () => old.oldLazyExpiry(prisma, ids.rest.A)))
    expect((await prisma.order.findUniqueOrThrow({ where: { id: hs.A4_stale_unpaid } })).status).toBe('expired')
    expect(await countType('redeem_hold_released')).toBe(ledgerBefore)
    expect(await balance('A')).toBe(bA)
    expect(await balance('A')).toBeGreaterThanOrEqual(0); expect(await balance('B')).toBeGreaterThanOrEqual(0)
    for (const a of ['A', 'B'] as Acct[]) expect((await ledgerBalanceOk(STAGING, a)).ok).toBe(true)
    // the concurrent-reservation winners of B were returned by the rollback too: still no hold anywhere
    expect(await countType('redeem_hold')).toBe(0)
    expect(await isolationProblems(STAGING)).toEqual([])
  })

  it('f/g. restore of the step-b backup (REAL staging-restore.js): dry-run, apply, counts = manifest, checksums = pre-migration state, isolation holds', async () => {
    const env = { DATABASE_URL: urlFor(RESTORE), NEXTAUTH_URL: 'http://localhost:3000', MYSQL_BIN: bin('mariadb'), GRUBANO_RESTORE_TMPDIR: tmp }
    const args = ['--backup', backup1.file, '--manifest', backup1.manifestFile, '--source-db', STAGING]
    const dry = node('staging-restore.js', env, args)
    expect(dry.code, dry.out).toBe(0)
    expect(dry.out).toContain('DRY-RUN')
    expect((await snapshot(RESTORE))).toEqual({})
    const apply = node('staging-restore.js', { ...env, RESTORE_CONFIRM_DB: RESTORE }, [...args, '--apply'])
    expect(apply.code, apply.out).toBe(0)
    expect(apply.out).toMatch(/count check against the manifest .* PASS/)
    const restored = await snapshot(RESTORE)
    // pre-migration state = the state the backup captured (snap0 was re-taken after R99: drop its additive table for the comparison)
    const expected = { ...snap0 }; delete expected['stripepaymentexception']
    expect(Object.keys(restored).length).toBe(77)
    // counts == manifest (backup1)
    const m = /MANIFEST: (.+)/.exec(fs.readFileSync(backup1.manifestFile, 'utf8'))![1]
    for (const [t, s] of Object.entries(restored)) if (s.n > 0) expect(m).toContain(`${t}=${s.n}`)
    expect(totalRows(restored)).toBe(Number(/(\d+) rows/.exec(m)![1]))
    // the restored data == the data at backup time for every table the activity did not touch; touched tables hold the older, consistent state
    const touched = ['loyaltytransaction', 'loyaltycustomer', 'order']
    expect(diff(expected, restored, ['serviceinvoice'])).toEqual([]) // counts AND CHECKSUM TABLE identical to the state at backup time (ServiceInvoice carries the R99 column, compared by count below)
    expect(restored['serviceinvoice'].n).toBe(expected['serviceinvoice'].n)
    for (const t of touched) expect(restored[t].n, `${t} restored at its backup-time count`).toBe(expected[t].n)
    // g. cross-account isolation after the restore (only the orders that existed at backup time are there)
    expect(await isolationProblems(RESTORE)).toEqual([])
    expect(Number((await q<{ n: bigint }>('SELECT COUNT(*) AS n FROM `' + RESTORE + '`.`LoyaltyTransaction` WHERE type LIKE ?', 'redeem_hold%'))[0].n)).toBe(0)
    // the live staging DB was not touched by the restore
    const live = await snapshot(STAGING)
    expect(live['stripepaymentexception']).toBeDefined()
  })

  it('h2. restore refusals: non-empty target, truncated dump (manifest of the original and recomputed), wrong source db — DB unchanged / still empty', async () => {
    const env = { DATABASE_URL: urlFor(RESTORE), NEXTAUTH_URL: 'http://localhost:3000', MYSQL_BIN: bin('mariadb'), GRUBANO_RESTORE_TMPDIR: tmp, RESTORE_CONFIRM_DB: RESTORE }
    const args = ['--backup', backup1.file, '--manifest', backup1.manifestFile]
    const before = await snapshot(RESTORE)
    const non = node('staging-restore.js', env, [...args, '--apply'])
    expect(non.code, non.out).toBe(1); expect(non.out).toMatch(/NOT empty/)
    expect(diff(before, await snapshot(RESTORE))).toEqual([])
    const wrongSrc = node('staging-restore.js', { ...env, DATABASE_URL: urlFor(RESTORE2), RESTORE_CONFIRM_DB: RESTORE2 }, [...args, '--source-db', 'r120_not_the_source', '--apply'])
    expect(wrongSrc.code, wrongSrc.out).toBe(1); expect(wrongSrc.out).toMatch(/not the expected source database/)
    // truncated dump
    const dir = path.join(tmp, 'trunc'); fs.mkdirSync(dir)
    const raw = fs.readFileSync(backup1.file)
    const cut = path.join(dir, path.basename(backup1.file)); fs.writeFileSync(cut, raw.subarray(0, Math.floor(raw.length * 0.6)))
    const t1 = node('staging-restore.js', { ...env, DATABASE_URL: urlFor(RESTORE2), RESTORE_CONFIRM_DB: RESTORE2 }, ['--backup', cut, '--manifest', backup1.manifestFile, '--apply'])
    expect(t1.code, t1.out).toBe(1); expect(t1.out).toMatch(/sha256 mismatch/)
    // truncated dump whose manifest was recomputed for the truncated bytes (the sha now matches): still refused (gzip / trailer)
    const mf = path.join(dir, 'manifest-cut.txt'); fs.writeFileSync(mf, `RESULT: PASS\nSHA256: ${createHash('sha256').update(fs.readFileSync(cut)).digest('hex')}\n`)
    const t2 = node('staging-restore.js', { ...env, DATABASE_URL: urlFor(RESTORE2), RESTORE_CONFIRM_DB: RESTORE2 }, ['--backup', cut, '--manifest', mf, '--apply'])
    expect(t2.code, t2.out).toBe(1); expect(t2.out).toMatch(/gzip|trailer/)
    // gzip-valid but truncated dump (cut inside the SQL, re-gzipped)
    const sqlCut = path.join(dir, 'staging-recut-2026-12-02-10-00-00.sql.gz'); const half = zlib.gzipSync(zlib.gunzipSync(raw).subarray(0, 20000)); fs.writeFileSync(sqlCut, half)
    const mf2 = path.join(dir, 'manifest-recut.txt'); fs.writeFileSync(mf2, `SHA256: ${createHash('sha256').update(half).digest('hex')}\n`)
    const t3 = node('staging-restore.js', { ...env, DATABASE_URL: urlFor(RESTORE2), RESTORE_CONFIRM_DB: RESTORE2 }, ['--backup', sqlCut, '--manifest', mf2, '--apply'])
    expect(t3.code, t3.out).toBe(1); expect(t3.out).toMatch(/truncated dump/)
    expect(await snapshot(RESTORE2)).toEqual({}) // still empty: nothing was imported
    // production names are refused before any connection
    const prod = node('staging-restore.js', { ...env, DATABASE_URL: 'mysql://u:p@127.0.0.1:34124/deyi0010_grubano', NEXTAUTH_URL: 'https://grubano.com' }, args)
    expect(prod.code).toBe(1)
  })

  it('h3. final: staging DB invariants after every refusal and restore (isolation, ledger, no hold left, R99 table kept)', async () => {
    expect(await isolationProblems(STAGING)).toEqual([])
    expect(await countType('redeem_hold')).toBe(0)
    expect(await balance('A')).toBeGreaterThanOrEqual(0); expect(await balance('B')).toBeGreaterThanOrEqual(0)
    expect((await snapshot(STAGING))['stripepaymentexception']).toBeDefined()
    say('FINAL balances A=' + (await balance('A')) + ' B=' + (await balance('B')))
  })
})
