import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { loadMatrix, buildMatrix, parseVitestJson } from '../../qa/recette-v1/run-local.mjs'

// ── RECETTE V1 — THE MATRIX IS COMPLETE AND THE RUNNER CANNOT TURN A HOLE INTO A PASS ─────────────────
//
// qa/recette-v1/matrix.json is the single list of recette cases; qa/recette-v1/run-local.mjs executes the
// tests it names and fills the PASS/FAIL table. Locked here:
//   • the matrix covers the 10 A→B scenarios and the 9 objectives of the mission, every case is complete
//     (mode, evidence, severity), every test file it names exists, every probe id it names is emitted by
//     probe-live.mjs and every probe the script emits is claimed by a case (exact enumeration);
//   • every new recette suite under tests/recette-v1/ is attached to a case;
//   • the runner reports a missing, empty, erroring or failing file as FAIL — never as a skip — and a
//     case that still needs a human or a probe as PARTIEL, never PASS.

const ROOT = path.resolve(__dirname, '../..')
const matrix = loadMatrix()
type Case = (typeof matrix.cases)[number]
const MODES = ['auto-local', 'auto-live', 'human', 'decision']

describe('matrix.json — completeness', () => {
  it('ids are unique and well-formed', () => {
    const ids = matrix.cases.map((c: Case) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^R-[A-Z]{1,2}\d{1,2}$/)
  })

  it('the 10 A→B scenarios R-S1…R-S10 are all present', () => {
    const ids = new Set(matrix.cases.map((c: Case) => c.id))
    for (let i = 1; i <= 10; i++) expect(ids.has(`R-S${i}`), `R-S${i}`).toBe(true)
  })

  // Objectives 8 (automatable vs human) and 9 (PASS/FAIL + expected evidence) are structural: every case
  // declares its modes, evidence and severity (checked per case below). Objectives 1–7 are functional.
  it('each functional objective 1–7 of the mission is covered by at least one case', () => {
    const all: number[] = matrix.cases.flatMap((c: Case) => c.objectives)
    for (let o = 1; o <= 7; o++) expect(all.includes(o), `objectif ${o}`).toBe(true)
    for (const o of all) expect(o >= 1 && o <= 7, `objectif ${o}`).toBe(true)
  })

  it.each(matrix.cases as Case[])('$id is complete and coherent', (k: Case) => {
    expect(k.title).toBeTruthy()
    expect(k.evidence).toBeTruthy()
    expect(Object.keys(matrix.severities)).toContain(k.failSeverity)
    expect(k.modes.length).toBeGreaterThan(0)
    for (const m of k.modes) expect(MODES).toContain(m)
    expect(k.modes.includes('auto-local')).toBe(k.tests.length > 0)
    expect(k.modes.includes('auto-live')).toBe(k.probes.length > 0)
    if (k.modes.includes('human') || k.modes.includes('decision')) expect(k.human).toBeTruthy()
    if (k.modes.includes('decision')) expect(k.decision).toMatch(/^D-\d$/)
    if (k.decision) expect(k.modes).toContain('decision')
    for (const f of k.tests) expect(existsSync(path.join(ROOT, f)), f).toBe(true)
  })
})

