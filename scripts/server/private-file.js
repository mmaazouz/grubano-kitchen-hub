'use strict'
// R107 — owner-only files for database dumps and credential files.
//
// Why: staging-backup.js wrote the .sql and the .gz with the process umask (0664 observed on
// o2switch for several dumps, one of them a PRODUCTION dump) and created its directory without a
// mode. A `mode` option alone is not enough: it is filtered by the umask and only applies when the
// file is CREATED. Each helper therefore (1) creates EXCLUSIVELY (flag 'wx' / 'wx' open — never
// reuses or truncates an existing path, which also closes the existsSync→write race), then
// (2) chmods explicitly, then (3) re-reads the mode and refuses group/other bits (POSIX only:
// Windows has no POSIX modes, the check is skipped there and only exclusivity applies).

const FILE_MODE = 0o600
const DIR_MODE = 0o700

function isPosix(platform) { return platform !== 'win32' }

function assertPrivate(fs, p, platform, want) {
  if (!isPosix(platform)) return
  const bits = fs.statSync(p).mode & 0o777
  if (bits & 0o077) {
    throw new Error(`private-file: ${p} has mode ${bits.toString(8)} (expected ${want.toString(8)})`)
  }
}

/**
 * A NEW directory is created 0700 (and chmodded, umask-proof). An EXISTING path is NEVER chmodded —
 * it could be $HOME or an app root, and removing the "other" execute bit there takes the sites
 * down — it must already be a real directory (not a symlink), owned by the current user, with no
 * group/other bits; otherwise this throws and the caller refuses. Returns 'created' | 'existing'.
 */
function ensurePrivateDir(dir, { fs = require('fs'), platform = process.platform, getuid = process.getuid } = {}) {
  let st = null
  try { st = fs.lstatSync(dir) } catch (e) { if (!e || e.code !== 'ENOENT') throw e }
  if (st === null) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    if (isPosix(platform)) fs.chmodSync(dir, DIR_MODE)
    assertPrivate(fs, dir, platform, DIR_MODE)
    return 'created'
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`private-file: ${dir} is not a real directory (symlink or file) — refusing`)
  }
  if (!isPosix(platform)) return 'existing'
  if (typeof getuid === 'function' && st.uid !== getuid()) {
    throw new Error(`private-file: ${dir} is not owned by the current user — refusing`)
  }
  const bits = st.mode & 0o777
  if (bits & 0o077) {
    throw new Error(`private-file: existing ${dir} has mode ${bits.toString(8)} (expected 700) — not changed; chmod 700 it yourself if it is a dedicated backup directory`)
  }
  return 'existing'
}

/** Write a NEW file (refuses an existing path) with mode 0600. */
function writePrivateFile(p, data, { fs = require('fs'), platform = process.platform } = {}) {
  fs.writeFileSync(p, data, { mode: FILE_MODE, flag: 'wx' })
  if (isPosix(platform)) fs.chmodSync(p, FILE_MODE)
  assertPrivate(fs, p, platform, FILE_MODE)
}

/** Open a NEW file for writing (refuses an existing path) with mode 0600; returns the fd. */
function openPrivateFile(p, { fs = require('fs'), platform = process.platform } = {}) {
  const fd = fs.openSync(p, 'wx', FILE_MODE)
  try {
    if (isPosix(platform)) fs.fchmodSync(fd, FILE_MODE)
    assertPrivate(fs, p, platform, FILE_MODE)
  } catch (e) {
    try { fs.closeSync(fd) } catch { /* ignore */ }
    throw e
  }
  return fd
}

module.exports = { FILE_MODE, DIR_MODE, ensurePrivateDir, writePrivateFile, openPrivateFile }
