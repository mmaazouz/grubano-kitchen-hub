/**
 * R117 — scripts/server/staging-restore.js (guarded restore) + the tail-only trailer rule of staging-backup.js.
 *
 * No database is needed for the main blocks: the restore flow takes an injectable runner. The last block is an
 * OPT-IN integration test against a DISPOSABLE local MariaDB (R117_MARIADB_URL, loopback host, never port 3306).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

const req = createRequire(import.meta.url)
const SERVER = path.join(process.cwd(), 'scripts', 'server')
const SCRIPT = path.join(SERVER, 'staging-restore.js')
const R = req(SCRIPT) as {
  runRestore: (o: { argv: string[]; env: Record<string, string | undefined>; runner?: unknown; out?: (l: string) => void }) => Promise<number>
  targetProblem: (o: { dbName: string; host: string; nextAuthUrl?: string }) => string | null
  parseManifest: (t: string) => { error?: string; sha256?: string; tables?: number | null; rows?: Record<string, number> | null }
  scanBackup: (f: string) => Promise<{ tail: Buffer; sha: string; size: number }>
  TRAILER_RE: RegExp
}

const PW = 'S3cr3t!pw"\\x'
const DSN = (db: string) => `mysql://rootuser:${encodeURIComponent(PW)}@127.0.0.1:34122/${db}`
const TARGET = 'grubano_r117_restore'
const ENV_OK = { DATABASE_URL: DSN(TARGET), NEXTAUTH_URL: 'http://localhost:3000' }

let tmp = ''
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r117-test-')) })
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────
const TRAILER = '-- Dump ' + 'completed on 2026-12-02 10:00:00\n'
function dump(opts: { tables?: string[]; rows?: Record<string, number>; srcDb?: string; trailer?: boolean; extra?: string; pad?: number } = {}): string {
  const tables = opts.tables ?? ['Operator', 'Order']
  let s = `-- MariaDB dump 10.19  Distrib 11.4.13-MariaDB, for Win64 (AMD64)\n--\n-- Host: 127.0.0.1    Database: ${opts.srcDb ?? 'grubano_src_staging'}\n-- ------------------------------------------------------\n`
  s += '/*!40101 SET NAMES utf8mb4 */;\n/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE=\'NO_AUTO_VALUE_ON_ZERO\' */;\n'
  for (const t of tables) {
    s += `CREATE TABLE \`${t}\` (\n  \`id\` varchar(191) NOT NULL,\n  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB;\n`
    const n = opts.rows?.[t] ?? 1
    if (n > 0) s += `INSERT INTO \`${t}\` VALUES ${Array.from({ length: n }, (_, i) => `('${t}-${i}')`).join(',')};\n`
  }
  s += opts.extra ?? ''
  s += '-- padding ' + 'x'.repeat(opts.pad ?? 600) + '\n'
  s += '/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n\n'
  if (opts.trailer !== false) s += TRAILER
  return s
}
let seq = 0
function writeBackup(text: string | Buffer, gz = true): { file: string; sha: string } {
  const name = `staging-t${++seq}-2026-12-02-10-00-0${seq % 10}.sql.gz`
  const file = path.join(tmp, name)
  const buf = gz ? zlib.gzipSync(Buffer.from(text)) : Buffer.from(text)
  fs.writeFileSync(file, buf)
  return { file, sha: crypto.createHash('sha256').update(buf).digest('hex') }
}
function manifestFile(sha: string, tables = 2, rows: Record<string, number> = { Operator: 1, Order: 1 }): string {
  const total = Object.values(rows).reduce((a, b) => a + b, 0)
  const f = path.join(tmp, `manifest-${++seq}.txt`)
  fs.writeFileSync(f, `RESULT: PASS\nSHA256: ${sha}\nMANIFEST: ${tables} tables (all CREATE present) · ${Object.keys(rows).length} non-empty all with INSERT · ${total} rows · ${Object.entries(rows).map(([k, v]) => `${k}=${v}`).join(' ')}\n`)
  return f
}
interface FakeState { exists: boolean; objs: { tables: number; routines: number; events: number }; imports: string[]; marked: number; importCode: number; restored: Record<string, number> }
function fakeRunner(over: Partial<FakeState> = {}) {
  const st: FakeState = { exists: true, objs: { tables: 0, routines: 0, events: 0 }, imports: [], marked: 0, importCode: 0, restored: { Operator: 1, Order: 1 }, ...over }
  const runner = {
    schemaExists: async () => st.exists,
    objectCount: async () => st.objs,
    listTables: async () => Object.keys(st.restored),
    countRows: async (_d: string, t: string) => st.restored[t],
    markInvalid: async () => { st.marked++ },
    importFile: async (p: string) => { st.imports.push(fs.readFileSync(p, 'utf8')); return { code: st.importCode, err: st.importCode ? 'ERROR 1064 (42000): syntax' : '' } },
  }
  return { st, runner }
}
async function run(argv: string[], env: Record<string, string | undefined>, runner: unknown) {
  const out: string[] = []
  const code = await R.runRestore({ argv, env, runner, out: (l) => out.push(l) })
  return { code, text: out.join('\n') }
}
async function good(over: { dumpOpts?: Parameters<typeof dump>[0]; fake?: Partial<FakeState> } = {}) {
  const b = writeBackup(dump(over.dumpOpts))
  const m = manifestFile(b.sha)
  const f = fakeRunner(over.fake)
  return { b, m, ...f }
}

