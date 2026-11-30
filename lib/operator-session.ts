import { getServerSession } from 'next-auth'
import { prisma } from '@/lib/prisma'
import { authOptions } from '@/lib/auth'

// ── Session-scoped operator resolver (marketplace Slice 2/3, Agent 14) ────────
// Resolve only the verified server session's stable JWT subject (authOptions maps
// token.sub to session.user.id). Email can be stale and reassigned to another user.
// Re-read role/status from the DB on every call; never trust JWT role snapshots.
// Server-only (imports next-auth) — never imported by a client page.
export async function callerOperator(): Promise<{ id: string; role: string; status: string } | null> {
  const session = await getServerSession(authOptions)
  const id = (session?.user as { id?: string } | undefined)?.id
  if (typeof id !== 'string' || !id.trim()) return null
  const operator = await prisma.operator
    .findUnique({ where: { id }, select: { id: true, role: true, status: true } })
    .catch(() => null)
  // Match the login states: pending_review retains onboarding/profile access.
  // Missing/unknown states fail closed along with pending and suspended accounts.
  if (!operator || !['active', 'pending_review'].includes(operator.status)) return null
  // R98 — status exposed (additive) so an admin bypass can require 'active' like checkAdmin.
  return { id: operator.id, role: operator.role, status: operator.status }
}

// Same resolver, but returns the FULL role set (Operator.role + OperatorRole rows)
// so callers can scope on a multi-role account. Used by the /customers screens to
// build the ScopedOperator for lib/customer-scope. Returns null when no session.
export async function callerScopedOperator(): Promise<{ id: string; roles: string[] } | null> {
  const session = await getServerSession(authOptions)
  const id = (session?.user as { id?: string } | undefined)?.id
  if (typeof id !== 'string' || !id.trim()) return null
  const operator = await prisma.operator
    .findUnique({
      where:  { id },
      select: { id: true, role: true, status: true, operatorRoles: { select: { role: true } } },
    })
    .catch(() => null)
  if (!operator || !['active', 'pending_review'].includes(operator.status)) return null
  return {
    id:    operator.id,
    roles: Array.from(new Set([operator.role, ...operator.operatorRoles.map((r) => r.role)])),
  }
}
