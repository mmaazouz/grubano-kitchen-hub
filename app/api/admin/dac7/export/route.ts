import { NextResponse } from 'next/server'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { aggregateDac7Year, toDac7Csv } from '@/lib/dac7'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── GET /api/admin/dac7/export?year=YYYY&format=csv|json (P4.4-C) ──────────────────
// ADMIN-ONLY structured DAC7 report for a calendar year. The aggregate carries the
// fiscal identity + per-quarter revenue of EVERY reportable seller → it must NEVER be
// reachable by a partner or a client (no IDOR). Session admin only (401/403). READ-ONLY
// (aggregates the ledger; moves/recomputes no money). NOT the official DGFiP XML.
export async function GET(req: Request) {
  // R94 — admin re-read from the DB by the STABLE session id (status + role SET, same rule as
  // the JWT role/roles check it replaces), never from the JWT claims fixed at sign-in.
  const gate = await checkAdmin()
  if (!gate.ok) return adminGateResponse(gate)

  const url = new URL(req.url)
  const yearParam = Number.parseInt(url.searchParams.get('year') ?? '', 10)
  const now = new Date()
  const year = Number.isInteger(yearParam) && yearParam >= 2020 && yearParam <= now.getUTCFullYear() + 1
    ? yearParam
    : now.getUTCFullYear() - 1 // default: last completed calendar year
  const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'json'

  try {
    const report = await aggregateDac7Year(year)
    if (format === 'csv') {
      return new NextResponse(toDac7Csv(report), {
        status: 200,
        headers: {
          'Content-Type':        'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="dac7-${year}.csv"`,
          'Cache-Control':       'private, no-store',
        },
      })
    }
    return new NextResponse(JSON.stringify(report, null, 2), {
      status: 200,
      headers: {
        'Content-Type':        'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="dac7-${year}.json"`,
        'Cache-Control':       'private, no-store',
      },
    })
  } catch (err) {
    console.error('[dac7 export]', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