describe('matrix.json ⇄ probe-live.mjs — exact enumeration of probe ids', () => {
  const src = readFileSync(path.join(ROOT, 'qa/recette-v1/probe-live.mjs'), 'utf8')
  const emitted = Array.from(new Set(Array.from(src.matchAll(/add\(\{ id: '(P-[A-Za-z0-9]+)'/g)).map((m) => m[1]))).sort()
  const claimed = Array.from(new Set(matrix.cases.flatMap((c: Case) => c.probes))).sort()

  it('the scan finds the probes (positive control)', () => {
    expect(emitted.length).toBeGreaterThanOrEqual(10)
  })

  it('every probe the script emits is claimed by a case, and every claimed probe exists', () => {
    expect(claimed).toEqual(emitted)
  })
})

describe('every recette suite is attached to a case', () => {
  const TOOLING = ['ab-observer.test.ts', 'matrix-runner.test.ts', 'probe-live.test.ts']
  const suites = readdirSync(path.join(ROOT, 'tests/recette-v1')).filter((f) => f.endsWith('.test.ts') && !TOOLING.includes(f))
  const referenced = new Set(matrix.cases.flatMap((c: Case) => c.tests))

  it('found the recette suites (positive control)', () => {
    expect(suites.length).toBeGreaterThanOrEqual(6)
  })

  it.each(suites)('tests/recette-v1/%s is referenced', (f) => {
    expect(referenced.has(`tests/recette-v1/${f}`)).toBe(true)
  })
})

describe('run-local — parseVitestJson', () => {
  it('counts per file, relative to the repo, and flags a suite that failed to load', () => {
    const report = {
      testResults: [
        { name: path.join(ROOT, 'tests/a.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }, { status: 'passed' }, { status: 'skipped' }] },
        { name: path.join(ROOT, 'tests/b.test.ts'), status: 'failed', assertionResults: [{ status: 'passed' }, { status: 'failed', fullName: 'b fails' }] },
        { name: path.join(ROOT, 'tests/c.test.ts'), status: 'failed', message: 'Cannot find module', assertionResults: [] },
      ],
    }
    expect(parseVitestJson(report, ROOT)).toEqual({
      'tests/a.test.ts': { passed: 2, failed: 0, skipped: 1, error: null, failures: [] },
      'tests/b.test.ts': { passed: 1, failed: 1, skipped: 0, error: null, failures: ['b fails'] },
      'tests/c.test.ts': { passed: 0, failed: 0, skipped: 0, error: 'Cannot find module', failures: [] },
    })
  })
})

describe('run-local — buildMatrix never turns a hole into a PASS', () => {
  const mk = (over: Partial<Case>): Case => ({
    id: 'R-X1', block: 'X', objectives: [1], title: 't', modes: ['auto-local'], tests: ['tests/a.test.ts'], probes: [],
    human: '', evidence: 'e', failSeverity: 'P1', ...over,
  } as Case)
  const ok = { passed: 3, failed: 0, skipped: 0, error: null, failures: [] }
  type Probe = { results: Array<{ id: string; cases: string[]; status: string }> }
  const build = (c: Case, files: Record<string, unknown>, opts: { exists?: boolean; ancestor?: boolean; probe?: Probe } = {}) =>
    buildMatrix({ cases: [c] }, {
      files, exists: () => opts.exists ?? true, ancestor: () => opts.ancestor ?? true, probe: opts.probe ?? null,
    })[0]

  it('all files green, no human, no probe → PASS', () => {
    expect(build(mk({}), { 'tests/a.test.ts': ok })).toMatchObject({ local: 'PASS', live: 'N/A', human: 'N/A', verdict: 'PASS' })
  })

  it.each([
    ['missing on disk', {}, { exists: false }],
    ['never executed', {}, {}],
    ['zero test executed', { 'tests/a.test.ts': { ...ok, passed: 0 } }, {}],
    ['one failure', { 'tests/a.test.ts': { ...ok, failed: 1 } }, {}],
    ['suite error', { 'tests/a.test.ts': { ...ok, passed: 0, error: 'boom' } }, {}],
  ])('%s → FAIL', (_l, files, opts) => {
    const r = build(mk({}), files, opts)
    expect(r.local).toBe('FAIL')
    expect(r.verdict).toBe('FAIL')
  })

  it('a required commit absent from HEAD → PASS* and PARTIEL', () => {
    expect(build(mk({ requiresCommit: 'e3bc0177' } as Partial<Case>), { 'tests/a.test.ts': ok }, { ancestor: false }))
      .toMatchObject({ local: 'PASS*', verdict: 'PARTIEL' })
  })

  it('a human step pending keeps the verdict PARTIEL even when local is PASS', () => {
    expect(build(mk({ modes: ['auto-local', 'human'], human: 'x' }), { 'tests/a.test.ts': ok }))
      .toMatchObject({ local: 'PASS', human: 'À FAIRE', verdict: 'PARTIEL' })
  })

  it('probes: none supplied → À FAIRE; FAIL → FAIL; WARN → PARTIEL; PASS → PASS', () => {
    const c = mk({ modes: ['auto-local', 'auto-live'], probes: ['P-Z1'] })
    const files = { 'tests/a.test.ts': ok }
    const probe = (status: string) => ({ results: [{ id: 'P-Z1', cases: ['R-X1'], status }] })
    expect(build(c, files).live).toBe('À FAIRE')
    expect(build(c, files, { probe: probe('FAIL') })).toMatchObject({ live: 'FAIL', verdict: 'FAIL' })
    expect(build(c, files, { probe: probe('WARN') })).toMatchObject({ live: 'WARN', verdict: 'PARTIEL' })
    expect(build(c, files, { probe: probe('PASS') })).toMatchObject({ live: 'PASS', verdict: 'PASS' })
  })
})
