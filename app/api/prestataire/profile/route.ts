import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { authOptions } from '@/lib/auth'
import { isPrestataireEnabled } from '@/lib/prestataire-account'
import { maybeRunPrestataireCoherenceCheck } from '@/lib/prestataire-coherence'

export const dynamic = 'force-dynamic'

// ── /api/prestataire/profile — self-service edit of the OWN profile (clone of P5a) ─
//
// GET   → the caller's own PrestataireProfile (operational fields + identity surfaced
//         READ-ONLY for display).
// PATCH → updates ONLY the OPERATIONAL fields of the caller's own profile.
//
// SECURITY (identical to the supplier profile route):
//   • OWNER-ONLY: the profile is always resolved from the session OPERATOR (stable
//     session.user.id → DB e-mail) — NEVER from the JWT e-mail (can be stale/reassigned)
//     nor from a client-supplied id → no IDOR. The update targets the profile id read
//     in the same request.
//   • ROLE: the operator must be active|pending_review and hold the 'prestataire' role
//     (primary role ∪ OperatorRole); no PrestataireProfile for the DB e-mail → 403;
//     401 when unauthenticated / unknown operator.
//   • WHITELIST: the Zod schema lists ONLY operational service fields; zod strips unknown
//     keys, so any identity/vetting/payment/email/status field is SILENTLY IGNORED —
//     siren / officialName / verificationStatus / status / payout* / email can NEVER be
//     changed here (the register route + verifyBusiness are the sole writers of those).
//   • The whole role is gated by PRESTATAIRE_ENABLED → 404 when OFF.

const SERVICE_CATEGORIES = [
  'electricity', 'plumbing', 'haccp', 'cleaning', 'pest_control',
  'fridge_repair', 'kitchen_maintenance', 'accounting', 'training', 'other',
] as const
const MODALITIES = ['on_site', 'remote', 'both'] as const

// OPERATIONAL fields only. Unknown keys (incl. any identity field) are stripped, never
// written. companyName/contactName required; the rest tolerant.
const patchSchema = z.object({
  companyName:       z.string().min(2, 'Nom commercial trop court').max(120),
  contactName:       z.string().min(2, 'Nom du contact trop court').max(80),
  phone:             z.string().max(40).optional(),
  city:              z.string().max(80).optional(),
  serviceCategories: z.array(z.enum(SERVICE_CATEGORIES)).max(SERVICE_CATEGORIES.length).default([]),
  coverageZones:     z.array(z.string().min(1).max(80)).max(50).default([]),
  modality:          z.enum(MODALITIES).default('on_site'),
  indicativeRate:    z.string().max(500).optional(),
})

// R93 — identity gate. The profile is keyed by the shared e-mail, and the JWT e-mail
// can be STALE (e-mail changed, then reassigned to another account). So the caller is
// resolved from the stable session id → Operator row, and ONLY the DB e-mail is used
// to select the profile. Fail closed on any doubt (missing id/operator, non-login
// status, role not held). pending_review keeps profile access, like the login.
const ALLOWED_STATUSES = ['active', 'pending_review']
const REQUIRED_ROLE = 'prestataire'

type Gate = { ok: false; status: 401 | 403 } | { ok: true; email: string }

async function gate(): Promise<Gate> {
  const session = await getServerSession(authOptions)
  const id = (session?.user as { id?: string } | undefined)?.id
  if (typeof id !== 'string' || !id.trim()) return { ok: false, status: 401 }
  // A DB error rejects here → caught by the route → 500, never a fallback to the JWT e-mail.
  const op = await prisma.operator.findUnique({
    where:  { id },
    select: { id: true, email: true, role: true, status: true, operatorRoles: { select: { role: true } } },
  })
  if (!op) return { ok: false, status: 401 }
  if (!ALLOWED_STATUSES.includes(op.status)) return { ok: false, status: 403 }
  const roles = new Set<string>([op.role, ...(op.operatorRoles ?? []).map((r) => r.role)])
  if (!roles.has(REQUIRED_ROLE)) return { ok: false, status: 403 }
  if (typeof op.email !== 'string' || !op.email.trim()) return { ok: false, status: 403 }
  return { ok: true, email: op.email }
}

const sameEmail = (a: unknown, b: string) =>
  typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase()

function deny(status: 401 | 403) {
  return NextResponse.json(
    { ok: false, error: status === 401 ? 'Non autorisé' : 'Profil prestataire introuvable' },
    { status },
  )
}

export async function GET() {
  if (!isPrestataireEnabled()) return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
  try {
    const g = await gate()
    if (!g.ok) return deny(g.status)
    const email = g.email

    const p = await prisma.prestataireProfile.findUnique({ where: { email } })
    // Ambiguous ownership (row e-mail ≠ operator e-mail) → deny, nothing exposed.
    if (!p || !sameEmail(p.email, email)) return deny(403)

    const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    return NextResponse.json({
      ok: true,
      profile: {
        // editable
        companyName:       p.companyName,
        contactName:       p.contactName,
        phone:             p.phone ?? '',
        city:              p.city ?? '',
        serviceCategories: arr(p.serviceCategories),
        coverageZones:     arr(p.coverageZones),
        modality:          p.modality,
        indicativeRate:    p.indicativeRate ?? '',
        // locked (display only — never editable)
        siren:              p.siren ?? null,
        officialName:       p.officialName ?? null,
        verificationStatus: p.verificationStatus ?? null,
        status:             p.status,
      },
    })
  } catch (err) {
    console.error('[GET /api/prestataire/profile]', err)
    return NextResponse.json({ ok: false, error: 'Erreur serveur' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  if (!isPrestataireEnabled()) return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
  try {
    const g = await gate()
    if (!g.ok) return deny(g.status)
    const email = g.email

    // OWNER + ROLE gate: must already own a PrestataireProfile (resolved by the DB e-mail of
    // the session operator). No client id is ever read → no IDOR. Non-prestataires have no profile.
    const existing = await prisma.prestataireProfile.findUnique({ where: { email }, select: { id: true, email: true } })
    if (!existing || !sameEmail(existing.email, email)) return deny(403)

    const body = await req.json().catch(() => null)
    const parsed = patchSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: parsed.error.errors[0]?.message ?? 'Données invalides' }, { status: 400 })
    }
    const d = parsed.data

    // Build the update from WHITELISTED operational fields ONLY. Identity / vetting /
    // payment / email / status columns are never referenced here → impossible to mutate.
    // The write targets the profile id read above (not the e-mail again), so a profile
    // re-keyed between the check and the write can never be redirected to another row.
    await prisma.prestataireProfile.update({
      where: { id: existing.id },
      data: {
        companyName:       d.companyName.trim(),
        contactName:       d.contactName.trim(),
        phone:             d.phone?.trim() || null,
        city:              d.city?.trim() || null,
        serviceCategories: d.serviceCategories,
        coverageZones:     d.coverageZones,
        modality:          d.modality,
        indicativeRate:    d.indicativeRate?.trim() || null,
      },
    })

    // Lean signup (Agent 112): saving the offer may complete the "ready to publish" transition
    // (offer filled + ≥1 service) → run the DEPLACED coherence check once. Best-effort +
    // idempotent + quota-safe: never throws, runs vetPrestataire at most once, only flips the
    // marketplace-visibility flag (never status/auth/money).
    await maybeRunPrestataireCoherenceCheck(existing.id)

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[PATCH /api/prestataire/profile]', err)
    return NextResponse.json({ ok: false, error: 'Erreur serveur' }, { status: 500 })
  }
}
