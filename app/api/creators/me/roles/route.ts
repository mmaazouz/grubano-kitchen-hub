import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveSessionAccount } from '@/lib/session-account'
import { prisma } from '@/lib/prisma'
import { readCreatorRoles } from '@/lib/creator-roles'
import { isCreatorEnabled } from '@/lib/creator-account'

// ── PATCH /api/creators/me/roles — self-service role toggles (Mission 2) ──────
//
// The creator flips their own Chef / Influencer flags from the studio. Rules:
//   - identity by session email → Creator row (the established pattern —
//     Operator.role is never touched, point dur B),
//   - AT LEAST ONE role stays active (400 with a clear message otherwise),
//   - flags only MASK/DISABLE behaviour (the /ref gate, studio sections):
//     no referralCode is ever destroyed.
// Pre-migration window: the UPDATE throws on a missing column → explicit 503
// (feature being deployed) rather than a misleading généric error.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  isChef:       z.boolean().optional(),
  isInfluencer: z.boolean().optional(),
})

export async function PATCH(req: Request) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isCreatorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    // R95 — CURRENT DB e-mail of the stable session account (login status), never the JWT
    // e-mail (stale after an e-mail change, reclaimable by another account).
    const acct = await resolveSessionAccount()
    if (!acct.ok && acct.status !== 403) {
      return NextResponse.json({ error: acct.status === 401 ? 'Non connecté' : 'Service momentanément indisponible' }, { status: acct.status })
    }
    const email = acct.ok ? acct.account.email : null
    const creator = !email ? null : await prisma.creator.findUnique({
      where:  { email },
      select: { id: true },
    })
    if (!creator) {
      return NextResponse.json({ error: 'Profil créateur introuvable' }, { status: 404 })
    }

    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})))
    if (!parsed.success) {
      return NextResponse.json({ error: 'Données invalides' }, { status: 400 })
    }

    // Merge the request over the current flags (tolerant read).
    const current = await readCreatorRoles(creator.id)
    const next = {
      isChef:       parsed.data.isChef       ?? current.isChef,
      isInfluencer: parsed.data.isInfluencer ?? current.isInfluencer,
    }
    // Agent 120 (unification « recommander » incr. 3/3) — the recommend/influencer rail
    // moved to the Affiliate programme (/affiliate/apply). A creator can no longer ACTIVATE
    // the influencer flag from here: if it is currently OFF it stays OFF (false→true is
    // refused). An EXISTING influencer is GRANDFATHERED — they keep it (current=true → not
    // refused; they may still turn it off themselves). readCreatorRoles is null-tolerant
    // (legacy null → true), so a legacy influencer is never wrongly blocked.
    if (next.isInfluencer && !current.isInfluencer) {
      return NextResponse.json(
        { error: "Le parrainage de restaurants passe désormais par le programme d'affiliation." },
        { status: 409 },
      )
    }
    if (!next.isChef && !next.isInfluencer) {
      return NextResponse.json(
        { error: 'Au moins un rôle doit rester actif — activez Chef créateur ou Influenceur.' },
        { status: 400 },
      )
    }

    try {
      await prisma.creator.update({
        where: { id: creator.id },
        data:  { isChef: next.isChef, isInfluencer: next.isInfluencer },
      })
    } catch (e) {
      // Missing column (deploy before db push) → explicit, retryable.
      console.error('[PATCH /api/creators/me/roles] update failed', e instanceof Error ? e.message : e)
      return NextResponse.json(
        { error: 'Fonctionnalité en cours de déploiement — réessayez dans quelques minutes.' },
        { status: 503 },
      )
    }

    return NextResponse.json({ roles: next })
  } catch (err) {
    console.error('[PATCH /api/creators/me/roles]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
