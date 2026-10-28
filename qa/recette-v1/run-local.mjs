#!/usr/bin/env node
// ── RECETTE V1 — LOCAL RUNNER: EXECUTES THE TESTS OF THE MATRIX AND WRITES THE PASS/FAIL TABLE ───────
//
// Reads qa/recette-v1/matrix.json, runs (vitest, no network, no database) every test file the cases
// reference, in small batches to stay within the memory of a laptop, and writes:
//   out/recette-local-<sha>.json   machine-readable result per file and per case
//   out/recette-local-<sha>.md     the PASS/FAIL matrix (local · live · human columns)
// A probe report from probe-live.mjs can be merged with --probe <file.json>.
//
// A case is PASS locally only if EVERY file it names exists, loaded, ran at least one test and had no
// failure: a missing or empty file is a FAIL, never a silent skip. A case that depends on a commit not
// contained in HEAD (`requiresCommit`) is reported PASS* with the reason.
//
// Usage:
//   node qa/recette-v1/run-local.mjs                     all cases
//   node qa/recette-v1/run-local.mjs --case R-S2,R-K1    some cases
//   node qa/recette-v1/run-local.mjs --dry-run           list the files and batches, run nothing
//   node qa/recette-v1/run-local.mjs --probe qa/recette-v1/out/probe-….json
//   options: --batch <n> (files per vitest run, default 8) · --max-forks <n> (default 2) · --out <dir>
// Exit code: 0 no local FAIL · 1 at least one FAIL · 2 usage error.

