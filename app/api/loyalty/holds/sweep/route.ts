import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { safeEqual } from '@/lib/safe-compare'
import { SWEEP_MAX_SCAN, sweepStaleHolds, type SweepCursor } from '@/lib/loyalty-hold'
import { buildLoyaltyReconcileReport } from '@/lib/loyalty-reconcile-report'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── POST /api/loyalty/holds/sweep — R102 dedicated loyalty-hold sweep (cron) ────────────────────────────
//
// Replaces, when LOYALTY_HOLD_SWEEP_CRON=true, the GLOBAL sweep the restaurant orders page runs on every display
// (R101). Calque /api/logistics/positions/sweep: CRON_SECRET bearer, constant-time compare, fail-closed when the
// secret is unset. NOTHING is scheduled by this commit — wiring a cPanel cron is a separate, human decision.
//
//  • idempotent  — every release / expiry is a compare-and-set (lib/loyalty-hold): a re-run changes nothing.
//  • concurrent  — two runs (two Passenger processes, an overlapping cron) can never release a hold twice (same
//                  CAS, proven on MariaDB); an in-process flag additionally answers 409 to an overlapping call in
//                  the SAME process, purely to save work.
//  • bounded     — at most maxPasses × maxScan live-hold rows per call (defaults 25 × 200) and a 20 s budget checked
//                  before every batch of <= 200 rows (inside the sweep too).
//  • resumable   — keyset cursor (createdAt, id) chained between passes; an interrupted call loses nothing: the
//                  next run starts again from the oldest live hold (released rows have left the set).
//  • paid-safe   — a 'paid' order's hold is never released and a paid / settling order is never expired.
// It also returns the READ-ONLY reconciliation report (ids + counts, no customer data).

const DEFAULT_MAX_SCAN = 200
const DEFAULT_MAX_PASSES = 25
const HARD_MAX_PASSES = 50
const TIME_BUDGET_MS = 20_000

let running = false

const intParam = (v: string | null, def: number, min: number, max: number): number => {
  const n = v === null ? NaN : Number.parseInt(v, 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET ?? ''
  const auth = req.headers.get('authorization') ?? ''
  if (secret.length === 0 || !safeEqual(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (running) return NextResponse.json({ ok: false, reason: 'already_running' }, { status: 409 })
  running = true
  try {
    const url = new URL(req.url)
    const maxScan = intParam(url.searchParams.get('maxScan'), DEFAULT_MAX_SCAN, 1, SWEEP_MAX_SCAN)
    const maxPasses = intParam(url.searchParams.get('maxPasses'), DEFAULT_MAX_PASSES, 1, HARD_MAX_PASSES)
    const started = Date.now()
    const now = new Date()
    let released = 0, expired = 0, scanned = 0, passes = 0
    let cursor: SweepCursor | null = null
    let done = false
    while (passes < maxPasses && Date.now() - started < TIME_BUDGET_MS) {
      const r = await sweepStaleHolds(prisma, { all: true }, now, { startAfter: cursor, maxScan, deadline: started + TIME_BUDGET_MS })
      passes++
      released += r.released; expired += r.expired; scanned += r.scanned
      cursor = r.nextCursor
      if (!cursor) { done = true; break }
    }
    let report: Awaited<ReturnType<typeof buildLoyaltyReconcileReport>> | null = null
    try {
      report = await buildLoyaltyReconcileReport(prisma, now)
    } catch (e) {
      console.error('[loyalty holds sweep] reconcile report failed (sweep result still valid):', e instanceof Error ? e.message : e)
    }
    if (report && (report.paidWithLiveHold.count > 0 || report.uncoveredDiscounts.count > 0)) {
      console.error('[LOYALTY MISS] reconcile report', JSON.stringify({
        paidWithLiveHold: report.paidWithLiveHold.count, uncoveredDiscounts: report.uncoveredDiscounts.count,
      }))
    }
    return NextResponse.json({ ok: true, released, expired, scanned, passes, done, report })
  } catch (err) {
    console.error('[POST /api/loyalty/holds/sweep]', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  } finally {
    running = false
  }
}
