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

export async function resolveAdmin(): Promise<AdminOperator | null> {
  let session: unknown
  try {
    session = await getServerSession(authOptions)
  } catch {
    return null
  }
  const operatorId = readSessionOperatorId(session)
  if (!operatorId) return null

  const operator = await prisma.operator
    .findUnique({
      where:  { id: operatorId },
      select: { id: true, role: true, name: true, email: true, status: true },
    })
    .catch(() => null)
  if (!operator || operator.id !== operatorId) return null
  if (operator.status !== ADMIN_ALLOWED_STATUS) return null

  const roles = await readOperatorRoles(operator.id, operator.role)
  if (!roles.includes('admin')) return null

  // Identity comes from the DB row — never from the JWT — and `status` is not exposed.
  return { id: operator.id, role: operator.role, name: operator.name, email: operator.email }
}