import { spawnSync, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

export function loadMatrix(file = path.join(HERE, 'matrix.json')) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

const norm = (p) => p.split(path.sep).join('/')

/** Parse a vitest JSON report into { [repoRelativeFile]: { passed, failed, skipped, error } }. */
export function parseVitestJson(report, root = ROOT) {
  const out = {}
  for (const tr of report?.testResults ?? []) {
    const rel = norm(path.relative(root, path.resolve(tr.name)))
    const a = tr.assertionResults ?? []
    out[rel] = {
      passed: a.filter((x) => x.status === 'passed').length,
      failed: a.filter((x) => x.status === 'failed').length,
      skipped: a.filter((x) => x.status === 'skipped' || x.status === 'pending' || x.status === 'todo').length,
      error: tr.status === 'failed' && a.every((x) => x.status !== 'failed') ? (tr.message || 'suite en erreur') : null,
      failures: a.filter((x) => x.status === 'failed').map((x) => x.fullName).slice(0, 5),
    }
  }
  return out
}

const WORST = ['FAIL', 'WARN', 'INFO', 'PASS']
const worst = (statuses) => statuses.reduce((w, s) => (WORST.indexOf(s) < WORST.indexOf(w) ? s : w), 'PASS')

/**
 * Pure assembly of the matrix. `files` = parseVitestJson output (possibly merged), `exists(file)` tells
 * whether a referenced file is on disk, `ancestor(sha)` whether HEAD contains a commit, `probe` = an
 * optional probe-live report.
 * @param {{ cases: any[] }} matrix
 * @param {{ files: Record<string, any>, exists: (f: string) => boolean, ancestor: (sha: string) => boolean,
 *   probe?: { origin?: string, results: Array<{ id: string, cases: string[], status: string }> } | null,
 *   selected?: string[] | null }} ctx
 */
export function buildMatrix(matrix, { files, exists, ancestor, probe = null, selected = null }) {
  const rows = []
  for (const c of matrix.cases) {
    if (selected && !selected.includes(c.id)) continue
    let local = 'N/A', localNote = null
    if (c.tests.length) {
      const problems = []
      for (const f of c.tests) {
        const r = files[f]
        if (!exists(f)) problems.push(`${f} absent`)
        else if (!r) problems.push(`${f} non exécuté`)
        else if (r.error) problems.push(`${f} : ${r.error}`)
        else if (r.failed > 0) problems.push(`${f} : ${r.failed} échec(s)`)
        else if (r.passed === 0) problems.push(`${f} : 0 test exécuté`)
      }
      if (problems.length) { local = 'FAIL'; localNote = problems.join(' ; ') }
      else if (c.requiresCommit && !ancestor(c.requiresCommit)) { local = 'PASS*'; localNote = `${c.requiresCommit} absent de HEAD : couverture du correctif à confirmer sur la branche intégrée` }
      else local = 'PASS'
    }
    let live = 'N/A'
    if (c.probes.length) {
      if (!probe) live = 'À FAIRE'
      else {
        const hits = probe.results.filter((r) => c.probes.includes(r.id) && r.cases.includes(c.id))
        live = hits.length ? worst(hits.map((r) => r.status)) : 'NON SONDÉ'
      }
    }
    const needsHuman = c.modes.includes('human') || c.modes.includes('decision')
    const human = needsHuman ? (c.decision ? `À FAIRE (${c.decision})` : 'À FAIRE') : 'N/A'
    const verdict = local === 'FAIL' || live === 'FAIL' ? 'FAIL'
      : needsHuman || live === 'À FAIRE' || live === 'WARN' || live === 'INFO' || live === 'NON SONDÉ' || local === 'PASS*' ? 'PARTIEL'
        : 'PASS'
    rows.push({ id: c.id, block: c.block, title: c.title, local, localNote, live, human, verdict,
      evidence: c.evidence, failSeverity: c.failSeverity, gap: c.gap ?? null, tests: c.tests })
  }
  return rows
}

export function renderMatrixMarkdown({ rows, files, git, startedAt, probeOrigin }) {
  const esc = (x) => String(x ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const count = (k, v) => rows.filter((r) => r[k] === v).length
  const fileRows = Object.entries(files).sort(([a], [b]) => a.localeCompare(b))
  const lines = [
    `# Matrice de recette V1 — ${git.short}${git.dirty ? ' (arbre modifié)' : ''}`,
    '',
    `- Exécution locale : ${startedAt} · HEAD ${git.sha} (${git.branch})`,
    `- Sonde live : ${probeOrigin ?? 'non fournie (colonne « Live » = À FAIRE)'}`,
    `- Cas : ${rows.length} · local PASS ${count('local', 'PASS') + count('local', 'PASS*')} / FAIL ${count('local', 'FAIL')} / sans test ${count('local', 'N/A')} · verdict PASS ${count('verdict', 'PASS')} / PARTIEL ${count('verdict', 'PARTIEL')} / FAIL ${count('verdict', 'FAIL')}`,
    '',
    '| Cas | Bloc | Contrôle | Local | Live | Humain | Verdict | Preuve attendue | Gravité si échec |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.id} | ${r.block} | ${esc(r.title)} | ${r.local}${r.localNote ? ` — ${esc(r.localNote)}` : ''} | ${r.live} | ${r.human} | ${r.verdict} | ${esc(r.evidence)} | ${r.failSeverity} |`),
    '',
    '## Fichiers de test exécutés',
    '',
    '| Fichier | Réussis | Échecs | Ignorés | Erreur |',
    '|---|---|---|---|---|',
    ...fileRows.map(([f, r]) => `| ${f} | ${r.passed} | ${r.failed} | ${r.skipped} | ${esc(r.error ?? '')} |`),
    '',
  ]
  const gaps = rows.filter((r) => r.gap)
  if (gaps.length) lines.push('## Trous connus', '', ...gaps.map((r) => `- ${r.id} : ${r.gap}`), '')
  return lines.join('\n')
}

function git(args) {
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
}
function isAncestor(sha) {
  try { execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: ROOT, stdio: 'ignore' }); return true } catch { return false }
}

function parseArgs(argv) {
  const a = { cases: null, batch: 8, maxForks: 2, dryRun: false, probe: null, out: path.join(HERE, 'out') }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--case') a.cases = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (k === '--batch') a.batch = Math.max(1, parseInt(argv[++i], 10) || 8)
    else if (k === '--max-forks') a.maxForks = Math.max(1, parseInt(argv[++i], 10) || 2)
    else if (k === '--dry-run') a.dryRun = true
    else if (k === '--probe') a.probe = path.resolve(argv[++i])
    else if (k === '--out') a.out = path.resolve(argv[++i])
    else if (k === '--help' || k === '-h') a.help = true
    else throw new Error(`option inconnue : ${k}`)
  }
  return a
}

