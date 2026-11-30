import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// ── R95 — the session's CURRENT account, for routes that own e-mail-keyed profiles ──────
// Creator, LogisticsProfile and SupplierProfile are keyed by a UNIQUE e-mail with no FK to
// Operator. The JWT e-mail is fixed at sign-in and never refreshed: after an e-mail change
// the old address can be claimed by ANOTHER account, and an old session that still selects
// profiles by `session.user.email` would then read (or pay out to) that other account.
//
// This resolver follows the R93 pattern (callerSupplierProfile / creators/profile):
//   stable session.user.id → Operator row re-read from the DB → status + role SET checked →
//   ONLY the DB e-mail keys a profile lookup, and the row's e-mail must match it again.
// FAIL-CLOSED on every doubt. The caller never receives the JWT e-mail.
//
//   401 unauthenticated — no session / unusable id / unknown operator
//   403 forbidden       — non-login status, role not held, unusable DB e-mail
//   503 unavailable     — the session or the DB read threw (never a fallback)

// Same login states as lib/auth (pending / suspended cannot sign in) expressed as an
// allow-list, like lib/operator-session: unknown future states are refused.
const LOGIN_STATUSES = ['active', 'pending_review'] as const
const MAX_ID_LENGTH = 191
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/

export interface SessionAccount {
  id: string
  email: string
  role: string
  roles: string[]
  status: string
}

export type SessionAccountResult =
  | { ok: true; account: SessionAccount }
  | { ok: false; status: 401 | 403 | 503 }

function readSessionId(session: unknown): string | null {
  const id = (session as { user?: { id?: unknown } } | null | undefined)?.user?.id
  if (typeof id !== 'string') return null
  if (id.trim() === '' || id !== id.trim() || id.length > MAX_ID_LENGTH) return null
  return id
}

export async function resolveSessionAccount(opts: { role?: string } = {}): Promise<SessionAccountResult> {
  let session: unknown
  try {
    session = await getServerSession(authOptions)
  } catch {
    return { ok: false, status: 503 }
  }
  return resolveAccountById((session as { user?: { id?: unknown } } | null | undefined)?.user?.id, opts)
}

// R98 — same resolution for routes authenticated by `getToken({ req })` (pass `token.sub`,
// the stable Operator id). The JWT e-mail / role / roles are NEVER read: the caller receives
// the CURRENT DB e-mail, primary role, role set and status, or a fail-closed refusal.
export async function resolveAccountById(rawId: unknown, opts: { role?: string } = {}): Promise<SessionAccountResult> {
  const id = readSessionId({ user: { id: rawId } })
  if (!id) return { ok: false, status: 401 }

  let op: {
    id: string
    email: string | null
    role: string
    status: string
    operatorRoles?: Array<{ role: string }> | null
  } | null
  try {
    op = await prisma.operator.findUnique({
      where:  { id },
      select: { id: true, email: true, role: true, status: true, operatorRoles: { select: { role: true } } },
    })
  } catch {
    return { ok: false, status: 503 }
  }
  if (!op || op.id !== id) return { ok: false, status: 401 }
  if (!(LOGIN_STATUSES as readonly string[]).includes(op.status)) return { ok: false, status: 403 }

  const base = op.role && op.role.trim() ? [op.role] : ['consumer']
  const roles = Array.from(new Set<string>([...base, ...(op.operatorRoles ?? []).map((r) => r.role).filter(Boolean)]))
  if (opts.role && !roles.includes(opts.role)) return { ok: false, status: 403 }

  const email = typeof op.email === 'string' ? op.email.trim() : ''
  if (!EMAIL_SHAPE.test(email)) return { ok: false, status: 403 }

  return { ok: true, account: { id: op.id, email, role: op.role, roles, status: op.status } }
}

// A profile row selected by the DB e-mail must carry that same e-mail (case-insensitive,
// MySQL collation). Anything else is ambiguous ownership → treat as "no profile".
export function sameAccountEmail(rowEmail: unknown, accountEmail: string): boolean {
  return typeof rowEmail === 'string' && rowEmail.trim().toLowerCase() === accountEmail.trim().toLowerCase()
}
