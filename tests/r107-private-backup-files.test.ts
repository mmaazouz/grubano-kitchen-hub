// R107 — owner-only database dumps (o2switch audit 2026-12-01: several .sql.gz dumps found in 0664,
// one of them a PRODUCTION dump). scripts/server/private-file.js creates exclusively, chmods
// explicitly (the `mode` option alone is filtered by the umask and ignored on an existing path),
// then re-reads the mode. staging-backup.js must route EVERY sensitive write through it.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const pf = require_(path.join(process.cwd(), 'scripts', 'server', 'private-file.js')) as {
  FILE_MODE: number
  DIR_MODE: number
  ensurePrivateDir: (dir: string, o?: { fs?: unknown; platform?: string; getuid?: () => number }) => 'created' | 'existing'
  writePrivateFile: (p: string, data: string | Buffer, o?: { fs?: unknown; platform?: string }) => void
  openPrivateFile: (p: string, o?: { fs?: unknown; platform?: string }) => number
}
const POSIX = process.platform !== 'win32'
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'r107-private-'))

/** Minimal fake fs recording calls; `modeAfterChmod` simulates what stat() returns. */
function fakeFs(modeAfterChmod: number | null, statMode = 0o100664) {
  const calls: string[] = []
  let mode = statMode
  return {
    calls,
    fs: {
      mkdirSync: (p: string, o: { mode: number }) => { calls.push(`mkdir ${p} ${o.mode.toString(8)}`) },
      writeFileSync: (p: string, _d: unknown, o: { mode: number; flag: string }) => { calls.push(`write ${p} ${o.mode.toString(8)} ${o.flag}`) },
      openSync: (p: string, flag: string, m: number) => { calls.push(`open ${p} ${flag} ${m.toString(8)}`); return 42 },
      chmodSync: (p: string, m: number) => { calls.push(`chmod ${p} ${m.toString(8)}`); if (modeAfterChmod !== null) mode = modeAfterChmod },
      fchmodSync: (fd: number, m: number) => { calls.push(`fchmod ${fd} ${m.toString(8)}`); if (modeAfterChmod !== null) mode = modeAfterChmod },
      closeSync: (fd: number) => { calls.push(`close ${fd}`) },
      statSync: () => ({ mode }),
      lstatSync: () => { const e = Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); throw e },
    },
  }
}

describe('R107 private-file helper', () => {
  it('constants are 0600 / 0700', () => {
    expect(pf.FILE_MODE).toBe(0o600)
    expect(pf.DIR_MODE).toBe(0o700)
  })

  it('writePrivateFile creates exclusively (refuses an existing path, content untouched)', () => {
    const d = tmp(); const p = path.join(d, 'a.sql.gz')
    pf.writePrivateFile(p, 'one')
    expect(() => pf.writePrivateFile(p, 'two')).toThrow(/EEXIST/)
    expect(fs.readFileSync(p, 'utf8')).toBe('one')
    if (POSIX) expect(fs.statSync(p).mode & 0o777).toBe(0o600)
    fs.rmSync(d, { recursive: true, force: true })
  })

  it('openPrivateFile creates exclusively and returns a writable fd', () => {
    const d = tmp(); const p = path.join(d, 'a.sql')
    const fd = pf.openPrivateFile(p)
    fs.writeSync(fd, 'dump'); fs.closeSync(fd)
    expect(fs.readFileSync(p, 'utf8')).toBe('dump')
    expect(() => pf.openPrivateFile(p)).toThrow(/EEXIST/)
    if (POSIX) expect(fs.statSync(p).mode & 0o777).toBe(0o600)
    fs.rmSync(d, { recursive: true, force: true })
  })

  it('ensurePrivateDir creates a NEW directory 0700', () => {
    const d = tmp(); const sub = path.join(d, 'bk', 'nested')
    expect(pf.ensurePrivateDir(sub)).toBe('created')
    if (POSIX) expect(fs.statSync(sub).mode & 0o777).toBe(0o700)
    fs.rmSync(d, { recursive: true, force: true })
  })

  it('ensurePrivateDir NEVER chmods an existing directory (could be $HOME / an app root)', () => {
    const d = tmp(); const sub = path.join(d, 'shared')
    fs.mkdirSync(sub); if (POSIX) fs.chmodSync(sub, 0o775)
    if (POSIX) {
      expect(() => pf.ensurePrivateDir(sub)).toThrow(/mode 775 .*not changed/)
      expect(fs.statSync(sub).mode & 0o777).toBe(0o775)
    } else {
      expect(pf.ensurePrivateDir(sub)).toBe('existing')
    }
    fs.rmSync(d, { recursive: true, force: true })
  })

  it('POSIX: explicit chmod after create, whatever the umask (simulated linux)', () => {
    const f = fakeFs(0o100600)
    pf.writePrivateFile('/b/x.gz', 'z', { fs: f.fs, platform: 'linux' })
    expect(f.calls).toEqual(['write /b/x.gz 600 wx', 'chmod /b/x.gz 600'])
    const g = fakeFs(0o100600)
    expect(pf.openPrivateFile('/b/x.sql', { fs: g.fs, platform: 'linux' })).toBe(42)
    expect(g.calls).toEqual(['open /b/x.sql wx 600', 'fchmod 42 600'])
    const h = fakeFs(0o40700, 0o40775) // lstat → ENOENT: new directory
    expect(pf.ensurePrivateDir('/b', { fs: h.fs, platform: 'linux' })).toBe('created')
    expect(h.calls).toEqual(['mkdir /b 700', 'chmod /b 700'])
  })

  const existing = (mode: number, extra: Partial<{ uid: number; symlink: boolean; dir: boolean }> = {}) => {
    const f = fakeFs(null, mode)
    ;(f.fs as Record<string, unknown>).lstatSync = () => ({
      mode, uid: extra.uid ?? 1000,
      isSymbolicLink: () => !!extra.symlink, isDirectory: () => extra.dir ?? true,
    })
    return f
  }
  it('POSIX existing directory: accepted only if real, owned and 0700 — and never chmodded', () => {
    const ok = existing(0o40700)
    expect(pf.ensurePrivateDir('/b', { fs: ok.fs, platform: 'linux', getuid: () => 1000 })).toBe('existing')
    expect(ok.calls).toEqual([])
    const open = existing(0o40775)
    expect(() => pf.ensurePrivateDir('/home/u', { fs: open.fs, platform: 'linux', getuid: () => 1000 })).toThrow(/mode 775/)
    expect(open.calls).toEqual([]) // no chmod, no mkdir
    const home = existing(0o40711)
    expect(() => pf.ensurePrivateDir('/home/u', { fs: home.fs, platform: 'linux', getuid: () => 1000 })).toThrow(/mode 711/)
    expect(home.calls).toEqual([])
    const other = existing(0o40700, { uid: 0 })
    expect(() => pf.ensurePrivateDir('/b', { fs: other.fs, platform: 'linux', getuid: () => 1000 })).toThrow(/not owned/)
    const link = existing(0o40700, { symlink: true })
    expect(() => pf.ensurePrivateDir('/b', { fs: link.fs, platform: 'linux', getuid: () => 1000 })).toThrow(/not a real directory/)
    const file = existing(0o100600, { dir: false })
    expect(() => pf.ensurePrivateDir('/b', { fs: file.fs, platform: 'linux', getuid: () => 1000 })).toThrow(/not a real directory/)
  })

  it('POSIX: refuses when the mode is still group/other-readable after chmod (fail closed)', () => {
    const f = fakeFs(null) // chmod has no effect → stat still 0664
    expect(() => pf.writePrivateFile('/b/x.gz', 'z', { fs: f.fs, platform: 'linux' })).toThrow(/mode 664/)
    const g = fakeFs(null)
    expect(() => pf.openPrivateFile('/b/x.sql', { fs: g.fs, platform: 'linux' })).toThrow(/mode 664/)
    expect(g.calls).toContain('close 42') // no fd leak on refusal
    const h = fakeFs(null, 0o40775) // new dir whose chmod did not take
    expect(() => pf.ensurePrivateDir('/b', { fs: h.fs, platform: 'linux' })).toThrow(/mode 775/)
  })

  it('win32: no chmod / stat check, exclusivity only', () => {
    const f = fakeFs(null)
    pf.writePrivateFile('C:/b/x.gz', 'z', { fs: f.fs, platform: 'win32' })
    expect(f.calls).toEqual(['write C:/b/x.gz 600 wx'])
  })
})

