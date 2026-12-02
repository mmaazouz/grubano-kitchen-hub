'use strict'
/* R121 — POSIX permission harness for staging-backup.js / staging-restore.js. TEST-ONLY. Run it on a real POSIX filesystem
   (WSL ext4):   node r120-perms-harness.js <dir containing scripts/server/*.js and tests/helpers/r120-fake-backup-env.js>
   It runs the REAL scripts (fake Prisma / fake mysqldump via the preload, injectable restore runner) under umask 0002 and 0022
   and asserts: new backup dir 0700, .gz 0600, credential file 0600 while mysqldump runs, no .sql/.cnf left, existing 0755 dir
   refused and NOT chmodded, restore work dir 0700 with 0600 files (removed afterwards). Prints one PASS/FAIL line per check. */
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const root = path.resolve(process.argv[2] || '.')
const BACKUP = path.join(root, 'scripts', 'server', 'staging-backup.js')
const RESTORE = path.join(root, 'scripts', 'server', 'staging-restore.js')
const PRELOAD = path.join(root, 'tests', 'helpers', 'r120-fake-backup-env.js')
const R = require(RESTORE)
const tmp = fs.mkdtempSync(path.join(os.homedir(), 'r120-perms-'))
let bad = 0
const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8)
function check(name, ok, detail) { if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')) }

function runBackup(env, umask) {
  const code = `process.umask(${umask}); require(${JSON.stringify(BACKUP)}).main({})`
  return spawnSync(process.execPath, ['-r', PRELOAD, '-e', code], {
    env: { ...process.env, DATABASE_URL: 'mysql://u:pw-DO-NOT-PRINT@127.0.0.1:34124/r120_fake_staging', NEXTAUTH_URL: 'http://localhost:3000', ...env },
    encoding: 'utf8',
  })
}

async function main() {
  console.log('platform=' + process.platform + ' node=' + process.version + ' uid=' + (process.getuid ? process.getuid() : 'n/a') + ' fs-root=' + tmp)
  for (const [label, um] of [['umask 0002', 0o002], ['umask 0022', 0o022]]) {
    const dir = path.join(tmp, 'bk-' + um.toString(8))
    const modeOut = path.join(tmp, 'cnf-' + um.toString(8) + '.txt')
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir, R120_FAKE_CNF_MODE_OUT: modeOut }, um)
    check(`[${label}] backup exit 0 + PASS`, r.status === 0 && /RESULT: PASS/.test(r.stdout), 'exit=' + r.status)
    check(`[${label}] new backup dir is 0700`, mode(dir) === '700', mode(dir))
    const files = fs.readdirSync(dir)
    check(`[${label}] exactly one file left (the .gz)`, files.length === 1 && /\.sql\.gz$/.test(files[0]), files.join(','))
    check(`[${label}] .gz is 0600`, mode(path.join(dir, files[0])) === '600', mode(path.join(dir, files[0])))
    check(`[${label}] credential file was 0600 while mysqldump ran`, fs.readFileSync(modeOut, 'utf8') === '600', fs.readFileSync(modeOut, 'utf8'))
    check(`[${label}] no password in output`, !/pw-DO-NOT-PRINT/.test(r.stdout + r.stderr))
  }
  for (const m of [0o755, 0o750, 0o705, 0o701]) {
    const dir = path.join(tmp, 'exist-' + m.toString(8)); fs.mkdirSync(dir); fs.chmodSync(dir, m)
    const r = runBackup({ GRUBANO_BACKUP_DIR: dir }, 0o022)
    check(`existing dir ${m.toString(8)} refused, not chmodded, nothing written`, r.status === 1 && /not private/.test(r.stdout) && mode(dir) === m.toString(8) && fs.readdirSync(dir).length === 0, 'exit=' + r.status + ' mode=' + mode(dir))
  }
  // restore: work dir + staged files while the import runs
  const text = '-- Host: 127.0.0.1    Database: r120_src_staging\n' + 'CREATE TABLE `A` (`id` int);\nINSERT INTO `A` VALUES (1);\n-- ' + 'x'.repeat(700) + '\n-- Dump ' + 'completed on 2026-12-02 10:00:00\n'
  const gz = zlib.gzipSync(Buffer.from(text))
  const bf = path.join(tmp, 'staging-p-2026-12-02-10-00-00.sql.gz'); fs.writeFileSync(bf, gz)
  const sha = crypto.createHash('sha256').update(gz).digest('hex')
  const mf = path.join(tmp, 'manifest.txt'); fs.writeFileSync(mf, `SHA256: ${sha}\nMANIFEST: 1 tables (all CREATE present) · 1 non-empty all with INSERT · 1 rows · A=1\n`)
  const seen = []
  const runner = {
    schemaExists: async () => true, objectCount: async () => ({ tables: 0, routines: 0, events: 0 }), listTables: async () => ['A'], countRows: async () => 1, markInvalid: async () => {},
    importFile: async (sqlPath) => { const d = path.dirname(sqlPath); seen.push('dir=' + mode(d)); for (const f of fs.readdirSync(d)) seen.push(f + '=' + mode(path.join(d, f))); return { code: 0, err: '' } },
  }
  const parent = path.join(tmp, 'rtmp'); fs.mkdirSync(parent)
  const out = []
  const code = await R.runRestore({
    argv: ['--apply', '--backup', bf, '--manifest', mf], runner, out: (l) => out.push(l),
    env: { DATABASE_URL: 'mysql://u:pw@127.0.0.1:34124/r120_perm_restore', NEXTAUTH_URL: 'http://localhost:3000', RESTORE_CONFIRM_DB: 'r120_perm_restore', GRUBANO_RESTORE_TMPDIR: parent },
  })
  check('restore apply exit 0', code === 0, out.join(' | ').slice(0, 120))
  check('restore work dir is 0700', seen.includes('dir=700'), seen.join(','))
  check('restore staged .sql is 0600', seen.includes('restore.sql=600'), seen.join(','))
  check('restore work dir fully removed afterwards', fs.readdirSync(parent).length === 0)
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(bad === 0 ? 'ALL PASS' : 'FAILURES=' + bad)
  process.exit(bad === 0 ? 0 : 1)
}
main().catch((e) => { console.log('FAIL unexpected ' + e.message); process.exit(1) })
