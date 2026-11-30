import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { z } from 'zod'
import { resolveSessionAccount } from '@/lib/session-account'
import { runDishVetting, detectAdvertising } from '@/lib/dish-submit'
import { vetDish } from '@/lib/creator-vetting'
import { sheetSchema } from '@/lib/dish-sheet'
import { readDishSheet } from '@/lib/dish-sheet-db'
import { isCreatorEnabled } from '@/lib/creator-account'

// ── /api/creators/dishes/[id] — edit & delete (Mission 3 editor) ──────────────
//
// OWNERSHIP IS STRICT: the recipe must belong to the session's Creator —
// anything else is a 404 (never reveal existence). The business rules
// (décisions Agent 0, gravées) drive every branch:
//   R1  never adopted (all-time) AND zero DishSale → everything editable;
//       DELETE = real deletion.
//   R2  'approved' WITHOUT an active adoption → content editable BUT the
//       recipe goes back through vetting (the validated content changed).
//       The PHOTO changes freely without touching the status.
//   R3  ACTIVE adoption → CONTENT LOCKED (restaurants adopted THIS content,
//       MenuItems derive from it): content PATCH → 409; DELETE → 409
//       (« archivez plutôt »). Photo stays editable.
//   R4  never hard-delete when a DishSale or DishAdoption exists (the earnings
//       ledger points at them) → deletion becomes 'archived'.

export const dynamic = 'force-dynamic'

const CONTENT_FIELDS = ['name', 'description', 'ingredients', 'cuisineType', 'suggestedPrice'] as const

const patchSchema = z.object({
  name:           z.string().min(2).optional(),
  description:    z.string().min(10).optional(),
  ingredients:    z.array(z.string()).min(1).optional(),
  cuisineType:    z.string().min(1).optional(),
  suggestedPrice: z.number().positive().optional(),
  photo:          z.string().optional(),
  // Mission 6 — the technical sheet. LOCKED by R3 like the rest of the content
  // (D4: adoption active → 409, photo only stays free). CHOICE NOTED: a sheet
  // change does NOT re-trigger the vetting (the vetted fields are unchanged —
  // enriching an approved legacy recipe must not knock it back to review).
  sheet:          sheetSchema.optional(),
})

/** Resolve the dish IFF it belongs to the session creator — else null (→404). */
async function resolveOwnedDish(id: string) {
  // R95 — CURRENT DB e-mail of the stable session account (login status), never the JWT
  // e-mail (stale after an e-mail change, reclaimable by another account).
  const acct = await resolveSessionAccount()
  if (!acct.ok && acct.status === 401) return { error: 401 as const }
  if (!acct.ok) return { error: 404 as const }
  const creator = await prisma.creator.findUnique({
    where:  { email: acct.account.email },
    select: { id: true },
  })
  if (!creator) return { error: 404 as const }
  const dish = await prisma.creatorDish.findFirst({
    where: { id, creatorId: creator.id },
  })
  if (!dish) return { error: 404 as const }
  return { dish }
}

/** Adoption/sale history flags — the rule selectors (grouped, no N+1). */
async function dishHistory(dishId: string) {
  const [activeCount, anyAdoptionCount, salesCount] = await Promise.all([
    prisma.dishAdoption.count({ where: { creatorDishId: dishId, status: 'active' } }),
    prisma.dishAdoption.count({ where: { creatorDishId: dishId } }),
    prisma.dishSale.count({ where: { adoption: { creatorDishId: dishId } } }),
  ])
  return {
    hasActiveAdoption: activeCount > 0,
    hasAnyHistory:     anyAdoptionCount > 0 || salesCount > 0,
  }
}