describe('R107 staging-backup.js routes every sensitive write through private-file', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'scripts', 'server', 'staging-backup.js'), 'utf8')
  it('uses the helpers for the directory, the .cnf, the .sql and the .gz', () => {
    expect(src).toContain("require('./private-file')")
    expect(src).toMatch(/ensurePrivateDir\(BACKUP_DIR\)/)
    expect(src).toMatch(/writePrivateFile\(cnfPath,/)
    expect(src).toMatch(/sqlFd = openPrivateFile\(sqlPath\)/)
    expect(src).toMatch(/writePrivateFile\(gzPath, gz\)/)
  })
  it('no raw umask-dependent write remains for those paths', () => {
    expect(src).not.toMatch(/fs\.writeFileSync\((gzPath|cnfPath|sqlPath)/)
    expect(src).not.toMatch(/fs\.openSync\(sqlPath/)
    expect(src).not.toMatch(/fs\.mkdirSync\(BACKUP_DIR/)
  })
  it('EEXIST on cnf/sql/gz never deletes the file of another run (return before cleanup of that path)', () => {
    const flat = src.replace(/\s+/g, ' ')
    // cnf: EEXIST returns BEFORE cleanup(cnfPath)
    expect(flat).toContain("if (isExists(e)) return fail('4 backup: target file already exists (never overwritten): ' + cnfPath, 'retry in a second') cleanup(cnfPath)")
    // sql: only OUR cnf is removed, then EEXIST returns BEFORE cleanup(sqlPath)
    expect(flat).toContain("cleanup(cnfPath) // ours (created above) if (isExists(e)) return fail('4 backup: target file already exists (never overwritten): ' + sqlPath, 'retry in a second') cleanup(sqlPath)")
    // gz: only OUR .sql is removed, then EEXIST returns BEFORE cleanup(gzPath)
    expect(flat).toContain("cleanup(sqlPath) // ours if (isExists(e)) return fail('5 verify: target file already exists (never overwritten): ' + gzPath, 'retry in a second') cleanup(gzPath)")
  })
  it('the mysqldump fd is closed on every path', () => {
    expect(src).toMatch(/finally \{\s*if \(sqlFd !== null\) \{ try \{ fs\.closeSync\(sqlFd\) \} catch \{\} \}\s*cleanup\(cnfPath\)/)
  })
  it('private-file.js ships with the CI artefact (scripts/server/*.js is copied)', () => {
    const wf = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'deploy-staging.yml'), 'utf8')
    expect(wf).toContain('cp scripts/server/*.js deploy-temp/scripts/server/')
  })
})
