/**
 * R120/R121 — disk-space guards, safe cleanup, integrity failure cases and permission assertions for
 * scripts/server/staging-backup.js and scripts/server/staging-restore.js.
 *
 * No database is needed: the restore flow takes an injectable runner; staging-backup.js is run as a REAL child process with the
 * test-only preload tests/helpers/r120-fake-backup-env.js (fake Prisma + fake mysqldump, everything else real). The disk space is
 * injected through FUNCTION PARAMETERS (main({ statfs, floorBytes }) / runRestore({ statfs, floorBytes })), never through env.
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
const BACKUP = path.join(SERVER, 'staging-backup.js')
const RESTORE = path.join(SERVER, 'staging-restore.js')
const PRELOAD = path.join(process.cwd(), 'tests', 'helpers', 'r120-fake-backup-env.js')
const isPosix = process.platform !== 'win32'

type Space = { ok: boolean; reason?: string; free?: number; need?: number }
type SpaceFn = (dir: string, expected: number, o?: { statfs?: unknown; floorBytes?: number }) => Space
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- CommonJS ops scripts, untyped
const B: any = req(BACKUP)
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- CommonJS ops scripts, untyped
const R: any = req(RESTORE)

let tmp = ''
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r120-guards-')) })
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

const MIB = 1024 * 1024
const statfsOf = (freeBytes: number) => () => ({ bavail: freeBytes, bsize: 1 })

describe('R121 — disk-space guard (function parameters only)', () => {
  const guards: Array<[string, SpaceFn]> = [['staging-backup.js', B.assertDiskSpace], ['staging-restore.js', R.assertDiskSpace]]
  for (const [name, g] of guards) {
    it(`${name}: refuses when free < max(2 x expected, floor)`, () => {
      expect(g('/x', 100 * MIB, { statfs: statfsOf(199 * MIB), floorBytes: 1 * MIB }).ok).toBe(false)
      expect(g('/x', 100 * MIB, { statfs: statfsOf(200 * MIB), floorBytes: 1 * MIB }).ok).toBe(true)
    })
    it(`${name}: the floor applies when the expected size is tiny or unknown`, () => {
      expect(g('/x', 0, { statfs: statfsOf(255 * MIB) }).ok).toBe(false)
      expect(g('/x', 0, { statfs: statfsOf(256 * MIB) }).ok).toBe(true)
      expect(g('/x', 1024, { statfs: statfsOf(10 * MIB), floorBytes: 20 * MIB }).ok).toBe(false)
      expect(g('/x', Number.NaN, { statfs: statfsOf(300 * MIB) }).ok).toBe(true)
    })
    it(`${name}: fail-closed when the space cannot be measured`, () => {
      expect(g('/x', 0, { statfs: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) } }).ok).toBe(false)
      expect(g('/x', 0, { statfs: statfsOf(Number.NaN) }).ok).toBe(false)
      expect(g('/x', 0, { statfs: null as unknown }).ok).toBe(false)
    })
    it(`${name}: the real fs.statfsSync works on this machine (positive control)`, () => {
      expect(g(os.tmpdir(), 0, { floorBytes: 1 }).ok).toBe(true)
      expect(g(os.tmpdir(), Number.MAX_SAFE_INTEGER / 4, {}).ok).toBe(false)
    })
  }
  it('the two guards are byte-identical (one rule, no drift between the two operators)', () => {
    expect(B.assertDiskSpace.toString()).toBe(R.assertDiskSpace.toString())
    expect(B.DISK_FLOOR_BYTES).toBe(R.DISK_FLOOR_BYTES)
  })
  it('there is no environment switch for the guard (tests inject parameters, production cannot weaken it)', () => {
    for (const f of [BACKUP, RESTORE]) {
      const src = fs.readFileSync(f, 'utf8')
      expect(src).not.toMatch(/env\.[A-Z0-9_]*(STATFS|DISK_|FREE_SPACE|FLOOR)/i)
    }
  })
})

// ── restore fixtures ─────────────────────────────────────────────────────────────────────────────
const TARGET = 'r120_guards_restore'
const ENV_OK = { DATABASE_URL: `mysql://rootuser:pw-DO-NOT-PRINT@127.0.0.1:34124/${TARGET}`, NEXTAUTH_URL: 'http://localhost:3000' }
const TRAILER = '-- Dump ' + 'completed on 2026-12-02 10:00:00\n'
function dump(o: { tables?: string[]; srcDb?: string; trailer?: boolean; header?: boolean; pad?: number } = {}): string {
  const tables = o.tables ?? ['Operator', 'Order']
  let s = '-- MariaDB dump 10.19  Distrib 11.4.13-MariaDB, for Win64 (AMD64)\n--\n'
  if (o.header !== false) s += `-- Host: 127.0.0.1    Database: ${o.srcDb ?? 'r120_src_staging'}\n`
  s += '-- ------------------------------------------------------\n'
  for (const t of tables) s += `CREATE TABLE \`${t}\` (\n  \`id\` varchar(191) NOT NULL\n) ENGINE=InnoDB;\nINSERT INTO \`${t}\` VALUES ('${t}-0');\n`
  s += '-- padding ' + 'x'.repeat(o.pad ?? 700) + '\n'
  if (o.trailer !== false) s += TRAILER
  return s
}
let seq = 0
function backupFile(buf: Buffer | string, gz = true): { file: string; sha: string } {
  const name = `staging-g${++seq}-2026-12-02-10-00-0${seq % 10}.sql.gz`
  const file = path.join(tmp, name)
  const b = gz ? zlib.gzipSync(Buffer.from(buf)) : Buffer.from(buf)
  fs.writeFileSync(file, b)
  return { file, sha: crypto.createHash('sha256').update(b).digest('hex') }
}
function manifest(sha: string, tables = 2): string {
  const f = path.join(tmp, `manifest-${++seq}.txt`)
  fs.writeFileSync(f, `RESULT: PASS\nSHA256: ${sha}\nMANIFEST: ${tables} tables (all CREATE present) · 2 non-empty all with INSERT · 2 rows · Operator=1 Order=1\n`)
  return f
}
function fakeRunner() {
  const st = { imports: 0, calls: 0 }
  const runner = {
    schemaExists: async () => { st.calls++; return true },
    objectCount: async () => { st.calls++; return { tables: 0, routines: 0, events: 0 } },
    listTables: async () => ['Operator', 'Order'],
    countRows: async () => 1,
    markInvalid: async () => {},
    importFile: async () => { st.imports++; return { code: 0, err: '' } },
  }
  return { st, runner }
}
async function run(argv: string[], env: Record<string, string | undefined>, runner: unknown, extra: Record<string, unknown> = {}) {
  const out: string[] = []
  const code = await R.runRestore({ argv, env, runner, out: (l: string) => out.push(l), ...extra })
  return { code: code as number, text: out.join('\n') }
}

describe('R121 — staging-restore.js refuses to start without disk space (nothing created)', () => {
  it('apply: low disk => REFUSED, DATABASE CHANGED: NO, runner never called, no temp directory created', async () => {
    const parent = fs.mkdtempSync(path.join(tmp, 'tp-'))
    const b = backupFile(dump())
    const { st, runner } = fakeRunner()
    const r = await run(['--apply', '--backup', b.file, '--manifest', manifest(b.sha)], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET, GRUBANO_RESTORE_TMPDIR: parent }, runner, { statfs: statfsOf(1 * MIB), floorBytes: 2 * MIB })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/RESULT: REFUSED/)
    expect(r.text).toMatch(/4 disk: not enough free disk space/)
    expect(r.text).toContain('DATABASE CHANGED: NO')
    expect(st.calls).toBe(0)
    expect(st.imports).toBe(0)
    expect(fs.readdirSync(parent)).toEqual([])
  })
  it('expected size = gz size x ratio: 2 x (gz x 12) is the requirement', async () => {
    const b = backupFile(dump({ pad: 20000 }))
    const gzSize = fs.statSync(b.file).size
    const need = Math.max(2 * gzSize * R.RESTORE_EXPANSION_RATIO, 1)
    const low = await run(['--backup', b.file, '--manifest', manifest(b.sha)], ENV_OK, fakeRunner().runner, { statfs: statfsOf(need - 1), floorBytes: 1 })
    expect(low.code).toBe(1)
    expect(low.text).toContain(`${need} required`)
    const ok = await run(['--backup', b.file, '--manifest', manifest(b.sha)], ENV_OK, fakeRunner().runner, { statfs: statfsOf(need), floorBytes: 1 })
    expect(ok.code).toBe(0)
  })
  it('unmeasurable space => REFUSED (fail-closed)', async () => {
    const b = backupFile(dump())
    const r = await run(['--backup', b.file, '--manifest', manifest(b.sha)], ENV_OK, fakeRunner().runner, { statfs: () => { throw new Error('boom') } })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/cannot measure free disk space/)
  })
  it('enough disk => passes (positive control: real statfs, default floor)', async () => {
    const b = backupFile(dump())
    expect((await run(['--backup', b.file, '--manifest', manifest(b.sha)], ENV_OK, fakeRunner().runner)).code).toBe(0)
  })
})

describe('R121 — archive / dump integrity failure cases (refused BEFORE any import)', () => {
  const refused = async (b: { file: string; sha: string }, m: string, extra: string[] = []) => {
    const { st, runner } = fakeRunner()
    const r = await run(['--apply', '--backup', b.file, '--manifest', m, ...extra], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(1)
    expect(st.imports).toBe(0)
    expect(r.text).toContain('DATABASE CHANGED: NO')
    return r.text
  }
  it('zero-byte .gz whose manifest sha matches the empty file', async () => {
    const b = backupFile(Buffer.alloc(0), false)
    expect(b.sha).toBe(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'))
    expect(await refused(b, manifest(b.sha))).toMatch(/gzip|small/)
  })
  it('a valid gzip of non-dump text (large, no header, no trailer)', async () => {
    const b = backupFile('this is not a database dump\n'.repeat(400))
    expect(await refused(b, manifest(b.sha))).toMatch(/trailer|header/)
  })
  it('a valid gzip of non-dump text that DOES carry the trailer line still has no CREATE TABLE / header', async () => {
    const b = backupFile('lorem ipsum\n'.repeat(100) + TRAILER)
    expect(await refused(b, manifest(b.sha))).toMatch(/header|CREATE TABLE/)
  })
  it('dump without the "Database:" header', async () => {
    const b = backupFile(dump({ header: false }))
    expect(await refused(b, manifest(b.sha))).toMatch(/no "-- Host/)
  })
  it('dump whose header names the production database / the target itself', async () => {
    const p = backupFile(dump({ srcDb: 'deyi0010_grubano' }))
    expect(await refused(p, manifest(p.sha))).toMatch(/looks like PRODUCTION/)
    const t = backupFile(dump({ srcDb: TARGET }))
    expect(await refused(t, manifest(t.sha))).toMatch(/is the target itself/)
  })
  it('--source-db: a dump whose header database is not the expected one is refused; the expected one passes', async () => {
    const b = backupFile(dump({ srcDb: 'r120_other_staging' }))
    expect(await refused(b, manifest(b.sha), ['--source-db', 'r120_src_staging'])).toMatch(/not the expected source database/)
    const ok = await run(['--backup', b.file, '--manifest', manifest(b.sha), '--source-db', 'r120_other_staging'], ENV_OK, fakeRunner().runner)
    expect(ok.code).toBe(0)
  })
  it('manifest of ANOTHER file (sha of a different backup)', async () => {
    const a = backupFile(dump({ tables: ['Operator', 'Order'] }))
    const other = backupFile(dump({ tables: ['Operator', 'Order', 'Extra'] }))
    expect(await refused(a, manifest(other.sha, 3))).toMatch(/sha256 mismatch/)
  })
  it('manifest with an ALTERED table count (+1 / -1)', async () => {
    const b = backupFile(dump())
    expect(await refused(b, manifest(b.sha, 3))).toMatch(/manifest says 3 tables but the dump creates 2/)
    expect(await refused(b, manifest(b.sha, 1))).toMatch(/manifest says 1 tables but the dump creates 2/)
  })
  it('manifest whose per-table rows do not add up', async () => {
    const b = backupFile(dump())
    const f = path.join(tmp, `manifest-bad-${++seq}.txt`)
    fs.writeFileSync(f, `SHA256: ${b.sha}\nMANIFEST: 2 tables (all CREATE present) · 2 non-empty all with INSERT · 9 rows · Operator=1 Order=1\n`)
    expect(await refused(b, f)).toMatch(/do not add up/)
  })
  it('truncated dump (trailer missing) with a manifest that matches the truncated file', async () => {
    const b = backupFile(dump({ trailer: false }))
    expect(await refused(b, manifest(b.sha))).toMatch(/truncated dump/)
  })
})

describe('R121 — cleanup safety: only what THIS run created is removed', () => {
  it('restore: pre-existing files/directories next to the work dir are never touched on any failure path', async () => {
    const parent = fs.mkdtempSync(path.join(tmp, 'safe-'))
    const sentinel = path.join(parent, 'restore.sql'); fs.writeFileSync(sentinel, 'MINE-1')
    const cnf = path.join(parent, 'client.cnf'); fs.writeFileSync(cnf, 'MINE-2')
    const lookalike = path.join(parent, 'grubano-restore-keepme'); fs.mkdirSync(lookalike); fs.writeFileSync(path.join(lookalike, 'restore.sql'), 'MINE-3')
    const snapshot = () => JSON.stringify([sentinel, cnf, path.join(lookalike, 'restore.sql')].map((f) => fs.readFileSync(f, 'utf8')))
    const before = snapshot()
    const env = { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET, GRUBANO_RESTORE_TMPDIR: parent }
    const good = backupFile(dump())
    const bad = backupFile(dump({ trailer: false }))
    const failures: Array<[string[], unknown]> = [
      [['--apply', '--backup', bad.file, '--manifest', manifest(bad.sha)], fakeRunner().runner],
      [['--apply', '--backup', good.file, '--manifest', manifest('0'.repeat(64))], fakeRunner().runner],
      [['--apply', '--backup', good.file, '--manifest', manifest(good.sha)], { ...fakeRunner().runner, schemaExists: async () => false }],
      [['--apply', '--backup', good.file, '--manifest', manifest(good.sha)], { ...fakeRunner().runner, importFile: async () => ({ code: 1, err: 'ERROR 1064' }) }],
      [['--apply', '--backup', good.file, '--manifest', manifest(good.sha)], { ...fakeRunner().runner, listTables: async () => { throw new Error('read failed') } }],
    ]
    for (const [argv, runner] of failures) {
      const r = await run(argv, env, runner)
      expect(r.code).toBe(1)
      expect(snapshot()).toBe(before)
    }
    expect(fs.readdirSync(parent).sort()).toEqual(['client.cnf', 'grubano-restore-keepme', 'restore.sql'])
  })
  it('backup: claim/cleanup — a path that existed before the run is never removed; only claimed paths are', () => {
    const pre = path.join(tmp, 'pre-existing.sql'); fs.writeFileSync(pre, 'MINE')
    expect(B.claim(pre)).toBe(false)
    B.cleanup(pre)
    expect(fs.readFileSync(pre, 'utf8')).toBe('MINE')
    const fresh = path.join(tmp, 'fresh.sql')
    expect(B.claim(fresh)).toBe(true)
    fs.writeFileSync(fresh, 'OURS')
    B.cleanup(fresh)
    expect(fs.existsSync(fresh)).toBe(false)
  })
  it("backup: EEXIST on a claimed path releases the claim (a racing run's file is not ours)", () => {
    const racer = path.join(tmp, 'racer.sql.gz')
    expect(B.claim(racer)).toBe(true)
    fs.writeFileSync(racer, 'THEIRS')
    expect(B.isExists(Object.assign(new Error('EEXIST'), { code: 'EEXIST', path: racer }))).toBe(true)
    B.cleanupAll()
    expect(fs.readFileSync(racer, 'utf8')).toBe('THEIRS')
  })
})

// ── staging-backup.js as a REAL process with the fake Prisma / fake mysqldump preload ───────────
function runBackup(env: Record<string, string>, opts: { statfsFree?: number; floor?: number } = {}) {
  const code = opts.statfsFree !== undefined
    ? `require(${JSON.stringify(BACKUP)}).main({ statfs: () => ({ bavail: ${opts.statfsFree}, bsize: 1 }), floorBytes: ${opts.floor ?? 1} })`
    : `require(${JSON.stringify(BACKUP)}).main({})`
  const merged: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: 'mysql://u:pw-DO-NOT-PRINT@127.0.0.1:34124/r120_fake_staging', NEXTAUTH_URL: 'http://localhost:3000', ...env,
  }
  const r = spawnSync(process.execPath, ['-r', PRELOAD, '-e', code], { env: merged, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, text: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

describe('R121 — staging-backup.js (real process, fake Prisma/mysqldump)', () => {
  it('disk too small (expected 100 MiB => needs 200 MiB, 150 MiB free): refused BEFORE any file is created', () => {
    const dir = path.join(tmp, 'bk-low'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_EXPECTED_BYTES: String(100 * MIB) }, { statfsFree: 150 * MIB })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/RESULT: FAIL/)
    expect(r.text).toMatch(/not enough free disk space/)
    expect(r.text).toContain('DATABASE CHANGED: NO')
    expect(fs.readdirSync(dir)).toEqual([])
    expect(r.text).not.toContain('pw-DO-NOT-PRINT')
  })
  it('the same run with enough space passes and leaves exactly one .gz (no .sql, no .cnf)', () => {
    const dir = path.join(tmp, 'bk-ok'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_EXPECTED_BYTES: String(100 * MIB) }, { statfsFree: 200 * MIB })
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/RESULT: PASS/)
    const files = fs.readdirSync(dir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^staging-manual-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.sql\.gz$/)
  })
  it('floor-only: unknown/zero expected size still needs the floor', () => {
    const dir = path.join(tmp, 'bk-floor'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_EXPECTED_BYTES: '0' }, { statfsFree: 5 * MIB, floor: 10 * MIB })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/not enough free disk space/)
  })
  it('mysqldump failure: the files this run created are removed, a pre-existing file in the directory is untouched', () => {
    const dir = path.join(tmp, 'bk-fail'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const mine = path.join(dir, 'staging-old-2020-01-01-00-00-00.sql.gz'); fs.writeFileSync(mine, 'OLD-BACKUP')
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_DUMP_FAIL: '1' })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/mysqldump failed/)
    expect(fs.readdirSync(dir)).toEqual(['staging-old-2020-01-01-00-00-00.sql.gz'])
    expect(fs.readFileSync(mine, 'utf8')).toBe('OLD-BACKUP')
  })
  it('truncated dump: refused, everything this run created removed, the previous backup intact', () => {
    const dir = path.join(tmp, 'bk-trunc'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const mine = path.join(dir, 'staging-old-2020-01-01-00-00-00.sql.gz'); fs.writeFileSync(mine, 'OLD-BACKUP')
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_DUMP_TRUNCATED: '1' })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/truncated dump/)
    expect(fs.readdirSync(dir)).toEqual(['staging-old-2020-01-01-00-00-00.sql.gz'])
  })
  it('pre-existing files at every target path the run can pick are never deleted nor overwritten', () => {
    const dir = path.join(tmp, 'bk-collide'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[:T]/g, '-').replace(/\..+/, '')
    const pre: string[] = []
    for (let i = -2; i <= 25; i++) {
      const st = stampOf(Date.now() + i * 1000)
      for (const f of [`staging-manual-${st}.sql`, `staging-manual-${st}.sql.gz`, `.my-${st}.cnf`]) { const p = path.join(dir, f); if (!fs.existsSync(p)) { fs.writeFileSync(p, 'MINE:' + f); pre.push(p) } }
    }
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/already exists \(never overwritten\)/)
    for (const p of pre) expect(fs.readFileSync(p, 'utf8')).toBe('MINE:' + path.basename(p))
    expect(fs.readdirSync(dir).sort()).toEqual(pre.map((p) => path.basename(p)).sort())
  })
})

describe('R121 — permission assertions (POSIX only; the WSL ext4 proof is recorded in R121_*.txt)', () => {
  const it0 = isPosix ? it : it.skip
  it0('backup: new directory 0700, .gz 0600, credential file 0600 during the dump, no leftover', () => {
    const dir = path.join(tmp, 'bk-perm-new')
    const modeOut = path.join(tmp, 'cnf-mode.txt')
    const prevUmask = process.umask(0o002)
    try {
      const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_CNF_MODE_OUT: modeOut })
      expect(r.code).toBe(0)
      expect((fs.statSync(dir).mode & 0o777).toString(8)).toBe('700')
      const gz = fs.readdirSync(dir)
      expect(gz).toHaveLength(1)
      expect((fs.statSync(path.join(dir, gz[0])).mode & 0o777).toString(8)).toBe('600')
      expect(fs.readFileSync(modeOut, 'utf8')).toBe('600')
    } finally { process.umask(prevUmask) }
  })
  it0('backup: an EXISTING 0755 directory is refused and not chmodded', () => {
    const dir = path.join(tmp, 'bk-perm-755'); fs.mkdirSync(dir, { mode: 0o755 }); fs.chmodSync(dir, 0o755)
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir })
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/backup directory not private/)
    expect((fs.statSync(dir).mode & 0o777).toString(8)).toBe('755')
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it0('restore: the work directory is 0700 and holds only 0600 files while the import runs', async () => {
    const b = backupFile(dump())
    const seen: string[] = []
    const runner = {
      ...fakeRunner().runner,
      importFile: async (sqlPath: string) => {
        const d = path.dirname(sqlPath)
        seen.push('dir=' + (fs.statSync(d).mode & 0o777).toString(8))
        for (const f of fs.readdirSync(d)) seen.push(f + '=' + (fs.statSync(path.join(d, f)).mode & 0o777).toString(8))
        return { code: 0, err: '' }
      },
    }
    const r = await run(['--apply', '--backup', b.file, '--manifest', manifest(b.sha)], { ...ENV_OK, RESTORE_CONFIRM_DB: TARGET }, runner)
    expect(r.code).toBe(0)
    expect(seen).toContain('dir=700')
    expect(seen).toContain('restore.sql=600')
    for (const s of seen) expect(s).toMatch(/=(600|700)$/)
  })
})
