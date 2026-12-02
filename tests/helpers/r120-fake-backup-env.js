'use strict'
/* R120 — TEST-ONLY preload (node -r) for scripts/server/staging-backup.js: a fake @prisma/client (12 tables, 1 row each) and a fake
   mysqldump (writes a complete synthetic dump to the fd the script gave it). It lets the REAL script — real fs, real private-file,
   real verification — run on any machine without a database (Windows, WSL ext4 for the POSIX permission proof). Never imported by the app. */
const Module = require('module')
const fs = require('fs')
const cp = require('child_process')

const TABLES = Array.from({ length: 12 }, (_, i) => 'T' + String(i + 1).padStart(2, '0'))
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === '@prisma/client') {
    return {
      PrismaClient: class {
        async $queryRawUnsafe(sql) {
          if (/TABLE_TYPE/.test(sql)) return TABLES.map((t) => ({ t }))
          if (/SUM\(DATA_LENGTH/.test(sql)) return [{ b: String(process.env.R120_FAKE_EXPECTED_BYTES || '1000') }]
          if (/COUNT\(\*\)/.test(sql)) return [{ n: 1n }]
          throw new Error('fake prisma: unexpected query')
        }
        async $disconnect() {}
      },
    }
  }
  return origLoad.call(this, request, ...rest)
}

const origExec = cp.execFileSync
cp.execFileSync = function (file, args, opts) {
  if (Array.isArray(args) && args.some((a) => String(a).startsWith('--defaults-extra-file='))) {
    if (process.env.R120_FAKE_DUMP_FAIL === '1') throw new Error('mysqldump: simulated failure')
    const cnf = String(args.find((a) => String(a).startsWith('--defaults-extra-file='))).split('=').slice(1).join('=')
    if (!fs.existsSync(cnf)) throw new Error('fake mysqldump: credential file missing')
    if (process.env.R120_FAKE_CNF_MODE_OUT) fs.writeFileSync(process.env.R120_FAKE_CNF_MODE_OUT, (fs.statSync(cnf).mode & 0o777).toString(8))
    const fd = opts && opts.stdio && opts.stdio[1]
    let s = '-- MariaDB dump 10.19  Distrib 11.4.13-MariaDB, for Linux (x86_64)\n--\n-- Host: 127.0.0.1    Database: r120_fake_staging\n-- ----\n'
    for (const t of TABLES) s += 'CREATE TABLE `' + t + '` (\n  `id` varchar(191) NOT NULL\n) ENGINE=InnoDB;\nINSERT INTO `' + t + "` VALUES ('x');\n"
    s += '-- padding ' + 'x'.repeat(700) + '\n'
    if (process.env.R120_FAKE_DUMP_TRUNCATED !== '1') s += '-- Dump ' + 'completed on 2026-12-02 10:00:00\n'
    fs.writeSync(fd, s)
    return Buffer.alloc(0)
  }
  return origExec.apply(this, arguments)
}
