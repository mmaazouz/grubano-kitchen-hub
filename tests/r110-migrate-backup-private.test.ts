// R110 — phase1-staging-migrate.js and dprime-staging-migrate.js wrote their customer database dump
// with the process umask (0664 on o2switch, umask 0002): the .sql while it was being dumped, the .gz
// afterwards, in a directory created with the default mode. R107 fixed staging-backup.js through
// scripts/server/private-file.js; both migration operators must use the same helpers.
// Windows has no POSIX modes: the behavioural block is skipped there and proven in WSL/Linux (see
// grubano-private-reports/R110_PERMS_*.txt); the source pins below run everywhere.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const SERVER = path.join(process.cwd(), 'scripts', 'server')
const OPS = [
  { name: 'phase1-staging-migrate.js', dirVar: 'PHASE1_BACKUP_DIR' },
  { name: 'dprime-staging-migrate.js', dirVar: 'DPRIME_BACKUP_DIR' },
] as const
const code = (f: string) => fs.readFileSync(path.join(SERVER, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const POSIX = process.platform !== 'win32'

describe('R110 — migration operators route every sensitive write through private-file.js (source pins)', () => {
  for (const { name } of OPS) {
    it(`${name}: no default-mode write of the dump, the .gz, the cnf or the backup dir`, () => {
      const src = code(name)
      expect(src).toMatch(/require\('\.\/private-file'\)/)
      expect(src).toMatch(/ensurePrivateDir\(BACKUP_DIR\)/)
      expect(src).toMatch(/writePrivateFile\(cnfPath,/)
      expect(src).toMatch(/sqlFd = openPrivateFile\(sqlPath\)/)
      expect(src).toMatch(/writePrivateFile\(gzPath, gz\)/)
      expect(src).toMatch(/stdio: \['ignore', sqlFd, 'pipe'\]/)
      // the old shapes must be gone
      expect(src).not.toMatch(/fs\.writeFileSync\(/)
      expect(src).not.toMatch(/fs\.openSync\(/)
      expect(src).not.toMatch(/fs\.mkdirSync\(BACKUP_DIR/)
      // the fd is closed on every path, and a partial dump is not left behind
      expect(src).toMatch(/closeSync\(sqlFd\)/)
    })
  }
})

describe.skipIf(!POSIX)('R110 — POSIX modes with umask 0002 (fake mysqldump, fake database)', () => {
  const stubClient = [
    'class PrismaClient {',
    '  constructor() { return new Proxy(this, { get: (t, k) => (k in t ? t[k] : { count: async () => 0 }) }) }',
    '  async $queryRawUnsafe(sql) {',
    "    if (/SELECT TABLE_NAME FROM information_schema[.]TABLES/.test(sql)) return [{ TABLE_NAME: 'Claim' }, { TABLE_NAME: 'Order' }]",
    '    if (/COUNT[(][*][)]/.test(sql)) return [{ n: 2 }]',
    '    return []',
    '  }',
    '  async $executeRawUnsafe() { return 0 }',
    '  async $disconnect() {}',
    '}',
    'module.exports = { PrismaClient }',
    '',
  ].join('\n')
  // Fake mysqldump: records the mode of the directory and of ITS STDOUT (the .sql) while it runs.
  const fakeDump = [
    '#!/bin/sh',
    'for a in "$@"; do case "$a" in --defaults-extra-file=*) CNF="${a#*=}";; esac; done',
    'SQLM=$(stat -L -c %a /proc/$$/fd/1)',
    'echo "dir=$(stat -c %a "$(dirname "$CNF")") sql=$SQLM" >> "$R110_LOG"',
    'if [ "$R110_MODE" = fail ]; then echo partial; exit 2; fi',
    "echo 'CREATE TABLE `Claim` (id int);'",
    "echo 'CREATE TABLE `Order` (id int);'",
    'i=0; while [ $i -lt 20 ]; do echo "INSERT INTO x VALUES ($i,padding padding padding padding padding);"; i=$((i+1)); done',
    "echo '-- Dump completed on 2026-12-01'",
    '',
  ].join('\n')
  function world() {
    const w = fs.mkdtempSync(path.join(os.tmpdir(), 'r110-'))
    fs.mkdirSync(path.join(w, 'scripts', 'server'), { recursive: true })
    fs.mkdirSync(path.join(w, 'node_modules', '@prisma', 'client'), { recursive: true })
    fs.writeFileSync(path.join(w, 'package.json'), '{"type":"commonjs"}')
    fs.writeFileSync(path.join(w, 'node_modules', '@prisma', 'client', 'index.js'), stubClient)
    for (const f of ['phase1-staging-migrate.js', 'dprime-staging-migrate.js', 'private-file.js']) fs.copyFileSync(path.join(SERVER, f), path.join(w, 'scripts', 'server', f))
    fs.writeFileSync(path.join(w, 'dump.sh'), fakeDump, { mode: 0o755 })
    return w
  }
  const modeOf = (p: string) => (fs.statSync(p).mode & 0o777).toString(8)
  function run(w: string, op: (typeof OPS)[number], mode: string, existingDir?: number) {
    const b = path.join(w, `bk-${mode}`)
    if (existingDir !== undefined) { fs.mkdirSync(b); fs.chmodSync(b, existingDir) }
    const log = path.join(w, `log-${mode}`)
    const r = spawnSync('sh', ['-c', `umask 0002; exec "${process.execPath}" "${path.join(w, 'scripts', 'server', op.name)}"`], {
      cwd: w, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env.PATH ?? '', HOME: w, R110_LOG: log, R110_MODE: mode, DPRIME_APP_ROOT: w,
        DATABASE_URL: 'mysql://u:pw@127.0.0.1:3306/fake_staging', NEXTAUTH_URL: 'https://app.grubano.com',
        MYSQLDUMP_BIN: path.join(w, 'dump.sh'), [op.dirVar]: b } as unknown as NodeJS.ProcessEnv,
    })
    return { out: (r.stdout ?? '') + (r.stderr ?? ''), b, log }
  }

  for (const op of OPS) {
    it(`${op.name}: new dir 0700, cnf/sql during the dump 0600, .gz 0600`, () => {
      const w = world(); const r = run(w, op, 'ok')
      expect(r.out).toMatch(/backup: .*\.sql\.gz/)
      expect(modeOf(r.b)).toBe('700')
      expect(fs.readFileSync(r.log, 'utf8')).toMatch(/dir=700 sql=600/)
      const files = fs.readdirSync(r.b)
      expect(files.filter((f) => f.endsWith('.sql.gz'))).toHaveLength(1)
      for (const f of files) expect(modeOf(path.join(r.b, f)), f).toBe('600')
      expect(files.filter((f) => f.endsWith('.cnf') || f.endsWith('.sql'))).toEqual([])
      fs.rmSync(w, { recursive: true, force: true })
    })
    it(`${op.name}: mysqldump failing mid-way leaves no cnf and no partial dump, dir stays 0700`, () => {
      const w = world(); const r = run(w, op, 'fail')
      expect(r.out).toMatch(/mysqldump failed/)
      expect(modeOf(r.b)).toBe('700')
      expect(fs.readdirSync(r.b)).toEqual([])
      fs.rmSync(w, { recursive: true, force: true })
    })
    it(`${op.name}: an existing group/world-readable backup dir is refused, not chmodded, nothing written`, () => {
      const w = world(); const r = run(w, op, 'ok', 0o755)
      expect(r.out).toMatch(/backup directory not private/)
      expect(modeOf(r.b)).toBe('755')
      expect(fs.readdirSync(r.b)).toEqual([])
      fs.rmSync(w, { recursive: true, force: true })
    })
  }
})
