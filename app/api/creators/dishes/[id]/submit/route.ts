import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { resolveSessionAccount } from '@/lib/session-account'
import { runDishVetting } from '@/lib/dish-submit'
import { hasAllergenDeclaration } from '@/lib/dish-sheet'
import { readDishSheet } from '@/lib/dish-sheet-db'
import { isCreatorEnabled } from '@/lib/creator-account'

// ── POST /api/creators/dishes/[id]/submit — submit to vetting (Mission 3) ─────
//
// 'draft' | 'rejected' → 'pending' → IMMEDIATE auto-vetting (vetDish, the
// vetCreator pattern): pass → 'approved' · flag → stays 'pending' (the UI says
// « En cours de review ») · reject → 'rejected' (+ reason in the response —
// NOT persisted: no schema field fits without a migration, choice noted).
// A TECHNICAL vetting failure maps to 'flag' inside vetDish → the dish stays
// 'pending': the creator is never blocked by an outage.
// CHOICE NOTED (prudent addition): a legacy 'pending' dish can be re-submitted
// too — it re-runs the vetting and unblocks the pre-editor rows that had no
// review path at all.

export const dynamic = 'force-dynamic'

const SUBMITTABLE = ['draft', 'rejected', 'pending']

export async function POST(_req: Request, { params }: { params: { id: string } }) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isCreatorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    // R95 — CURRENT DB e-mail of the stable session account (status), never the JWT e-mail (stale after an e-mail change, reclaimable by another account).
    const acct = await resolveSessionAccount()
    if (!acct.ok && acct.status !== 403) {
      return NextResponse.json({ error: acct.status === 401 ? 'Non autorisé' : 'Service momentanément indisponible' }, { status: acct.status })
    }
    const email = acct.ok ? acct.account.email : null
    const creator = !email ? null : await prisma.creator.findUnique({
      where:  { email },
      select: { id: true },
    })
    if (!creator) return NextResponse.json({ error: 'Recette introuvable' }, { status: 404 })

    const dish = await prisma.creatorDish.findFirst({
      where: { id: params.id, creatorId: creator.id },
    })
    if (!dish) return NextResponse.json({ error: 'Recette introuvable' }, { status: 404 })
    if (!SUBMITTABLE.includes(dish.status)) {
      return NextResponse.json(
        { error: 'Cette recette ne peut pas être soumise dans son état actuel.' },
        { status: 409 },
      )
    }

    // ── D2 (Mission 6) — allergens gate at submission. Tolerant read: legacy
    // recipes WITHOUT a sheet (or pre-db-push column) keep passing untouched;
    // a recipe that HAS a sheet must carry the declaration (['none'] is valid).
    const sheet = await readDishSheet(dish.id)
    if (sheet !== null && !hasAllergenDeclaration(sheet)) {
      return NextResponse.json(
        { error: 'Les allergènes sont obligatoires — sélectionnez « Aucun » si c’est le cas.', code: 'allergens_required' },
        { status: 400 },
      )
    }

    // M7 — the sheet's story/platingNotes + photo enter the vetting scope,
    // and the internal-duplicate net runs against other creators' dishes.
    const outcome = await runDishVetting({
      name:           dish.name,
      description:    dish.description,
      ingredients:    (Array.isArray(dish.ingredients) ? dish.ingredients : []) as string[],
      cuisineType:    dish.cuisineType,
      suggestedPrice: dish.suggestedPrice,
      story:          sheet?.story,
      platingNotes:   sheet?.platingNotes,
      photoUrl:       dish.photo ?? undefined,
    }, { creatorId: creator.id, excludeDishId: dish.id })

    const updated = await prisma.creatorDish.update({
      where: { id: dish.id },
      data:  { status: outcome.status },
    })

    return NextResponse.json({
      dish:    updated,
      verdict: outcome.status, // approved | pending (review) | rejected
      reason:  outcome.reason,
      // M7 — structured verdict (additive).
      ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.signatureScore !== undefined ? { signatureScore: outcome.signatureScore } : {}),
    })
  } catch (err) {
    console.error('[POST /api/creators/dishes/[id]/submit]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
