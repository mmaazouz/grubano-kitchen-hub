import { NextResponse } from 'next/server'
import { checkAdmin, adminGateResponse } from '@/lib/admin-guard'
import { recordAdminAudit } from '@/lib/admin-audit'

// ── P0-03 (vague 1) — ADMIN-only gate for the owner refund routes ─────────────────
// Q3 (fondateur) : « aucun remboursement automatique ; toute demande passe par une
// validation ADMIN GRUBANO ». The three live refund routes (orders/[id]/refund,
// tickets/[id]/refund, reservations/[id]/refund-deposit) used to be OWNER-scoped
// (restaurateur) — they now require an ADMIN GRUBANO session. EVERY attempt, accepted
// or refused, is written to the audit journal (lib/admin-audit → AdminAuditLog,
// itself flag-gated by ADMIN_AUDIT_ENABLED — best-effort, never blocks the route):
//   • refused  → action 'refund.denied'  (metadata.reason: unauthenticated | not_admin)
//   • accepted → the ROUTE writes 'refund.run' AFTER the Stripe refund succeeded.
// The admin check accepts the primary role OR the multi-role set (same gate as the
// other privileged routes: admin/claims, admin/restaurants/approve).

export type RefundAdminGate =
  | { ok: true; actorId: string; actorEmail: string | null }
  | { ok: false; res: NextResponse }

export async function requireRefundAdmin(
  req: Request,
  audit: { route: string; targetType: string; targetId: string },
): Promise<RefundAdminGate> {
  // R94 — admin re-read from the DB by the STABLE session id (status + role SET, same union rule
  // as the JWT role/roles check it replaces). A revoked or suspended admin holding an old JWT is
  // refused; a DB failure refuses (503) and never grants.
  const gate = await checkAdmin()

  if (!gate.ok && gate.status === 401) {
    await recordAdminAudit({
      actorId:    'anonymous',
      actorEmail: null,
      action:     'refund.denied',
      targetType: audit.targetType,
      targetId:   audit.targetId,
      metadata:   { route: audit.route, reason: 'unauthenticated' },
      req,
    })
    return { ok: false, res: NextResponse.json({ error: 'Non autorisé' }, { status: 401 }) }
  }

  if (!gate.ok) {
    await recordAdminAudit({
      actorId:    gate.operatorId ?? 'unknown',
      actorEmail: null,
      action:     'refund.denied',
      targetType: audit.targetType,
      targetId:   audit.targetId,
      metadata:   { route: audit.route, reason: gate.status === 503 ? 'unavailable' : 'not_admin' },
      req,
    })
    if (gate.status === 503) return { ok: false, res: adminGateResponse(gate) }
    return {
      ok: false,
      res: NextResponse.json(
        { error: 'Remboursement réservé à un administrateur Grubano.' },
        { status: 403 },
      ),
    }
  }

  return { ok: true, actorId: gate.admin.id, actorEmail: gate.admin.email }
}