describe('R117 — production / target guards (same predicates as staging-backup.js, not weakened)', () => {
  const ok = { host: '127.0.0.1', nextAuthUrl: 'https://app.grubano.com' }
  it('accepts a dedicated restore database on staging / localhost', () => {
    expect(R.targetProblem({ dbName: 'deyi0010_staging_restore_20261202', ...ok })).toBeNull()
    expect(R.targetProblem({ dbName: TARGET, host: '127.0.0.1', nextAuthUrl: 'http://localhost:3000' })).toBeNull()
  })
  it.each([
    ['production database name', { dbName: 'deyi0010_grubano', ...ok }],
    ['database ending in grubano', { dbName: 'x_restore_grubano', ...ok }],
    ['production NEXTAUTH_URL', { dbName: TARGET, host: '127.0.0.1', nextAuthUrl: 'https://grubano.com' }],
    ['production NEXTAUTH_URL (bare host)', { dbName: TARGET, host: '127.0.0.1', nextAuthUrl: 'grubano.com/x' }],
    ['production DB host', { dbName: TARGET, host: 'db.grubano.com', nextAuthUrl: 'http://localhost:3000' }],
  ])('refuses %s', (_n, o) => { expect(R.targetProblem(o)).toMatch(/PRODUCTION/) })
  it('refuses the live staging database and any name without "restore"', () => {
    expect(R.targetProblem({ dbName: 'deyi0010_staging', ...ok })).toMatch(/restore/)
    expect(R.targetProblem({ dbName: 'grubano', host: '127.0.0.1', nextAuthUrl: 'http://localhost:3000' })).toMatch(/PRODUCTION/)
    expect(R.targetProblem({ dbName: 'some_db', ...ok })).toMatch(/restore/)
  })
  it('refuses an unidentifiable environment and odd identifiers', () => {
    expect(R.targetProblem({ dbName: TARGET, host: '10.0.0.1', nextAuthUrl: '' })).toMatch(/cannot confirm STAGING/)
    expect(R.targetProblem({ dbName: 'a`b_restore', host: 'h', nextAuthUrl: 'http://localhost' })).toMatch(/unsupported/)
  })
  it('run: production URL / production DB / non-restore DB are refused before any runner call', async () => {
    const { b, m, runner, st } = await good()
    for (const env of [
      { ...ENV_OK, NEXTAUTH_URL: 'https://grubano.com' },
      { ...ENV_OK, DATABASE_URL: DSN('deyi0010_grubano') },
      { ...ENV_OK, DATABASE_URL: DSN('deyi0010_staging') },
      { NEXTAUTH_URL: ENV_OK.NEXTAUTH_URL },
    ]) {
      const r = await run(['--backup', b.file, '--manifest', m], env, runner)
      expect(r.code).toBe(1)
      expect(r.text).toMatch(/RESULT: REFUSED/)
    }
    expect(st.imports).toHaveLength(0)
  })
  it('refuses a production-* backup and a non staging-backup name', async () => {
    const { b, m, runner } = await good()
    const prodName = path.join(tmp, 'production-pre-launch-2026-12-02-10-00-00.sql.gz')
    fs.copyFileSync(b.file, prodName)
    expect((await run(['--backup', prodName, '--manifest', m], ENV_OK, runner)).text).toMatch(/production backup is refused/)
    const odd = path.join(tmp, 'dump.sql.gz'); fs.copyFileSync(b.file, odd)
    expect((await run(['--backup', odd, '--manifest', m], ENV_OK, runner)).text).toMatch(/not a staging-backup\.js output/)
  })
  it('the target is never a CLI argument', async () => {
    const { b, m, runner } = await good()
    const r = await run(['--backup', b.file, '--manifest', m, '--database', TARGET], ENV_OK, runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/unknown argument/)
  })
})