function runBatch(files, maxForks) {
  const tmp = path.join(os.tmpdir(), `recette-v1-vitest-${process.pid}-${Date.now()}.json`)
  const vitest = path.join(ROOT, 'node_modules/vitest/vitest.mjs')
  const r = spawnSync(process.execPath, [
    vitest, 'run', ...files, '--reporter=json', `--outputFile=${tmp}`,
    '--pool=forks', `--poolOptions.forks.maxForks=${maxForks}`, '--poolOptions.forks.minForks=1',
  ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } })
  let parsed = {}
  if (existsSync(tmp)) {
    try { parsed = parseVitestJson(JSON.parse(readFileSync(tmp, 'utf8'))) } finally { rmSync(tmp, { force: true }) }
  }
  for (const f of files) {
    if (!parsed[f]) parsed[f] = { passed: 0, failed: 0, skipped: 0, error: `aucun résultat (vitest exit ${r.status}) ${String(r.stderr ?? '').split('\n').filter(Boolean).slice(-2).join(' / ')}`.trim(), failures: [] }
  }
  return parsed
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) { console.error(String(e.message)); process.exit(2) }
  if (args.help) {
    console.log('Usage : node qa/recette-v1/run-local.mjs [--case R-S2,R-K1] [--dry-run] [--probe <rapport.json>] [--batch 8] [--max-forks 2] [--out <dossier>]')
    process.exit(0)
  }
  const matrix = loadMatrix()
  const known = new Set(matrix.cases.map((c) => c.id))
  if (args.cases) for (const id of args.cases) if (!known.has(id)) { console.error(`cas inconnu : ${id}`); process.exit(2) }
  const cases = matrix.cases.filter((c) => !args.cases || args.cases.includes(c.id))
  const allFiles = [...new Set(cases.flatMap((c) => c.tests))].sort()
  const present = allFiles.filter((f) => existsSync(path.join(ROOT, f)))
  const batches = []
  for (let i = 0; i < present.length; i += args.batch) batches.push(present.slice(i, i + args.batch))

  const gitInfo = {
    sha: git(['rev-parse', 'HEAD']) ?? 'unknown',
    short: git(['rev-parse', '--short=8', 'HEAD']) ?? 'unknown',
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'unknown',
    dirty: (git(['status', '--porcelain']) ?? '') !== '',
  }
  console.log(`Recette V1 — ${cases.length} cas, ${allFiles.length} fichiers (${allFiles.length - present.length} absents), ${batches.length} lots, HEAD ${gitInfo.short}`)
  if (args.dryRun) {
    batches.forEach((b, i) => console.log(`lot ${i + 1} : ${b.join(' ')}`))
    for (const f of allFiles) if (!present.includes(f)) console.log(`ABSENT : ${f}`)
    process.exit(0)
  }

  const startedAt = new Date().toISOString()
  const files = {}
  for (const [i, b] of batches.entries()) {
    process.stdout.write(`lot ${i + 1}/${batches.length} (${b.length} fichiers)… `)
    const res = runBatch(b, args.maxForks)
    Object.assign(files, res)
    const failed = b.filter((f) => res[f].failed || res[f].error)
    console.log(failed.length ? `ÉCHEC : ${failed.join(', ')}` : 'ok')
  }
  const probe = args.probe ? JSON.parse(readFileSync(args.probe, 'utf8')) : null
  const rows = buildMatrix(matrix, {
    files, exists: (f) => existsSync(path.join(ROOT, f)), ancestor: isAncestor, probe, selected: args.cases,
  })
  mkdirSync(args.out, { recursive: true })
  const base = path.join(args.out, `recette-local-${gitInfo.short}`)
  const result = { startedAt, finishedAt: new Date().toISOString(), git: gitInfo, probeOrigin: probe?.origin ?? null, files, rows }
  writeFileSync(`${base}.json`, JSON.stringify(result, null, 2) + '\n')
  const md = renderMatrixMarkdown({ rows, files, git: gitInfo, startedAt, probeOrigin: probe?.origin ?? null })
  writeFileSync(`${base}.md`, md)
  const fails = rows.filter((r) => r.local === 'FAIL')
  console.log(`\nMatrice : ${base}.md`)
  console.log(`Local : ${rows.filter((r) => r.local.startsWith('PASS')).length} PASS, ${fails.length} FAIL, ${rows.filter((r) => r.local === 'N/A').length} sans test automatisé`)
  for (const r of fails) console.log(`  FAIL ${r.id} — ${r.localNote}`)
  process.exit(fails.length ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
