import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { authOptions } from '@/lib/auth'
import { isCreatorEnabled } from '@/lib/creator-account'

export const dynamic = 'force-dynamic'

// ── /api/creators/profile — self-service edit of the OWN creator profile (P5b) ─
//
// Same contract as the P5a partner-profile routes (/api/supplier/profile,
// /api/logistics/profile):
//   GET   → the caller's own Creator (editable display fields + identity/verified/
//           roles surfaced READ-ONLY for display).
//   PATCH → updates ONLY the editable PROFILE/DISPLAY fields of the caller's own row.
//
// SECURITY:
//   • OWNER-ONLY: the row is always resolved from the session OPERATOR (stable
//     session.user.id → DB e-mail; Creator.email is @unique) — NEVER from the JWT e-mail
//     (can be stale/reassigned) nor from a client-supplied id. update targets the row
//     id read in the same request → no IDOR.
//   • ROLE: 401 if unauthenticated / unknown operator; 403 if the operator is not
//     active|pending_review, does not hold the 'creator' role (primary ∪ OperatorRole),
//     or the DB e-mail has no Creator row.
//   • WHITELIST: the Zod schema lists ONLY the editable profile fields; zod strips
//     unknown keys and the Prisma `data` is built field-by-field, so locked fields
//     in the body are IGNORED and never written:
//       - youtube  (the VERIFIED channel — changing it would need re-verification)
//       - verified (verification status)        - isChef / isInfluencer (ROLES)
//       - email (login)  - totalEarnings / referralCode / referralLinkSlug (payment
//         / payout / attribution — out of scope; this route NEVER touches money).
//   • VALIDATION mirrors POST /api/creators/apply (name ≥ 2, bio ≥ 10, optional
//     socials). The apply route + the YouTube verification are NOT modified.

const patchSchema = z.object({
  name:      z.string().min(2, 'Nom trop court').max(80),
  bio:       z.string().min(10, 'Bio trop courte (10 caractères minimum)').max(2000),
  instagram: z.string().max(120).optional(),
  tiktok:    z.string().max(120).optional(),
})

// R93 — identity gate. Creator is keyed by the shared e-mail, and the JWT e-mail can be
// STALE (e-mail changed, then reassigned to another account). So the caller is resolved
// from the stable session id → Operator row, and ONLY the DB e-mail is used to select
// the Creator row. Fail closed on any doubt (missing id/operator, non-login status, role
// not held). pending_review keeps profile access, like the login.
const ALLOWED_STATUSES = ['active', 'pending_review']
const REQUIRED_ROLE = 'creator'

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
    { ok: false, error: status === 401 ? 'Non autorisé' : 'Profil créateur introuvable' },
    { status },
  )
}

export async function GET() {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isCreatorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    const g = await gate()
    if (!g.ok) return deny(g.status)
    const email = g.email

    // Defence in depth: SELECT only the fields we expose — the payout / attribution
    // columns (totalEarnings, referralCode, referralLinkSlug, followers) and the
    // login e-mail are never even loaded, so they can never accidentally leak.
    const c = await prisma.creator.findUnique({
      where:  { email },
      select: { name: true, bio: true, instagram: true, tiktok: true, youtube: true, verified: true, isChef: true, isInfluencer: true, email: true },
    })
    // Ambiguous ownership (row e-mail ≠ operator e-mail) → deny, nothing exposed.
    if (!c || !sameEmail(c.email, email)) return deny(403)

    return NextResponse.json({
      ok: true,
      profile: {
        // editable
        name:      c.name,
        bio:       c.bio ?? '',
        instagram: c.instagram ?? '',
        tiktok:    c.tiktok ?? '',
        // locked (display only — never editable)
        youtube:      c.youtube ?? null,
        verified:     c.verified,
        isChef:       c.isChef,
        isInfluencer: c.isInfluencer,
        // OWN e-mail, READ-ONLY (display of the account login identity — no leak,
        // no money; the PATCH whitelist never includes email → still immutable).
        email:        c.email,
      },
    })
  } catch (err) {
    console.error('[GET /api/creators/profile]', err)
    return NextResponse.json({ ok: false, error: 'Erreur serveur' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isCreatorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    const g = await gate()
    if (!g.ok) return deny(g.status)
    const email = g.email

    // OWNER + ROLE gate: must already own a Creator row (resolved by the DB e-mail of the
    // session operator). No client id is ever read → no IDOR. A non-creator has no row → 403.
    const existing = await prisma.creator.findUnique({ where: { email }, select: { id: true, email: true } })
    if (!existing || !sameEmail(existing.email, email)) return deny(403)

    const body = await req.json().catch(() => null)
    const parsed = patchSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: parsed.error.errors[0]?.message ?? 'Données invalides' }, { status: 400 })
    }
    const d = parsed.data

    // WHITELISTED display fields ONLY. youtube / verified / isChef / isInfluencer /
    // email / totalEarnings / referralCode / referralLinkSlug are never referenced
    // here → impossible to mutate the verified channel, roles, login or payout data.
    // The write targets the row id read above (not the e-mail again), so a row re-keyed
    // between the check and the write can never be redirected to another creator.
    await prisma.creator.update({
      where: { id: existing.id },
      data: {
        name:      d.name.trim(),
        bio:       d.bio.trim(),
        instagram: d.instagram?.trim() || null,
        tiktok:    d.tiktok?.trim() || null,
      },
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[PATCH /api/creators/profile]', err)
    return NextResponse.json({ ok: false, error: 'Erreur serveur' }, { status: 500 })
  }
}