describe('R117 — trailer: last 256 bytes only (tail), never « anywhere in the text »', () => {
  it('a complete dump passes verification (dry-run exit 0)', async () => {
    const { b, m, runner } = await good()
    const r = await run(['--backup', b.file, '--manifest', m], ENV_OK, runner)
    expect(r.code).toBe(0)
  })
  it('the marker mid-text of a TRUNCATED dump is refused', async () => {
    // marker appears early (e.g. a row value / comment), then > 256 bytes of data follow, no real trailer
    const t = dump({ trailer: false, extra: `-- note: ${TRAILER}` + 'INSERT INTO `Operator` VALUES (' + "'z'),(".repeat(80) + "'z');\n" })
    const b = writeBackup(t)
    expect(R.TRAILER_RE.test(t)).toBe(true) // the OLD « anywhere » rule would have accepted it
    const { runner, st } = fakeRunner()
    const r = await run(['--backup', b.file, '--manifest', manifestFile(b.sha)], ENV_OK, runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/last 256 bytes \(truncated dump\)/)
    expect(st.imports).toHaveLength(0)
  })
  it('scanBackup keeps exactly the last 256 bytes', async () => {
    const b = writeBackup(dump())
    const s = await R.scanBackup(b.file)
    expect(s.tail.length).toBe(256)
    expect(R.TRAILER_RE.test(s.tail.toString('latin1'))).toBe(true)
  })
})

describe('R117 — staging-backup.js trailer check aligned to the tail rule (red on 20d63978, green now)', () => {
  const src = fs.readFileSync(path.join(SERVER, 'staging-backup.js'), 'utf8')
  const expr = /const completed = (.+)\r?\n/.exec(src)?.[1]
  const check = (sqlText: string): boolean => new Function('sqlText', 'Buffer', 'return ' + expr)(sqlText, Buffer) as boolean
  const truncated = dump({ trailer: false, extra: `-- ${TRAILER}` + "INSERT INTO `Operator` VALUES ('a')," .repeat(30) + "('z');\n" })
  const complete = dump()
  it('extracts the completion expression of the script', () => { expect(expr).toBeTruthy() })
  it('the pre-R117 rule (anywhere in the text) accepts the truncated dump — this is the bug', () => {
    expect(/-- Dump completed/.test(truncated)).toBe(true)
  })
  it('staging-backup.js refuses the truncated dump with the marker mid-text', () => { expect(check(truncated)).toBe(false) })
  it('staging-backup.js still accepts a complete dump', () => { expect(check(complete)).toBe(true) })
  it('the expression is tail-bound (256 bytes)', () => { expect(expr).toMatch(/subarray\(-256\)/) })
})

