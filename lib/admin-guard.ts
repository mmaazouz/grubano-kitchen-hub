import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { readOperatorRoles } from '@/lib/operator-roles'

// ── Admin gate — shared resolver for the admin console (CD ADM2+). ────────────────
// Defence in depth alongside middleware's /admin gate: resolve the connected operator
// from the SESSION (never a client id) and confirm the role SET includes 'admin'.
// Returns the admin operator (with name/email for the shell identity) or null. The
// caller decides the response — a page redirects, an API returns 403.
//
// R93 hardening — the operator is looked up by the STABLE id carried by the session
// (authOptions.session callback: session.user.id = token.sub = Operator.id), never by
// the mutable e-mail: an e-mail that was re-assigned to another account must not let
// the old session resolve to that other account. The DB row is the source of truth:
// the JWT is filled at sign-in and never refreshed, so a revoked admin role, a
// suspended or not-yet-verified account is refused even if the JWT still says 'admin'.
// FAIL-CLOSED on every doubt (missing/invalid id, unknown operator, DB error).

export interface AdminOperator {
  id: string
  role: string
  name: string | null
  email: string
}

// Operator.status: active | pending | pending_review | suspended. Only 'active' may act
// as admin — admin accounts are provisioned 'active' and no policy grants admin access
// to 'pending_review' (that state only unlocks onboarding/profile for partners).
const ADMIN_ALLOWED_STATUS = 'active'
const MAX_ID_LENGTH = 191

function readSessionOperatorId(session: unknown): string | null {
  const id = (session as { user?: { id?: unknown } } | null | undefined)?.user?.id
  if (typeof id !== 'string') return null
  if (id.trim() === '' || id !== id.trim() || id.length > MAX_ID_LENGTH) return null
  return id
}

// R94 — detailed gate for routes that must keep their 401/403 contract or that historically
// accepted ONLY the PRIMARY admin role (Operator.role === 'admin'). `primaryOnly` preserves that
// narrower rule: switching such a route to the role SET would silently widen it to secondary
// admins (OperatorRole rows). Default = role SET (same rule as resolveAdmin).
//   401 unauthenticated — no session / no usable stable id
//   403 forbidden       — unknown operator, id mismatch, non-active status, admin role absent
//   503 unavailable     — session or DB lookup threw (fail-closed, never a grant)
export type AdminGate =
  | { ok: true; admin: AdminOperator }
  | {
      ok: false
      status: 401 | 403 | 503
      reason: 'unauthenticated' | 'forbidden' | 'unavailable'
      // The (validated) session id that was refused — for audit trails only, never an authority.
      operatorId: string | null
    }

export async function checkAdmin(opts: { primaryOnly?: boolean; primaryRoles?: readonly string[] } = {}): Promise<AdminGate> {
  let session: unknown
  try {
    session = await getServerSession(authOptions)
  } catch {
    return { ok: false, status: 503, reason: 'unavailable', operatorId: null }
  }
  const operatorId = readSessionOperatorId(session)
  if (!operatorId) return { ok: false, status: 401, reason: 'unauthenticated', operatorId: null }

  let operator: { id: string; role: string; name: string | null; email: string; status: string } | null
  try {
    operator = await prisma.operator.findUnique({
      where:  { id: operatorId },
      select: { id: true, role: true, name: true, email: true, status: true },
    })
  } catch {
    return { ok: false, status: 503, reason: 'unavailable', operatorId }
  }
  if (!operator || operator.id !== operatorId) return { ok: false, status: 403, reason: 'forbidden', operatorId }
  if (operator.status !== ADMIN_ALLOWED_STATUS) return { ok: false, status: 403, reason: 'forbidden', operatorId }

  if (opts.primaryOnly) {
    // `primaryRoles` only exists to PRESERVE a historical primary-role allow-list verbatim
    // (e.g. creator-earnings/mature: admin | restaurant). Default = admin only.
    const allowed = opts.primaryRoles ?? ['admin']
    if (!allowed.includes(operator.role)) return { ok: false, status: 403, reason: 'forbidden', operatorId }
  } else {
    const roles = await readOperatorRoles(operator.id, operator.role)
    if (!roles.includes('admin')) return { ok: false, status: 403, reason: 'forbidden', operatorId }
  }

  // Identity comes from the DB row — never from the JWT — and `status` is not exposed.
  return { ok: true, admin: { id: operator.id, role: operator.role, name: operator.name, email: operator.email } }
}

export async function resolveAdmin(): Promise<AdminOperator | null> {
  const gate = await checkAdmin()
  return gate.ok ? gate.admin : null
}

// Uniform refusal body for a failed gate. Never says WHY beyond the HTTP class.
export function adminGateResponse(gate: Extract<AdminGate, { ok: false }>, forbiddenMessage = 'Accès refusé'): NextResponse {
  const error =
    gate.status === 401 ? 'Non autorisé'
    : gate.status === 503 ? 'Service momentanément indisponible'
    : forbiddenMessage
  return NextResponse.json({ error }, { status: gate.status })
}