export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isCreatorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    const resolved = await resolveOwnedDish(params.id)
    if ('error' in resolved) {
      return resolved.error === 401
        ? NextResponse.json({ error: 'Non autorisé' }, { status: 401 })
        : NextResponse.json({ error: 'Recette introuvable' }, { status: 404 })
    }
    const dish = resolved.dish

    const parsed = patchSchema.safeParse(await req.json().catch(() => ({})))
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.errors[0]?.message ?? 'Données invalides' },
        { status: 400 },
      )
    }
    const data = parsed.data
    const touchesContent = CONTENT_FIELDS.some((f) => data[f] !== undefined)
    const touchesSheet   = data.sheet !== undefined
    const touchesPhoto   = data.photo !== undefined

    if (!touchesContent && !touchesSheet && !touchesPhoto) {
      return NextResponse.json({ dish }) // no-op
    }

    const { hasActiveAdoption } = await dishHistory(dish.id)

    // R3 — content locked while an adoption is active (photo stays free).
    // D4 (Mission 6): the technical sheet IS content — same lock, no exception.
    if ((touchesContent || touchesSheet) && hasActiveAdoption) {
      return NextResponse.json(
        {
          error: 'Contenu verrouillé : des restaurants servent cette recette. Seule la photo est modifiable — pour la retirer du catalogue, archivez-la.',
          code:  'content_locked',
        },
        { status: 409 },
      )
    }

    // Merged content (for the re-vetting of an approved recipe — R2).
    const merged = {
      name:           data.name           ?? dish.name,
      description:    data.description    ?? dish.description,
      ingredients:    data.ingredients    ?? ((Array.isArray(dish.ingredients) ? dish.ingredients : []) as string[]),
      cuisineType:    data.cuisineType    ?? dish.cuisineType,
      suggestedPrice: data.suggestedPrice ?? dish.suggestedPrice,
    }

    // R2 — validated content changed on an 'approved' recipe → re-vet now.
    // M7: the vetting scope widens to the sheet's story/platingNotes + photo,
    // and the duplicate net runs against other creators.
    let nextStatus = dish.status
    let vetReason: string | null = null
    let vetReasonCode: string | undefined
    let vetDetail: string | undefined
    let vetSignatureScore: number | undefined
    if (touchesContent && dish.status === 'approved') {
      const sheetForVet = touchesSheet ? (data.sheet ?? null) : await readDishSheet(dish.id)
      const outcome = await runDishVetting({
        ...merged,
        story:        sheetForVet?.story,
        platingNotes: sheetForVet?.platingNotes,
        photoUrl:     (touchesPhoto ? data.photo : dish.photo) ?? undefined,
      }, { creatorId: dish.creatorId, excludeDishId: dish.id })
      nextStatus        = outcome.status
      vetReason         = outcome.reason
      vetReasonCode     = outcome.reasonCode
      vetDetail         = outcome.detail
      vetSignatureScore = outcome.signatureScore
    } else if (touchesSheet && dish.status === 'approved') {
      // M7 1.4 — a sheet added ALONE on an approved recipe still doesn't re-vet
      // (M6 choice 1) EXCEPT when it carries a NEW/changed STORY: the story is
      // PUBLIC on /chef, so it goes through a TARGETED best-effort vetting.
      // IMPLEMENTATION NOTED: pass → status unchanged; the status drops to
      // 'pending' ONLY on a real SAFETY verdict (reject, or flag coded
      // advertising / inappropriate / not_a_recipe / ip_brand). A low-signature
      // flag or a technical fallback NEVER knocks an approved recipe back —
      // that would punish legacy recipes for enriching their sheet.
      const newStory = (data.sheet?.story ?? '').trim()
      if (newStory) {
        try {
          const oldStory = ((await readDishSheet(dish.id))?.story ?? '').trim()
          if (newStory !== oldStory) {
            const ad = detectAdvertising([newStory, data.sheet?.platingNotes])
            if (ad) {
              nextStatus    = 'pending'
              vetReason     = `Contenu publicitaire détecté — ${ad}`
              vetReasonCode = 'advertising'
              vetDetail     = ad
            } else {
              const v = await vetDish({
                name:           dish.name,
                description:    dish.description,
                ingredients:    (Array.isArray(dish.ingredients) ? dish.ingredients : []) as string[],
                cuisineType:    dish.cuisineType,
                suggestedPrice: dish.suggestedPrice,
                story:          newStory,
                platingNotes:   data.sheet?.platingNotes,
              })
              const safetyCodes = ['advertising', 'inappropriate', 'not_a_recipe', 'ip_brand']
              const isSafetyProblem = v.verdict === 'reject'
                || (v.verdict === 'flag' && v.reasonCode !== undefined && safetyCodes.includes(v.reasonCode))
              if (isSafetyProblem) {
                nextStatus    = 'pending'
                vetReason     = v.detail ?? 'histoire à revoir'
                vetReasonCode = v.reasonCode
                vetDetail     = v.detail
              }
            }
          }
        } catch (err) {
          // Best-effort — a story-check hiccup never blocks the save.
          console.error('[PATCH /api/creators/dishes/[id]] story vetting skipped',
            err instanceof Error ? err.message : err)
        }
      }
    }

    const updateData = {
      ...(touchesContent ? {
        name:           merged.name,
        description:    merged.description,
        ingredients:    merged.ingredients,
        cuisineType:    merged.cuisineType,
        suggestedPrice: merged.suggestedPrice,
      } : {}),
      ...(touchesPhoto ? { photo: data.photo } : {}),
      status: nextStatus,
    }
    // Tolerant WRITE (pre-db-push): a missing sheet column → retry without it.
    let updated
    try {
      updated = await prisma.creatorDish.update({
        where: { id: dish.id },
        data:  { ...updateData, ...(touchesSheet ? { sheet: data.sheet } : {}) },
      })
    } catch (e) {
      if (!touchesSheet) throw e
      console.error('[PATCH /api/creators/dishes/[id]] sheet column missing? retrying without sheet',
        e instanceof Error ? e.message : e)
      updated = await prisma.creatorDish.update({ where: { id: dish.id }, data: updateData })
    }

    return NextResponse.json({
      dish: updated,
      ...(vetReason ? { vetReason } : {}),
      // M7 — structured verdict (additive).
      ...(vetReasonCode ? { vetReasonCode } : {}),
      ...(vetDetail ? { vetDetail } : {}),
      ...(vetSignatureScore !== undefined ? { vetSignatureScore } : {}),
    })
  } catch (err) {
    console.error('[PATCH /api/creators/dishes/[id]]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}

export async function DELETE(_req: Request, { params }: { params: { id: string } }) {
  // P0-06 — rôle masqué (doctrine Q8) : indisponible côté serveur. 404 en PREMIÈRE
  // ligne — AVANT toute lecture de secret, session, body ou écriture (patron PRESTATAIRE_ENABLED).
  if (!isCreatorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    const resolved = await resolveOwnedDish(params.id)
    if ('error' in resolved) {
      return resolved.error === 401
        ? NextResponse.json({ error: 'Non autorisé' }, { status: 401 })
        : NextResponse.json({ error: 'Recette introuvable' }, { status: 404 })
    }
    const dish = resolved.dish
    const { hasActiveAdoption, hasAnyHistory } = await dishHistory(dish.id)

    // R3 — an active adoption can't be deleted NOR silently archived from the
    // delete affordance: the explicit ARCHIVE action is the only path.
    if (hasActiveAdoption) {
      return NextResponse.json(
        {
          error: 'Des restaurants servent cette recette — archivez-la plutôt (les adoptions en cours continuent).',
          code:  'has_active_adoption',
        },
        { status: 409 },
      )
    }

    // R4 — any history (past adoption or any sale: the earnings ledger points
    // at those rows) → soft archive instead of a hard delete.
    if (hasAnyHistory) {
      await prisma.creatorDish.update({ where: { id: dish.id }, data: { status: 'archived' } })
      return NextResponse.json({ archived: true })
    }

    // R1 — pristine recipe → real deletion (waitlist rows are inert leftovers).
    await prisma.adoptionWaitlist.deleteMany({ where: { creatorDishId: dish.id } }).catch(() => {})
    await prisma.creatorDish.delete({ where: { id: dish.id } })
    return NextResponse.json({ deleted: true })
  } catch (err) {
    console.error('[DELETE /api/creators/dishes/[id]]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