describe('R117 — verification before import', () => {
  it('sha256 mismatch vs manifest', async () => {
    const b = writeBackup(dump())
    const { runner, st } = fakeRunner()
    const r = await run(['--backup', b.file, '--manifest', manifestFile('0'.repeat(64))], ENV_OK, runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/sha256 mismatch/)
    expect(st.imports).toHaveLength(0)
  })
  it('--sha256 alone is accepted; disagreeing --sha256 + manifest is refused', async () => {
    const b = writeBackup(dump())
    expect((await run(['--backup', b.file, '--sha256', b.sha], ENV_OK, fakeRunner().runner)).code).toBe(0)
    const r = await run(['--backup', b.file, '--sha256', '1'.repeat(64), '--manifest', manifestFile(b.sha)], ENV_OK, fakeRunner().runner)
    expect(r.text).toMatch(/disagrees/)
  })
  it('a manifest or sha is mandatory', async () => {
    const b = writeBackup(dump())
    expect((await run(['--backup', b.file], ENV_OK, fakeRunner().runner)).code).toBe(1)
  })
  it('truncated gzip stream', async () => {
    const full = zlib.gzipSync(Buffer.from(dump({ pad: 4000 })))
    const cut = full.subarray(0, Math.floor(full.length * 0.6))
    const file = path.join(tmp, 'staging-cut-2026-12-02-10-00-00.sql.gz'); fs.writeFileSync(file, cut)
    const sha = crypto.createHash('sha256').update(cut).digest('hex')
    const r = await run(['--backup', file, '--manifest', manifestFile(sha)], ENV_OK, fakeRunner().runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/not a valid \(complete\) gzip/)
  })
  it('not gzip at all / trivially small / missing header / missing file', async () => {
    const plain = writeBackup(dump(), false)
    expect((await run(['--backup', plain.file, '--manifest', manifestFile(plain.sha)], ENV_OK, fakeRunner().runner)).text).toMatch(/gzip/)
    const small = writeBackup('-- tiny\n' + TRAILER)
    expect((await run(['--backup', small.file, '--manifest', manifestFile(small.sha)], ENV_OK, fakeRunner().runner)).text).toMatch(/trivially small/)
    const nohdr = writeBackup(dump().replace(/^-- Host:.*$/m, '-- x'))
    expect((await run(['--backup', nohdr.file, '--manifest', manifestFile(nohdr.sha)], ENV_OK, fakeRunner().runner)).text).toMatch(/no "-- Host/)
    expect((await run(['--backup', path.join(tmp, 'staging-nope-2026-12-02-10-00-00.sql.gz'), '--sha256', 'a'.repeat(64)], ENV_OK, fakeRunner().runner)).text).toMatch(/not found/)
  })
  it('refuses USE / CREATE DATABASE / source-equals-target / production header / table count drift', async () => {
    const mk = async (o: Parameters<typeof dump>[0], tables = 2) => {
      const b = writeBackup(dump(o)); const { runner, st } = fakeRunner()
      const r = await run(['--backup', b.file, '--manifest', manifestFile(b.sha, tables)], ENV_OK, runner)
      expect(st.imports).toHaveLength(0)
      return r
    }
    expect((await mk({ extra: 'USE `grubano_live_staging`;\n' })).text).toMatch(/contains USE/)
    expect((await mk({ extra: 'CREATE DATABASE `x`;\n' })).text).toMatch(/CREATE DATABASE/)
    expect((await mk({ srcDb: TARGET })).text).toMatch(/is the target itself/)
    expect((await mk({ srcDb: 'deyi0010_grubano' })).text).toMatch(/looks like PRODUCTION/)
    expect((await mk({}, 5)).text).toMatch(/manifest says 5 tables but the dump creates 2/)
  })
  it('manifest parsing: PASS block, JSON, inconsistent rows', () => {
    const sha = 'ab'.repeat(32)
    const p = R.parseManifest(`SHA256: ${sha}\nMANIFEST: 3 tables (all CREATE present) · 2 non-empty all with INSERT · 7 rows · A=5 B=2\n`)
    expect(p).toMatchObject({ sha256: sha, tables: 3, rows: { A: 5, B: 2 } })
    expect(R.parseManifest(JSON.stringify({ sha256: sha, tables: 2, rows: { A: 1 } })).tables).toBe(2)
    expect(R.parseManifest(`SHA256: ${sha}\nMANIFEST: 3 tables · 2 non-empty · 9 rows · A=5 B=2\n`).error).toMatch(/do not add up/)
    expect(R.parseManifest('nothing').error).toBeTruthy()
  })
})

describe('R117 — dry-run by default, explicit apply, post-import check', () => {
  it('default = dry-run: verification only, no import, exit 0, plan printed', async () => {
    const { b, m, runner, st } = await good()
    const r = await run(['--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/DRY-RUN \(nothing written\)/)
    expect(r.text).toMatch(/DATABASE CHANGED: NO/)
    expect(r.text).toMatch(/--apply AND set RESTORE_CONFIRM_DB=grubano_r117_restore/)
    expect(st.imports).toHaveLength(0)
    expect(st.marked).toBe(0)
  })
  it('--apply without the env confirmation (or with a different name) is refused, nothing imported', async () => {
    const { b, m, runner, st } = await good()
    expect((await run(['--apply', '--backup', b.file, '--manifest', m], ENV_OK, runner)).code).toBe(1)
    expect((await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: 'deyi0010_staging' }, runner)).code).toBe(1)
    expect(st.imports).toHaveLength(0)
  })
  it('--apply + confirmation: imports the verified file, count check PASS, exit 0', async () => {
    const { b, m, runner, st } = await good()
    const r = await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/RESULT: PASS/)
    expect(st.imports).toHaveLength(1)
    expect(st.imports[0]).toContain('CREATE TABLE `Operator`')
    expect(st.marked).toBe(0)
  })
  it('target missing / non-empty (tables, routines, events) is refused — no import', async () => {
    for (const fake of [
      { exists: false },
      { objs: { tables: 3, routines: 0, events: 0 } },
      { objs: { tables: 0, routines: 1, events: 0 } },
      { objs: { tables: 0, routines: 0, events: 1 } },
    ]) {
      const { b, m, runner, st } = await good({ fake })
      const r = await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
      expect(r.code).toBe(1)
      expect(r.text).toMatch(/does not exist|NOT empty/)
      expect(st.imports).toHaveLength(0)
    }
  })
  it('a target that becomes non-empty between check and import is refused', async () => {
    const { b, m, runner, st } = await good()
    let n = 0
    const racy = { ...runner, objectCount: async () => (++n >= 2 ? { tables: 1, routines: 0, events: 0 } : { tables: 0, routines: 0, events: 0 }) }
    const r = await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, racy)
    expect(r.code).toBe(1)
    expect(st.imports).toHaveLength(0)
  })
  it('table-count mismatch after import: exit 1, "RESTORED DB IS INVALID — drop it", marker, never dropped', async () => {
    const { b, m, runner, st } = await good({ fake: { restored: { Operator: 1 } } })
    const r = await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/RESTORED DB IS INVALID — drop it/)
    expect(r.text).toMatch(/table count 1 ≠ expected 2/)
    expect(st.marked).toBe(1)
    expect(r.text).not.toMatch(/DROP DATABASE/i)
  })
  it('row-count mismatch after import is detected', async () => {
    const { b, m, runner, st } = await good({ fake: { restored: { Operator: 1, Order: 0 } } })
    const r = await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/row count mismatch: Order=0 \(expected 1\)/)
    expect(st.marked).toBe(1)
  })
  it('table names compare case-insensitively (lower_case_table_names servers)', async () => {
    const { b, m, runner } = await good({ fake: { restored: { operator: 1, order: 1 } } })
    expect((await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)).code).toBe(0)
  })
  it('import error: exit 1 + INVALID message + marker', async () => {
    const { b, m, runner, st } = await good({ fake: { importCode: 1 } })
    const r = await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/RESTORED DB IS INVALID — drop it/)
    expect(st.marked).toBe(1)
  })
  it('DEFINER lines raise a warning in the plan', async () => {
    const { b, m, runner } = await good({ dumpOpts: { extra: '/*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET @a=1 */;\n' } })
    expect((await run(['--backup', b.file, '--manifest', m], ENV_OK, runner)).text).toMatch(/WARNING: 1 line\(s\) carry DEFINER/)
  })
  it('never prints the password, in any scenario', async () => {
    const texts: string[] = []
    const { b, m } = await good()
    texts.push((await run(['--backup', b.file, '--manifest', m], ENV_OK, fakeRunner().runner)).text)
    texts.push((await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, fakeRunner({ importCode: 1 }).runner)).text)
    texts.push((await run(['--backup', b.file, '--manifest', m], { ...ENV_OK, NEXTAUTH_URL: 'https://grubano.com' }, fakeRunner().runner)).text)
    // a runner whose error text leaks the password must be redacted
    const leaky = { ...fakeRunner().runner, schemaExists: async () => { throw new Error('ERROR 1045 using password: ' + PW) } }
    texts.push((await run(['--backup', b.file, '--manifest', m], ENV_OK, leaky)).text)
    for (const t of texts) { expect(t).not.toContain(PW); expect(t).not.toContain(encodeURIComponent(PW)); expect(t).not.toContain('S3cr3t') }
  })
  it('leaves no temp directory behind', async () => {
    const parent = fs.mkdtempSync(path.join(tmp, 'tmpparent-'))
    const { b, m, runner } = await good()
    await run(['--apply', '--backup', b.file, '--manifest', m], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET, GRUBANO_RESTORE_TMPDIR: parent }, runner)
    await run(['--backup', b.file, '--manifest', m], { ...ENV_OK, GRUBANO_RESTORE_TMPDIR: parent }, fakeRunner({ exists: false }).runner)
    expect(fs.readdirSync(parent)).toEqual([])
  })
})

