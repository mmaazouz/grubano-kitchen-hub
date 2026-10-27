import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { authOptions } from '@/lib/auth'
import { decidePublication } from '@/lib/publication-rule'
import { geocodeAddressDetailed, isPlausibleAddress, type GeocodeStatus } from '@/lib/geocode'
import { isNumericOnly, normalizeFrenchPostalCode, ADDRESS_FIELD_ERRORS } from '@/lib/address-validation'
import { publicHoursSummary, type PublicHours } from '@/lib/opening-hours'
import { fetchActivePromotions, evaluatePromotion, round2 } from '@/lib/promotions'
import { smallOrderFeeConfigCents, smallOrderThresholdCents } from '@/lib/pricing'
import { isDeliveryFulfillmentEnabled } from '@/lib/fulfillment'
import { isTipsEnabled } from '@/lib/tips'
import { realReviewCounts } from '@/lib/review-stats'
import { publicLocation } from '@/lib/public-restaurant'

// ── GET /api/restaurants/:id ──────────────────────────────────────────────────
// Returns full restaurant details + menu grouped by category

export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  try {
    // Option B (step 3): the consumer menu is the brands attached to THIS
    // establishment via Brand.restaurantId — read the DIRECT link instead of the
    // transitive operator.brands path. Behaviour is identical today (the backfill
    // linked every brand to its operator's single restaurant), but the menu is now
    // scoped to the establishment, so it stays correct once an operator has several.
    // findFirst (not findUnique) so we can exclude archived establishments — an
    // archived (soft-deleted) restaurant must 404 on the consumer side too.
    const restaurant = await prisma.restaurant.findFirst({
      where:   { id: params.id, archivedAt: null },
      include: {
        brands: {
          select: {
            id:        true,
            name:      true,
            menuItems: {
              where:   { available: true },
              orderBy: [{ category: 'asc' }, { name: 'asc' }],
              select: {
                id:          true,
                name:        true,
                description: true,
                price:       true,
                comparePrice:true,
                category:    true,
                calories:    true,
                allergens:   true,
                labels:      true,
                photos:      true,
                options:     true,
                isPopular:   true,
                prepTime:    true,
              },
            },
          },
        },
      },
    })

    if (!restaurant) {
      return NextResponse.json({ error: 'Restaurant introuvable' }, { status: 404 })
    }

    // Flatten all menu items from this establishment's brands, grouped by category
    const allItems = restaurant.brands.flatMap(b =>
      b.menuItems.map(item => ({ ...item, brandId: b.id, brandName: b.name })),
    )

    // ── Creator attribution (levier 4-bis A1) ────────────────────────────────
    // Some menu items are ADOPTED creator recipes. We expose WHO signed each one
    // so the consumer menu can show a "Recette signée {créateur}" badge linking to
    // the creator's public profile. ADDITIVE: items without an active adoption are
    // returned exactly as before (no `creator` field). NO N+1 — every active
    // DishAdoption for the menu's items is preloaded in a single query, then mapped.
    // Defensive: any failure here degrades to a plain menu, never a 500.
    type ItemCreator = {
      id:        string
      name:      string
      verified:  boolean
      followers: number
      slug:      string | null
      dishPhoto: string | null
    }
    const creatorByMenuItem = new Map<string, ItemCreator>()
    try {
      const menuItemIds = allItems.map(i => i.id)
      if (menuItemIds.length > 0) {
        const adoptions = await prisma.dishAdoption.findMany({
          where:  { menuItemId: { in: menuItemIds }, status: 'active' },
          select: {
            menuItemId:  true,
            creatorDish: {
              select: {
                photo:   true,
                creator: {
                  select: {
                    id:               true,
                    name:             true,
                    verified:         true,
                    followers:        true,
                    referralLinkSlug: true,
                    referralCode:     true,
                  },
                },
              },
            },
          },
        })
        for (const a of adoptions) {
          if (!a.menuItemId || creatorByMenuItem.has(a.menuItemId)) continue
          const c = a.creatorDish?.creator
          if (!c) continue
          creatorByMenuItem.set(a.menuItemId, {
            id:        c.id,
            name:      c.name,
            verified:  c.verified,
            followers: c.followers,
            slug:      c.referralLinkSlug ?? c.referralCode ?? null,
            dishPhoto: a.creatorDish?.photo ?? null,
          })
        }
      }
    } catch (err) {
      // Never break the menu over the optional creator badge.
      console.error('[GET /api/restaurants/:id] creator attribution failed', err)
    }

    // ── Opening hours (Chantier horaires, additive) ───────────────────────────
    // The consumer badge/card data: configured?, open now?, next opening with a
    // French label, the weekly grid, and the PUBLIC reason of a blocking closure.
    // Nothing private. Defensive: a hours hiccup degrades to "not configured"
    // (no badge — current behaviour) and never breaks the restaurant card.
    let hours: PublicHours = {
      hoursConfigured: false, isOpenNow: null, nextOpening: null, weeklyHours: [], currentClosure: null,
    }
    try {
      hours = await publicHoursSummary(restaurant.id)
    } catch (err) {
      console.error('[GET /api/restaurants/:id] hours summary failed', err)
    }

    const categories = Array.from(new Set(allItems.map(i => i.category)))
    const menu = categories.map(cat => ({
      category: cat,
      items:    allItems
        .filter(i => i.category === cat)
        .map(i => {
          const creator = creatorByMenuItem.get(i.id)
          return creator ? { ...i, creator } : i
        }),
    }))

    // ── Promotions actives (chantier P2, ADDITIVE — display only) ──────────────
    // The P1 ENGINE decides everything at checkout; this block only EXPOSES the
    // establishment's active promos (fetchActivePromotions: window + active +
    // V1 types) and per-item discounted unit prices computed by the SAME
    // evaluatePromotion import — never a local divergent calculation. No usage
    // counters, nothing admin. Defensive: any failure → plain menu, never a 500.
    type PublicPromo = {
      id: string; name: string; type: string; discount: number
      minOrderEur: number | null; itemIds: string[] | null; channels: string[] | null
      // Promo V2 (additive, display only): threshold_reward params + the promo's
      // end (for the anti-gaspi flash countdown « jusqu'à HH:MM »).
      thresholdEur: number | null; rewardKind: string | null; rewardPct: number | null
      endsAt: string
    }
    let promotions: PublicPromo[] = []
    const itemPromo: Record<string, {
      promotionId: string; name: string; type: string; discount: number; discountedUnitPrice: number
      // 'second_item' marks eligible items for a « 2e à −X% » badge (no per-unit
      // bar — the discounted 2nd unit is shown in the cart where qty is known).
      secondItemPct?: number
    }> = {}
    try {
      const rows = await fetchActivePromotions(restaurant.id)
      if (rows.length > 0) {
        // The engine row has no display name — fetch the names separately
        // (lib/promotions stays untouched, interdit).
        const names = new Map(
          (await prisma.promotion.findMany({
            where:  { id: { in: rows.map(r => r.id) } },
            select: { id: true, name: true },
          })).map(p => [p.id, p.name]),
        )
        promotions = rows.map(r => {
          const c = (r.conditions && typeof r.conditions === 'object' && !Array.isArray(r.conditions)
            ? r.conditions : {}) as Record<string, unknown>
          return {
            id:          r.id,
            name:        names.get(r.id) ?? '',
            type:        r.type,
            discount:    r.discount,
            minOrderEur: typeof c.minOrderEur === 'number' && c.minOrderEur > 0 ? c.minOrderEur : null,
            itemIds:     Array.isArray(c.itemIds) && c.itemIds.length > 0 ? (c.itemIds as string[]) : null,
            channels:    Array.isArray(c.channels) && c.channels.length > 0 ? (c.channels as string[]) : null,
            thresholdEur: typeof c.thresholdEur === 'number' && c.thresholdEur > 0 ? c.thresholdEur : null,
            rewardKind:   c.rewardKind === 'percent' || c.rewardKind === 'free_item' ? c.rewardKind : null,
            rewardPct:    typeof c.rewardPct === 'number' && c.rewardPct > 0 ? c.rewardPct : null,
            endsAt:       r.endDate.toISOString(),
          }
        })
        // Per-item badge data for TARGETED promos: best unit discount via the
        // engine itself (single line, qty 1; both channels tried so a
        // channel-restricted promo still badges its items). A promo whose
        // minOrderEur exceeds the unit price naturally evaluates to 0 here —
        // it surfaces via the banner « dès X € » instead (choice noted).
        const targeted = rows.filter(r => promotions.find(p => p.id === r.id)?.itemIds)
        for (const item of allItems) {
          let best: { id: string; d: number } | null = null
          for (const r of targeted) {
            const p = promotions.find(x => x.id === r.id)!
            if (!p.itemIds!.includes(item.id)) continue
            const line = { items: [{ rawId: item.id, price: item.price, qty: 1 }] }
            const d = Math.max(
              evaluatePromotion(r, { ...line, channel: 'delivery' }),
              evaluatePromotion(r, { ...line, channel: 'pickup' }),
            )
            if (d > 0 && (!best || d > best.d)) best = { id: r.id, d }
          }
          if (best) {
            const p = promotions.find(x => x.id === best!.id)!
            itemPromo[item.id] = {
              promotionId:         p.id,
              name:                p.name,
              type:                p.type,
              discount:            p.discount,
              discountedUnitPrice: round2(item.price - best.d),
            }
          }
        }
        // « 2e à −X% » marker on eligible items (no per-unit bar — the engine
        // returns 0 on a single unit; the discounted 2nd shows in the cart).
        // Only set when no stronger percent/fixed badge already won the item.
        for (const r of rows) {
          const p = promotions.find(x => x.id === r.id)
          if (!p || p.type !== 'second_item') continue
          // Skip the per-item badge when a minOrderEur gate exists — a single
          // dish view can't promise it (consistent with the percent « dès X € »
          // choice: that promo surfaces via the banner, not a per-item pill).
          if (p.minOrderEur != null) continue
          for (const item of allItems) {
            if (p.itemIds && !p.itemIds.includes(item.id)) continue
            if (itemPromo[item.id]) continue
            itemPromo[item.id] = {
              promotionId: p.id, name: p.name, type: 'second_item',
              discount: p.discount, discountedUnitPrice: item.price, secondItemPct: p.discount,
            }
          }
        }
      }
    } catch (err) {
      console.error('[GET /api/restaurants/:id] promotions exposure failed (plain menu)', err)
      promotions = []
    }

    // V4-2 : gate d'honnêteté — les colonnes stockées rating/reviewCount sont
    // héritées du seed (fabriquées, jamais recalculées) : la note n'est servie
    // que si des avis RÉELS (table Review) existent, et le compteur servi est
    // le compteur réel.
    const realCount = (await realReviewCounts([restaurant.id])).get(restaurant.id) ?? 0

    return NextResponse.json({
      restaurant: {
        id:           restaurant.id,
        name:         restaurant.name,
        description:  restaurant.description,
        coverPhoto:   restaurant.coverPhoto,
        logo:         restaurant.logo,
        cuisine:      restaurant.cuisine,
        rating:       realCount > 0 ? restaurant.rating : null,
        reviewCount:  realCount,
        deliveryTime: restaurant.deliveryTime,
        minOrder:     restaurant.minOrder,
        deliveryFee:  restaurant.deliveryFee,
        city:         restaurant.city,
        // PRIVACY (hotfix 2026-10-27) — street + coordinates = the click &
        // collect destination of a PUBLISHED establishment only. Unpublished
        // (under admin review / paused) → address/lat/lng null; the menu stays
        // readable by id (dine-in QR, admin preview). lib/public-restaurant.
        ...publicLocation(restaurant),
      },
      // Additive — consumer badge/card (Agent 13 étape 2). hoursConfigured=false
      // ⇒ no badge at all (T1.Q3 keeps unconfigured establishments untouched).
      hours,
      menu,
      itemCount: allItems.length,
      // Additive (P2) — active promos + per-item discounted unit prices.
      promotions,
      itemPromo,
      // Additive (V1.5) — global small-order-fee config (cents), echoed so the
      // cart can show the « ajoutez X € » nudge + the fee line. DISPLAY ONLY: the
      // server recomputes + applies the fee at order time (POST /api/orders).
      smallOrder: { feeCents: smallOrderFeeConfigCents(), thresholdCents: smallOrderThresholdCents() },
      // Additive (P2-TIP) — whether the courier-tip selector should show at checkout.
      // Mirrors the TIPS_ENABLED server flag; when false (default) the cart hides the
      // tip UI entirely → byte-identical. The SERVER alone validates + charges the tip.
      tipsEnabled: isTipsEnabled(),
      // Additive (V5-2) — whether the SERVER would accept a DELIVERY order for
      // this restaurant, computed from the EXACT gates POST /api/orders applies
      // (lib/fulfillment: pilot env flag DELIVERY_FULFILLMENT_ENABLED default
      // OFF, AND Restaurant.deliveryEnabled). DISPLAY ONLY — the UI hides the
      // mode instead of letting the client discover the 403 at payment; the
      // server refusal stays authoritative. Post-pilot, flipping the env flag
      // re-opens delivery here AND at the gate: one switch, two surfaces.
      fulfillment: {
        delivery: isDeliveryFulfillmentEnabled() && restaurant.deliveryEnabled === true,
      },
      // Additive (V5-1b) — can this restaurant take a TABLE RESERVATION at all?
      // Operability gate = at least one configured table (dark kitchens simply
      // have 0 tables — RestaurantTable schema comment). Day-level emptiness
      // (exceptional closure, full slots) is handled INSIDE the booking flow by
      // its honest empty states; the fiche only exposes an entry point when the
      // flow can succeed in principle. Tolerant: a count hiccup hides the entry
      // (safe), never breaks the fiche.
      // Revue V5 — active:true : des tables toutes désactivées ne doivent pas
      // rouvrir l'entrée (le cul-de-sac que ce gate ferme).
      reservable: await prisma.restaurantTable
        .count({ where: { restaurantId: restaurant.id, active: true } })
        .then((n) => n > 0)
        .catch(() => false),
    })
  } catch (err) {
    console.error('[GET /api/restaurants/:id]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}

// ── PATCH /api/restaurants/:id ────────────────────────────────────────────────
// Operator-only profile update. When the address or city changes we re-geocode
// via the BAN and refresh lat/lng. Geocoding is a soft step — a miss saves
// the row with coords cleared so the backfill script can recover later.

const PatchInput = z.object({
  name:         z.string().min(1).max(120).optional(),
  description:  z.string().max(2000).nullable().optional(),
  cuisine:      z.array(z.string()).optional(),
  city:         z.string().min(1).max(100).optional(),
  address:      z.string().min(1).max(300).optional(),
  postalCode:   z.string().max(12).optional(),
  coverPhoto:   z.string().url().nullable().optional(),
  logo:         z.string().url().nullable().optional(),
  deliveryTime: z.number().int().min(0).max(180).optional(),
  minOrder:     z.number().min(0).max(500).optional(),
  deliveryFee:  z.number().min(0).max(50).optional(),
  isActive:     z.boolean().optional(),
})

export async function PATCH(
  req: Request,
  { params }: { params: { id: string } },
) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'Non autorisé' }, { status: 401 })
    }

    const operator = await prisma.operator.findUnique({
      where:  { email: session.user.email },
      select: { id: true, role: true },
    })
    if (!operator) {
      return NextResponse.json({ error: 'Utilisateur introuvable' }, { status: 401 })
    }

    const current = await prisma.restaurant.findUnique({
      where:  { id: params.id },
      select: { operatorId: true, address: true, city: true, isActive: true, approvedAt: true, lat: true, lng: true },
    })
    if (!current) {
      return NextResponse.json({ error: 'Restaurant introuvable' }, { status: 404 })
    }
    const isOwner = current.operatorId === operator.id
    const isAdmin = operator.role === 'admin'
    if (!isOwner && !isAdmin) {
      return NextResponse.json({ error: 'Accès refusé' }, { status: 403 })
    }

    const json   = await req.json().catch(() => ({}))
    const parsed = PatchInput.safeParse(json)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Données invalides', issues: parsed.error.flatten() },
        { status: 400 },
      )
    }
    const { postalCode, isActive: isActiveInput, ...input } = parsed.data

    // ── Strict FRANCE validation on the address-bearing fields (B3) ───────────
    // Applied ONLY when the field is present in the payload, so unrelated PATCH
    // callers (logo/site prefill, pause…) are untouched. Locks the real human
    // rehearsal case: an operator who swapped the fields at onboarding
    // (city="30210" / postalCode="Fournès") was silently accepted and then
    // LOCKED IN — both shapes are now refused with a clear French message.
    if (input.address !== undefined) {
      input.address = input.address.trim()
      // Address sanity check (vague 1 fix): reject an implausible address
      // (empty / too short / "gogo") before touching the DB.
      if (!isPlausibleAddress(input.address)) {
        return NextResponse.json(
          { error: ADDRESS_FIELD_ERRORS.invalidAddress, reason: 'invalid_address' },
          { status: 400 },
        )
      }
    }
    if (input.city !== undefined) {
      input.city = input.city.trim()
      // A city must be a NAME — a purely numeric "city" is a postal code typed
      // in the wrong field (the exact inversion seen in the human test).
      // Unicode-aware (lib/address-validation): fullwidth "３０２１０" or
      // Arabic-Indic "٣٠٢١٠" digits are numbers too, not city names.
      if (!input.city || isNumericOnly(input.city)) {
        return NextResponse.json(
          { error: ADDRESS_FIELD_ERRORS.invalidCityNumeric, reason: 'invalid_city' },
          { status: 400 },
        )
      }
    }
    let cleanPostal: string | undefined
    if (postalCode !== undefined) {
      // French postal code: EXACTLY 5 digits (NFKC-normalized, so fullwidth
      // IME digits are accepted as their ASCII value). No international rules.
      const normalized = normalizeFrenchPostalCode(postalCode)
      if (normalized === null) {
        return NextResponse.json(
          { error: ADDRESS_FIELD_ERRORS.invalidPostalCode, reason: 'invalid_postal_code' },
          { status: 400 },
        )
      }
      cleanPostal = normalized
    }

    // Re-geocode when an address-bearing field actually changed. postalCode has
    // no stored column (it only sharpens BAN matching) → a payload that carries
    // one is treated as an address-form save and re-geocodes too, so fixing ONLY
    // the CP still refreshes the coords (idempotent when nothing changed).
    const addressChanged =
      (input.address !== undefined && input.address !== current.address) ||
      (input.city    !== undefined && input.city    !== current.city) ||
      cleanPostal !== undefined

    // Did the persisted address TEXT actually change? A CP-only (or no-op)
    // re-save keeps textChanged=false: the stored coords still describe the
    // exact same street+city, which drives the keep-on-outage rule below.
    const textChanged =
      (input.address !== undefined && input.address !== current.address) ||
      (input.city    !== undefined && input.city    !== current.city)

    let geocoded: boolean | null = null
    let geocodeStatus: GeocodeStatus | null = null
    let coordsKept = false
    const data: Record<string, unknown> = { ...input }

    // ── 🔒 SEC1/SEC2 — Publication rule (approvedAt) ──────────────────────────
    // Going live (isActive→true) is gated by lib/publication-rule: an OWNER may
    // resume an already-approved resto (approvedAt != null) but can NEVER publish a
    // never-approved one — the first go-live is admin-only (the approval console).
    // Going offline always works; a live-but-unstamped resto going offline stamps
    // approvedAt so the owner can resume it later (pause-capture). An owner trying
    // to publish a never-approved resto is silently dropped here (this profile
    // route's whitelist convention; /pause returns an explicit 403). Visibility on
    // /eat stays gated by isActive ONLY (the /api/restaurants filter is unchanged).
    if (isActiveInput !== undefined) {
      const decision = decidePublication({
        isAdmin,
        requested:       isActiveInput,
        currentIsActive: current.isActive,
        approvedAt:      current.approvedAt,
      })
      if (!decision.rejected) {
        data.isActive = decision.setIsActive
        if (decision.stampApprovedAt) data.approvedAt = new Date()
      }
    }

    if (addressChanged) {
      const nextAddress = input.address ?? current.address
      const nextCity    = input.city    ?? current.city
      const geo         = await geocodeAddressDetailed(nextAddress, nextCity, cleanPostal)
      geocodeStatus = geo.status
      if (geo.status === 'ok') {
        data.lat = geo.coords.latitude
        data.lng = geo.coords.longitude
        geocoded = true
      } else if (textChanged || geo.status === 'not_found') {
        // B3 (beta-truth, refined post-review) — the coords are cleared, in the
        // SAME write as the new address, when either:
        //   • the address/city TEXT changed: the old coords describe the OLD
        //     address — keeping them shows the restaurant at a WRONG location
        //     (an obsolete-coords lie), regardless of WHY the geocode missed;
        //   • BAN positively answered 'not_found': even with unchanged text, a
        //     contradicting CP is a USER signal that something is off.
        // Null coords are proven safe: the restaurant stays visible, just
        // outside the proximity sort, and the backfill script / a later save
        // recovers the coords. The caller gets geocodeStatus back to show an
        // honest warning.
        data.lat = null
        data.lng = null
        geocoded = false
      } else {
        // Address/city byte-identical to the stored row (the CP alone triggered
        // this re-geocode) AND the geocoder was merely UNAVAILABLE (third-party
        // outage, not the operator's fault): the existing coords still describe
        // this exact address — keep them. This preserves the WAVE 2
        // keep-on-outage rule for the no-text-change case: a transient IGN/BAN
        // outage must never knock an unchanged address out of the proximity
        // sort. `coordsKept` tells the client no warning is needed.
        geocoded = false
        coordsKept = true
      }
    }

    const restaurant = await prisma.restaurant.update({
      where: { id: params.id },
      data,
    })

    // `coordsKept` (additive): true ONLY when a geocode outage hit an UNCHANGED
    // address and the existing coords were preserved — the client can then skip
    // the "no map position" warning, which would be a lie in that case.
    return NextResponse.json({ restaurant, geocoded, geocodeStatus, coordsKept })
  } catch (err) {
    console.error('[PATCH /api/restaurants/:id]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}

// ── DELETE /api/restaurants/:id ───────────────────────────────────────────────
// Smart soft-delete, owner-scoped (the owning operator or an admin).
//   • establishment WITH order history → SOFT: archivedAt = now(), all data
//     preserved (sales history kept for accounting). It is then hidden from every
//     listing/aggregate (archivedAt = null filters).
//   • establishment with 0 orders → HARD delete, with a controlled, FK-safe
//     cascade of its attached (empty) brands/tables/menus — no orphan rows.
// Returns { mode: 'archived' | 'deleted' } so the UI shows the right message.

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'Non autorisé' }, { status: 401 })
    }
    const operator = await prisma.operator.findUnique({
      where:  { email: session.user.email },
      select: { id: true, role: true },
    })
    if (!operator) {
      return NextResponse.json({ error: 'Utilisateur introuvable' }, { status: 401 })
    }

    const restaurant = await prisma.restaurant.findUnique({
      where:  { id: params.id },
      select: { id: true, name: true, operatorId: true, archivedAt: true },
    })
    if (!restaurant) {
      return NextResponse.json({ error: 'Établissement introuvable' }, { status: 404 })
    }
    const isOwner = restaurant.operatorId === operator.id
    const isAdmin = operator.role === 'admin'
    if (!isOwner && !isAdmin) {
      return NextResponse.json({ error: 'Accès refusé' }, { status: 403 })
    }

    // Idempotent: an already-archived establishment stays archived.
    if (restaurant.archivedAt) {
      return NextResponse.json({
        mode: 'archived', id: restaurant.id, name: restaurant.name, alreadyArchived: true,
      })
    }

    const ordersCount = await prisma.order.count({ where: { restaurantId: restaurant.id } })

    // ── WITH history → archive (preserve sales data) ──────────────────────────
    if (ordersCount > 0) {
      await prisma.restaurant.update({
        where: { id: restaurant.id },
        data:  { archivedAt: new Date() },
      })
      return NextResponse.json({ mode: 'archived', id: restaurant.id, name: restaurant.name, ordersCount })
    }

    // ── EMPTY (0 orders) → hard delete, controlled FK-safe cascade ─────────────
    try {
      await prisma.$transaction(async (tx) => {
        // Tables + their reservations first (Reservation → RestaurantTable FK).
        const tables = await tx.restaurantTable.findMany({
          where:  { restaurantId: restaurant.id },
          select: { id: true },
        })
        const tableIds = tables.map(t => t.id)
        await tx.reservation.deleteMany({
          where: { OR: [{ restaurantId: restaurant.id }, { tableId: { in: tableIds } }] },
        })
        await tx.restaurantTable.deleteMany({ where: { restaurantId: restaurant.id } })

        // Brands of this establishment + everything that references them.
        const brands = await tx.brand.findMany({
          where:  { restaurantId: restaurant.id },
          select: { id: true },
        })
        const brandIds = brands.map(b => b.id)
        if (brandIds.length > 0) {
          const adoptions = await tx.dishAdoption.findMany({
            where:  { brandId: { in: brandIds } },
            select: { id: true },
          })
          const adoptionIds = adoptions.map(a => a.id)
          if (adoptionIds.length > 0) {
            await tx.dishSale.deleteMany({ where: { adoptionId: { in: adoptionIds } } })
          }
          await tx.dishAdoption.deleteMany({ where: { brandId: { in: brandIds } } })
          await tx.adoptionWaitlist.deleteMany({ where: { brandId: { in: brandIds } } })
          await tx.loyaltyOrder.deleteMany({ where: { brandId: { in: brandIds } } })
          await tx.promotion.deleteMany({ where: { brandId: { in: brandIds } } })
          await tx.stockItem.deleteMany({ where: { brandId: { in: brandIds } } })
          await tx.menuItem.deleteMany({ where: { brandId: { in: brandIds } } })
          // A PointOfSale belongs to a FRANCHISE operator — keep it, just unlink.
          await tx.pointOfSale.updateMany({
            where: { brandId: { in: brandIds } },
            data:  { brandId: null },
          })
          await tx.brand.deleteMany({ where: { restaurantId: restaurant.id } })
        }

        await tx.restaurant.delete({ where: { id: restaurant.id } })
      })
    } catch (err) {
      // A concurrent order (or any FK constraint) makes a hard delete unsafe →
      // fall back to archive so the operator's intent (remove from the UI) still
      // holds, with zero data loss.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
        await prisma.restaurant.update({
          where: { id: restaurant.id },
          data:  { archivedAt: new Date() },
        })
        return NextResponse.json({ mode: 'archived', id: restaurant.id, name: restaurant.name, fallback: true })
      }
      throw err
    }

    return NextResponse.json({ mode: 'deleted', id: restaurant.id, name: restaurant.name })
  } catch (err) {
    console.error('[DELETE /api/restaurants/:id]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