describe('R117 — CLI process (no database reachable needed)', () => {
  const cli = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })
  it('production NEXTAUTH_URL: exit 1, no secret in stdout/stderr', () => {
    const b = writeBackup(dump())
    const r = cli(['--backup', b.file, '--sha256', b.sha], { ...ENV_OK, NEXTAUTH_URL: 'https://grubano.com' })
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/target looks like PRODUCTION/)
    expect(r.stdout + r.stderr).not.toContain(PW)
    expect(r.stdout + r.stderr).not.toContain(encodeURIComponent(PW))
  })
  it('without DATABASE_URL: exit 1', () => {
    const r = cli(['--backup', 'x', '--sha256', 'a'.repeat(64)], {})
    expect(r.status).toBe(1)
  })
})

describe('R117 — source pins', () => {
  const code = fs.readFileSync(SCRIPT, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  it('credentials only through a private defaults-extra-file; target only from env; never drops', () => {
    expect(code).toMatch(/require\('\.\/private-file'\)/)
    expect(code).toMatch(/writePrivateFile\(cnfPath,/)
    expect(code).toMatch(/--defaults-extra-file=/)
    expect(code).not.toMatch(/--password|-p\$\{|MYSQL_PWD/)
    expect(code).toMatch(/env\.DATABASE_URL/)
    expect(code.split('\n').filter((l) => /argv/.test(l) && /DATABASE_URL/.test(l))).toEqual([])
    expect(code).not.toMatch(/DROP\s+(DATABASE|SCHEMA|TABLE)/i)
    expect(code).not.toMatch(/\.env\.local/)
  })
})

// ── OPT-IN: real disposable MariaDB ─────────────────────────────────────────────────────────────
const IT_URL = process.env.R117_MARIADB_URL
if (IT_URL) {
  let u: InstanceType<typeof globalThis.URL>
  try { u = new globalThis.URL(IT_URL) } catch { throw new Error('R117 refuses an unparsable R117_MARIADB_URL') }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('R117 refuses a non-loopback host: ' + u.hostname)
  if ((u.port || '3306') === '3306') throw new Error('R117 refuses port 3306 (use a disposable instance on another port)')
}
describe.skipIf(!IT_URL)('R117 — integration on a disposable local MariaDB (opt-in)', () => {
  const bin = process.env.R117_MYSQL_BIN || process.env.MYSQL_BIN || 'mariadb'
  const mk = () => new globalThis.URL(IT_URL as string)
  const sql = (q: string) => {
    const u = mk()
    const r = spawnSync(bin, ['-h', u.hostname.replace(/^\[|\]$/g, ''), '-P', u.port, '-u', decodeURIComponent(u.username), '--batch', '--skip-column-names', '-e', q],
      { encoding: 'utf8', env: { ...process.env, MYSQL_PWD: decodeURIComponent(u.password) } })
    if (r.status !== 0) throw new Error('sql failed: ' + String(r.stderr).split('\n')[0].replace(decodeURIComponent(u.password), '***'))
    return r.stdout.trim()
  }
  const dsnFor = (db: string) => { const u = mk(); u.pathname = '/' + db; return u.toString() }
  const names = ['r117_it_a_restore', 'r117_it_b_restore', 'r117_it_c_restore']
  const env = (db: string, extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', DATABASE_URL: dsnFor(db), NEXTAUTH_URL: 'http://localhost:3000', MYSQL_BIN: bin, ...extra })
  const cli = (args: string[], e: Record<string, string>) => spawnSync(process.execPath, [SCRIPT, ...args], { env: e as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })
  beforeAll(() => { for (const n of names) { sql(`DROP DATABASE IF EXISTS \`${n}\``); sql(`CREATE DATABASE \`${n}\` CHARACTER SET utf8mb4`) } })
  afterAll(() => { for (const n of names) { try { sql(`DROP DATABASE IF EXISTS \`${n}\``) } catch { /* ignore */ } } })

  it('dry-run leaves the DB empty; apply restores and the count check passes; a second apply is refused (non-empty)', () => {
    const b = writeBackup(dump({ tables: ['Operator', 'Order'], rows: { Operator: 3, Order: 2 }, extra: "INSERT INTO `Operator` VALUES ('é\"q\\\\');\n" }))
    const m = manifestFile(b.sha, 2, { Operator: 4, Order: 2 })
    const dry = cli(['--backup', b.file, '--manifest', m], env(names[0]))
    expect(dry.status).toBe(0)
    expect(dry.stdout).toMatch(/DRY-RUN/)
    expect(sql(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='${names[0]}'`)).toBe('0')
    const ap = cli(['--apply', '--backup', b.file, '--manifest', m], env(names[0], { RESTORE_CONFIRM_DB: names[0] }))
    expect(ap.stdout).toMatch(/RESULT: PASS/)
    expect(ap.status).toBe(0)
    expect(sql(`SELECT COUNT(*) FROM \`${names[0]}\`.\`Operator\``)).toBe('4')
    const again = cli(['--apply', '--backup', b.file, '--manifest', m], env(names[0], { RESTORE_CONFIRM_DB: names[0] }))
    expect(again.status).toBe(1)
    expect(again.stdout).toMatch(/NOT empty/)
  })
  it('manifest row mismatch after a real import: exit 1, INVALID, marker table, DB kept (never dropped)', () => {
    const b = writeBackup(dump({ tables: ['Operator', 'Order'], rows: { Operator: 1, Order: 1 } }))
    const m = manifestFile(b.sha, 2, { Operator: 1, Order: 9 })
    const r = cli(['--apply', '--backup', b.file, '--manifest', m], env(names[1], { RESTORE_CONFIRM_DB: names[1] }))
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/RESTORED DB IS INVALID — drop it/)
    expect(sql(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='${names[1]}' AND TABLE_NAME='_restore_invalid_do_not_use'`)).toBe('1')
    expect(cli(['--apply', '--backup', b.file, '--manifest', m], env(names[1], { RESTORE_CONFIRM_DB: names[1] })).stdout).toMatch(/NOT empty/)
  })
  it('a broken SQL dump fails the import and marks the DB invalid', () => {
    const b = writeBackup(dump({ extra: 'THIS IS NOT SQL;\n' }))
    const r = cli(['--apply', '--backup', b.file, '--manifest', manifestFile(b.sha)], env(names[2], { RESTORE_CONFIRM_DB: names[2] }))
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/RESTORED DB IS INVALID — drop it/)
  })
  it('output carries no password', () => {
    const b = writeBackup(dump())
    const r = cli(['--backup', b.file, '--manifest', manifestFile(b.sha)], env(names[0]))
    const pw = decodeURIComponent(mk().password)
    if (pw) { expect(r.stdout + r.stderr).not.toContain(pw) }
  })
})
